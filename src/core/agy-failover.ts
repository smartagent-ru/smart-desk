import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { Db } from '../storage/db.js'
import type { Config, Profile } from './config.js'
import { matchProfileAccount, snapshotProviderAccounts, sourceData } from './quotas.js'

export type AgyLimits = { minWeeklyPct: number; min5hPct: number }
type AgyAccount = Record<string, unknown> & {
  quota_cache?: Record<string, { remaining_pct?: unknown } | null> | null
}
type Selection = {
  model?: string | null
  profiles: readonly Profile[]
  snapshotAccounts: unknown[]
  directPool?: unknown[]
  chatLoadByProfile: ReadonlyMap<string, number>
  limits: AgyLimits
}

const finitePct = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null

export function evaluateAgyAccountQuota(entry: AgyAccount | undefined, model: string | null | undefined, limits: AgyLimits) {
  const family = /^claude/i.test(model ?? '') ? '3p' : 'gemini'
  const weeklyPct = finitePct(entry?.quota_cache?.[`${family}-weekly`]?.remaining_pct)
  const h5Pct = finitePct(entry?.quota_cache?.[`${family}-5h`]?.remaining_pct)
  const effectiveRemaining = weeklyPct === null || h5Pct === null ? weeklyPct ?? h5Pct : Math.min(weeklyPct, h5Pct)
  const status = typeof entry?.status === 'string' ? entry.status.trim().toLowerCase() : ''
  const blocked = !entry || entry.selectable === false || Boolean(status && status !== 'активен' && status !== 'active') ||
    (weeklyPct !== null && weeklyPct <= 0) || (h5Pct !== null && h5Pct <= 0)
  const shouldSwitch = blocked || (weeklyPct !== null && weeklyPct < limits.minWeeklyPct) ||
    (h5Pct !== null && h5Pct < limits.min5hPct)
  return { weeklyPct, h5Pct, effectiveRemaining, blocked, shouldSwitch }
}

const defaultLimits = { minWeeklyPct: 1.5, min5hPct: 5 }

export function isSnapshotAccountBlocked(entry: AgyAccount | undefined, model?: string | null) {
  return evaluateAgyAccountQuota(entry, model, defaultLimits).blocked
}

export function shouldProactivelySwitchAccount(entry: AgyAccount | undefined, model: string | null | undefined, limits: AgyLimits) {
  return evaluateAgyAccountQuota(entry, model, limits).shouldSwitch
}

export function agySnapshotAccount(accounts: unknown[], profile: Profile): AgyAccount | undefined {
  return matchProfileAccount(snapshotProviderAccounts(accounts, 'agy'), profile)
}

function healthyProfiles(options: Selection) {
  const snapshot = snapshotProviderAccounts(options.snapshotAccounts, 'agy')
  const directPool = options.directPool?.filter((entry): entry is Record<string, unknown> =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry)) ?? []
  return options.profiles.flatMap(profile => {
    if (profile.driver !== 'agy') return []
    const account = matchProfileAccount(snapshot, profile)
    const { weeklyPct, h5Pct, effectiveRemaining, shouldSwitch } =
      evaluateAgyAccountQuota(account, options.model ?? profile.model, options.limits)
    if (shouldSwitch || effectiveRemaining === null) return []
    const login = typeof account?.login === 'string' ? account.login.trim().toLowerCase() : ''
    const direct = matchProfileAccount(directPool, profile) ??
      (login ? directPool.find(entry => typeof entry.login === 'string' && entry.login.trim().toLowerCase() === login) : undefined)
    const personal = direct?.priority !== true && !(typeof direct?.plan === 'string' && /shared/i.test(direct.plan))
    return [{ profileId: profile.id, weeklyPct, h5Pct, effectiveRemaining, personal }]
  })
}

function prefer<T>(entries: T[], predicate: (entry: T) => boolean) {
  const preferred = entries.filter(predicate)
  return preferred.length ? preferred : entries
}

function compareLoad(options: Selection, a: { profileId: string }, b: { profileId: string }) {
  return (options.chatLoadByProfile.get(a.profileId) ?? 0) - (options.chatLoadByProfile.get(b.profileId) ?? 0)
}

export function selectAlternativeAgyProfile(options: Selection & { currentProfileId: string }) {
  const candidates = prefer(healthyProfiles(options).filter(entry => entry.profileId !== options.currentProfileId),
    entry => entry.personal)
  if (!candidates.length) return null
  const bestRemaining = Math.max(...candidates.map(entry => entry.effectiveRemaining))
  // Compare against the highest quota so ties are independent of input order.
  const [best] = candidates.filter(entry => bestRemaining - entry.effectiveRemaining <= 0.5)
    .sort((a, b) => compareLoad(options, a, b) || a.profileId.localeCompare(b.profileId))
  return { ...best, reason: 'available quota' }
}

export function selectInitialAgyProfile(options: Selection & { fallbackProfileId: string }) {
  const candidates = prefer(prefer(healthyProfiles(options), entry => entry.personal), entry => entry.effectiveRemaining >= 10)
  const [best] = candidates.sort((a, b) => compareLoad(options, a, b) ||
    b.effectiveRemaining - a.effectiveRemaining || a.profileId.localeCompare(b.profileId))
  return best?.profileId ?? options.fallbackProfileId
}

export function agyChatLoad(db: Db) {
  return new Map(db.prepare(`SELECT profile_id, COUNT(*) AS count FROM chats
    WHERE deleted_at IS NULL AND archived=0 GROUP BY profile_id`).all()
    .map(row => [String(row.profile_id), Number(row.count)]))
}

export function isQuotaFailureMessage(text: string) {
  return /\b(?:quota|rate[ -]*limit(?:ed|ing|s)?|429|exhausted|capacity|too many requests)\b/i
    .test(text.replaceAll('_', ' '))
}

/**
 * 13.12.2026: аккаунт забанен Google (403 ToS) — это не исчерпание квоты, но ход на нём
 * уже не пройдёт никогда. Без отдельного признака пять чатов на agy_pp06 бились бы в
 * мёртвый аккаунт каждый ход: автопереключение ждало «quota», а приходил «PERMISSION_DENIED».
 * Смена аккаунта здесь — реакция на отказ входа, а не обход запрета.
 */
export function isAccountBannedMessage(text: string) {
  return /(?:violation of Terms of Service|PERMISSION_DENIED \(code 403\)|service has been disabled in this account)/i
    .test(text)
}

type Snapshot = { snapshotAccounts: unknown[]; directPool?: unknown[] }

export class AgyFailover {
  readonly limits: AgyLimits
  private cached?: Snapshot
  private expiresAt = 0
  private pending?: Promise<Snapshot | undefined>

  constructor(private readonly config: Pick<Config, 'quotaSources'>, private readonly env = process.env) {
    const limit = (raw: string | undefined, fallback: number) => {
      const value = Number(raw?.trim() || NaN)
      return Number.isFinite(value) && value >= 0 ? value : fallback
    }
    this.limits = { minWeeklyPct: limit(env.AGY_FAILOVER_MIN_WEEKLY_PCT, defaultLimits.minWeeklyPct),
      min5hPct: limit(env.AGY_FAILOVER_MIN_5H_PCT, defaultLimits.min5hPct) }
  }

  isEnabled() {
    return this.env.AGY_FAILOVER_DISABLED !== '1' &&
      !existsSync(this.env.AGY_FAILOVER_OFF_FILE || '/etc/claude-shared/agy-failover-off')
  }

  async snapshot() {
    if (!this.isEnabled()) return
    if (this.pending) return this.pending
    if (Date.now() < this.expiresAt) return this.cached
    this.pending = this.readSnapshot().then(snapshot => {
      this.cached = snapshot
      this.expiresAt = Date.now() + 20_000
      return snapshot
    }).finally(() => { this.pending = undefined })
    return this.pending
  }

  private async readSnapshot(): Promise<Snapshot | undefined> {
    // Per-profile quota displays do not describe the eligibility of the whole pool.
    const sources = this.config.quotaSources.filter(source => !source.profileId &&
      (source.file || source.format === 'accounts-snapshot'))
    const results = await Promise.allSettled(sources.map(source => sourceData(source)))
    const latest = results.flatMap(result => result.status === 'fulfilled' && Array.isArray(result.value.values?.accounts)
      ? [{ accounts: result.value.values.accounts as unknown[], at: result.value.at }] : [])
      .sort((a, b) => b.at - a.at)[0]
    if (!latest) return
    const directPool = await readFile(this.env.AGY_DIRECT_ACCOUNTS_PATH || '/etc/model-router/agy-direct-accounts.json', 'utf8')
      .then(data => JSON.parse(data) as unknown).catch(() => undefined)
    return { snapshotAccounts: latest.accounts, directPool: Array.isArray(directPool) ? directPool : undefined }
  }
}

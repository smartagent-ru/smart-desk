import { execFile } from 'node:child_process'
import { open, readFile, stat } from 'node:fs/promises'
import { basename, normalize } from 'node:path'
import { promisify } from 'node:util'
import type { Config, Profile, QuotaSource } from './config.js'
import type { Driver } from '../drivers/types.js'
import { cliEnv } from '../drivers/transport.js'
import type { Account, AccountOwnership } from '../shared/protocol.js'

const exec = promisify(execFile)
const maxBytes = 256 * 1024
const refreshMs = 60_000

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function quotaLabel(windowMinutes?: number) {
  return windowMinutes === 300 ? '5ч' : windowMinutes === 10_080 ? 'Неделя'
    : windowMinutes ? `${windowMinutes} мин` : 'Квота'
}

function time(value: unknown) {
  const ms = typeof value === 'string' ? Date.parse(value)
    : typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : NaN
  return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? ms : undefined
}

const windows = [
  ['gemini-5h', 'Gemini 5ч', 300, 'agy'],
  ['gemini-weekly', 'Gemini Нед', 10_080, 'agy'],
  ['3p-5h', 'Claude/3P 5ч', 300, 'agy'],
  ['3p-weekly', 'Claude/3P Нед', 10_080, 'agy'],
  ['codex-5h', '5ч', 300, 'codex'],
  ['codex-weekly', 'Неделя', 10_080, 'codex'],
  ['claude-5h', '5ч', 300, 'claude'],
  ['claude-weekly', 'Неделя', 10_080, 'claude']
] as const

const field = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined
const identity = (value: string) => value.trim().toLowerCase()
const purchasedPattern = /shared|покупн|продавец/i
const planExpiryPattern = /до\s*(~?)(\d{2})\.(\d{2})(?:\.(\d{4}))?/i
const isoDatePattern = /^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/
const ruDatePattern = /^(?:до\s*)?(~?)(\d{2})\.(\d{2})(?:\.(\d{4}))?$/i
const defaultDirectAccountsPath = '/etc/model-router/agy-direct-accounts.json'

function validDateParts(year: number, month: number, day: number) {
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2000 || year > 2100) return false
  const check = new Date(Date.UTC(year, month - 1, day))
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day
}

function parseExpiryValue(raw: unknown, fallbackYear: number): { expiresAt: string; expiresLabel: string } | undefined {
  const text = field(raw)
  if (!text) return
  const iso = isoDatePattern.exec(text)
  if (iso) {
    const [, yyyy, mm, dd] = iso
    if (!validDateParts(Number(yyyy), Number(mm), Number(dd))) return
    return { expiresAt: `${yyyy}-${mm}-${dd}`, expiresLabel: `до ${dd}.${mm}.${yyyy}` }
  }
  const ru = ruDatePattern.exec(text)
  if (ru) {
    const [, tilde, dd, mm, yyyy] = ru
    const year = yyyy ?? String(fallbackYear)
    if (!validDateParts(Number(year), Number(mm), Number(dd))) return
    return { expiresAt: `${year}-${mm}-${dd}`, expiresLabel: `до ${tilde}${dd}.${mm}${yyyy ? `.${yyyy}` : ''}` }
  }
}

export function parsePlanExpiry(plan: string | undefined, fallbackYear = new Date().getUTCFullYear()): { expiresAt: string; expiresLabel: string } | undefined {
  if (!plan) return
  const match = planExpiryPattern.exec(plan)
  if (!match) return
  const [, tilde, dd, mm, yyyy] = match
  const year = yyyy ?? String(fallbackYear)
  if (!validDateParts(Number(year), Number(mm), Number(dd))) return
  return { expiresAt: `${year}-${mm}-${dd}`, expiresLabel: `до ${tilde}${dd}.${mm}${yyyy ? `.${yyyy}` : ''}` }
}

export function extractAccountMetadata(
  snapshotRecord?: Record<string, unknown>,
  directRecord?: Record<string, unknown>,
  fallbackPlan?: string,
  fallbackYear = new Date().getUTCFullYear()
): { ownership: AccountOwnership; expiresAt?: string; expiresLabel?: string } {
  const plans = [field(directRecord?.plan), field(snapshotRecord?.plan), field(fallbackPlan)]
    .filter((value): value is string => Boolean(value))
  const purchased = directRecord?.priority === true || plans.some(plan => purchasedPattern.test(plan))
  const ownership: AccountOwnership = purchased ? 'purchased' : 'personal'
  let expiry: { expiresAt: string; expiresLabel: string } | undefined
  for (const source of [directRecord, snapshotRecord]) {
    if (!source) continue
    for (const key of ['expires_at', 'paid_until', 'subscription_end'] as const) {
      expiry = parseExpiryValue(source[key], fallbackYear)
      if (expiry) break
    }
    if (expiry) break
  }
  if (!expiry) {
    for (const plan of plans) {
      expiry = parsePlanExpiry(plan, fallbackYear)
      if (expiry) break
    }
  }
  return expiry ? { ownership, ...expiry } : { ownership }
}

export function matchProfileAccount<T extends Record<string, unknown>>(candidates: T[], profile: Profile, login?: string): T | undefined {
  const homes = [profile.env.CODEX_HOME, profile.env.HOME].filter(Boolean).map(home => normalize(home).replace(/\/$/, ''))
  const names = [profile.id, profile.label, profile.id.replace(/^(agy|codex|claude)[_-]/, ''),
    ...homes.map(home => basename(home))].map(identity)
  return (login ? candidates.find(account => identity(field(account.login) ?? '') === identity(login)) : undefined) ??
    candidates.find(account => field(account.home) && homes.includes(normalize(String(account.home)).replace(/\/$/, ''))) ??
    candidates.find(account => [field(account.login), field(account.name), ...(field(account.nick)?.split('/') ?? [])]
      .some(name => name && names.includes(identity(name))))
}

export function snapshotProviderAccounts(accounts: unknown[], driver: Profile['driver']) {
  const provider = driver === 'agy' ? ['agy', 'antigravity', 'google'] : [driver]
  return accounts.map(record).filter(account => field(account.provider)?.toLowerCase()
    .split(/[+/\s,]+/).some(value => provider.includes(value)))
}

export function snapshotAccount(
  accounts: unknown[],
  profile: Profile,
  at: number,
  login?: string,
  directAccounts?: readonly Record<string, unknown>[]
): Account | undefined {
  const account = matchProfileAccount(snapshotProviderAccounts(accounts, profile.driver), profile, login)
  if (!account) return
  const resolvedLogin = field(account.login) ?? login
  const direct = profile.driver === 'agy' && directAccounts?.length
    ? matchProfileAccount([...directAccounts], profile, resolvedLogin)
    : undefined
  const cache = record(account.quota_cache)
  const measured: number[] = []
  const quota = windows.flatMap(([key, label, windowMinutes, driver]) => {
    if (driver !== profile.driver) return []
    const entry = record(cache[key])
    const remaining = entry.remaining_pct
    if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) return []
    const resets = time(entry.reset)
    measured.push(time(entry.measured_at) ?? at)
    return [{ label, usedPercent: 100 - remaining, remainingPercent: Math.round(remaining), windowMinutes,
      resetsAt: resets === undefined ? undefined : new Date(resets).toISOString() }]
  })
  const meta = extractAccountMetadata(account, direct)
  return { type: field(account.provider) ?? 'Снимок', login: field(account.login), plan: field(account.plan),
    status: field(account.status), updatedAt: at, quotaAt: measured.length ? Math.max(...measured) : undefined, quota, ...meta }
}

function snapshot(value: unknown, fallbackTime: number): Account | undefined {
  const data = record(value)
  const updatedAt = data.updatedAt === undefined ? fallbackTime
    : typeof data.updatedAt === 'string' ? Date.parse(data.updatedAt) : Number(data.updatedAt)
  if (!Number.isFinite(updatedAt) || updatedAt <= 0 || updatedAt > 8.64e15) return
  const quota = ([['fiveHour', 300], ['weekly', 10_080]] as const).flatMap(([key, windowMinutes]) => {
    const percent = data[key]
    return typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100
      ? [{ usedPercent: percent, remainingPercent: Math.round(100 - percent), label: quotaLabel(windowMinutes), windowMinutes }] : []
  })
  if (!quota.length) return
  return { type: typeof data.type === 'string' ? data.type : 'Снимок',
    plan: typeof data.plan === 'string' ? data.plan : undefined, updatedAt, quotaAt: updatedAt, quota }
}

export async function sourceData(source: QuotaSource, profile?: Profile) {
  if (source.file) {
    const handle = await open(source.file, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid quota snapshot file')
      const buffer = Buffer.alloc(maxBytes + 1)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset > maxBytes) throw new Error('Invalid quota snapshot size')
      return { values: JSON.parse(buffer.toString('utf8', 0, offset)), at: Math.trunc(info.mtimeMs) }
    } finally { await handle.close() }
  }
  const [command, ...args] = source.command!
  const { stdout } = await exec(command, args, { cwd: source.cwd, env: profile && cliEnv(profile),
    timeout: 5000, maxBuffer: maxBytes })
  return { values: JSON.parse(stdout), at: Date.now() }
}

export class Quotas {
  private readonly snapshots = new Map<number, Map<string, Account>>()
  private readonly accounts = new Map<number, { values: unknown[]; at: number; profileId?: string }>()
  private readonly native = new Map<string, Account>()
  private readonly next = new Map<string, number>()
  private readonly pending = new Map<string, Promise<void>>()
  private directAccounts?: { values: Record<string, unknown>[]; at: number }

  constructor(private readonly config: Config, private readonly codex: Driver, private readonly env = process.env) {}

  private poll(key: string, fetch: () => Promise<void>) {
    const current = this.pending.get(key)
    if (current) return current
    if ((this.next.get(key) ?? 0) > Date.now()) return
    this.next.set(key, Infinity)
    const task = fetch().catch(() => {
      // Keep the last successful snapshot and its original timestamp.
    }).finally(() => {
      this.next.set(key, Date.now() + refreshMs)
      this.pending.delete(key)
    })
    this.pending.set(key, task)
    return task
  }

  async refresh(profiles: Profile[]) {
    const visible = new Set(profiles.map(profile => profile.id))
    const tasks: Array<Promise<void> | undefined> = this.config.quotaSources.map((source, index) => {
      if (source.profileId && !visible.has(source.profileId)) return
      return this.poll(`source:${index}`, async () => {
        const { values, at } = await sourceData(source, source.profileId ? this.config.profiles[source.profileId] : undefined)
        const snapshotAccounts = record(values).accounts
        if (source.format === 'accounts-snapshot' || Array.isArray(snapshotAccounts)) {
          if (Array.isArray(snapshotAccounts)) this.accounts.set(index, { values: snapshotAccounts, at, profileId: source.profileId })
          return
        }
        const accounts = source.profileId ? { [source.profileId]: values } : record(record(values).accounts)
        const next = new Map<string, Account>()
        for (const [id, value] of Object.entries(accounts)) {
          const account = snapshot(value, at)
          if (account && this.config.profiles[id]) next.set(id, account)
        }
        if (next.size) this.snapshots.set(index, next)
      })
    })
    if (profiles.some(profile => profile.driver === 'agy')) {
      const directPath = this.env.AGY_DIRECT_ACCOUNTS_PATH || defaultDirectAccountsPath
      tasks.push(this.poll(`direct:${directPath}`, async () => {
        const info = await stat(directPath)
        if (!info.isFile() || info.size > maxBytes) return
        const parsed = JSON.parse(await readFile(directPath, 'utf8')) as unknown
        const items = Array.isArray(parsed) ? parsed : Array.isArray(record(parsed).accounts) ? record(parsed).accounts as unknown[] : []
        this.directAccounts = { values: items.map(record), at: Math.trunc(info.mtimeMs) }
      }))
    }
    await Promise.all(tasks)
  }

  account(id: string, live: Account | null, refreshNative = false) {
    if (refreshNative && this.config.profiles[id]?.driver === 'codex' && this.codex.readAccount) {
      this.poll(`native:${id}`, async () => {
        const account = await this.codex.readAccount!(this.config.profiles[id])
        if (account) this.native.set(id, account)
        else this.native.delete(id)
      })
    }
    const native = this.native.get(id)
    const profile = this.config.profiles[id]
    const directList = profile?.driver === 'agy' ? this.directAccounts?.values : undefined
    const metadata = [...this.accounts.values()].flatMap(({ values, at, profileId }) => {
      if (profileId && profileId !== id) return []
      const account = snapshotAccount(values, profile, at, live?.login ?? native?.login, directList)
      return account ? [account] : []
    }).sort((a, b) => b.updatedAt - a.updatedAt)[0]
    const direct = directList?.length
      ? matchProfileAccount(directList, profile, metadata?.login ?? live?.login ?? native?.login)
      : undefined
    const candidates = [live, native, ...[...this.snapshots.values()].map(source => source.get(id)), metadata]
      .filter((account): account is Account => Boolean(account))
      .sort((a, b) => (b.quotaAt ?? 0) - (a.quotaAt ?? 0) || b.updatedAt - a.updatedAt)
    const latest = candidates[0]
    if (!latest) {
      if (!direct) return null
      const meta = extractAccountMetadata(undefined, direct)
      return {
        type: 'direct',
        login: field(direct.login),
        plan: field(direct.plan),
        status: field(direct.status),
        updatedAt: this.directAccounts?.at ?? Date.now(),
        ...meta
      }
    }
    const quota = new Map<string, NonNullable<Account['quota']>[number]>()
    for (const account of candidates) for (const window of account.quota ?? []) {
      const key = window.label ?? quotaLabel(window.windowMinutes)
      const current = quota.get(key)
      if (!current) quota.set(key, window)
      else if (!current.resetsAt && window.resetsAt) quota.set(key, { ...current, resetsAt: window.resetsAt })
    }
    const plan = metadata?.plan ?? latest.plan
    const fallbackMeta = extractAccountMetadata(undefined, direct, plan)
    const ownership = metadata?.ownership ?? fallbackMeta.ownership
    const expiresAt = metadata?.expiresAt ?? fallbackMeta.expiresAt
    const expiresLabel = metadata?.expiresLabel ?? fallbackMeta.expiresLabel
    return {
      ...latest,
      login: metadata?.login ?? field(direct?.login) ?? live?.login ?? native?.login,
      plan,
      status: metadata?.status ?? field(direct?.status) ?? latest.status,
      ownership,
      ...(expiresAt ? { expiresAt } : {}),
      ...(expiresLabel ? { expiresLabel } : {}),
      quota: quota.size ? [...quota.values()] : undefined
    }
  }

  async close() { await Promise.all(this.pending.values()) }
}

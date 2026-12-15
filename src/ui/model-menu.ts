import type { Account, QuotaWindow } from '../shared/protocol'

export type ModelSortMode = 'default' | 'weekly' | '5h' | 'expires'
export type ModelMenuPrefs = {
  sort: ModelSortMode
  showPersonal: boolean
  showPurchased: boolean
}

export const defaultModelMenuPrefs: ModelMenuPrefs = {
  sort: 'default',
  showPersonal: true,
  showPurchased: true
}

export const modelSortOptions: ReadonlyArray<readonly [ModelSortMode, string]> = [
  ['default', 'По умолчанию'],
  ['weekly', 'Неделя'],
  ['5h', '5ч'],
  ['expires', 'Окончание']
]

const storageKey = 'cockpit-lite:model-menu-prefs'
const validSortModes = new Set<ModelSortMode>(['default', 'weekly', '5h', 'expires'])
const claudeOr3pPattern = /(?:^|[\s/(-])(?:claude|3p)(?:$|[\s/)-])|claude\/3p/i
const weeklyPattern = /нед|week/i
const fiveHourPattern = /5\s*(?:ч|h)/i

export type MenuProfileLike = {
  id: string
  driver: string
  account: Account | null
}

function is3pOrClaudeWindow(window: QuotaWindow) {
  return claudeOr3pPattern.test(window.label ?? '')
}

function isWeeklyWindow(window: QuotaWindow) {
  return window.windowMinutes === 10_080 || weeklyPattern.test(window.label ?? '')
}

function isFiveHourWindow(window: QuotaWindow) {
  return window.windowMinutes === 300 || fiveHourPattern.test(window.label ?? '')
}

export function windowRemainingPercent(window: QuotaWindow) {
  return Math.max(0, Math.min(100, window.remainingPercent ?? Math.round(100 - window.usedPercent)))
}

/**
 * Selects and orders quota windows for an account card:
 * - For Antigravity (agy): excludes all Claude/3P windows and returns at most two Gemini windows in order [Weekly, 5h].
 * - For other drivers: keeps existing windows and places Weekly before 5h when both exist.
 */
export function selectCardQuotas(driver: string, quota: readonly QuotaWindow[] | undefined): QuotaWindow[] {
  if (!quota?.length) return []
  if (driver === 'agy') {
    const gemini = quota.filter(window => !is3pOrClaudeWindow(window))
    const weekly = gemini.find(isWeeklyWindow)
    const fiveHour = gemini.find(window => window !== weekly && isFiveHourWindow(window))
    return [weekly, fiveHour].filter((window): window is QuotaWindow => Boolean(window))
  }
  return quota
    .map((window, index) => ({
      window,
      index,
      rank: isWeeklyWindow(window) ? 0 : isFiveHourWindow(window) ? 1 : 2
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(entry => entry.window)
}

export function profileQuotaRemaining(profile: Pick<MenuProfileLike, 'driver' | 'account'>, kind: 'weekly' | '5h'): number | null {
  const windows = selectCardQuotas(profile.driver, profile.account?.quota)
  const target = windows.find(kind === 'weekly' ? isWeeklyWindow : isFiveHourWindow)
  return target ? windowRemainingPercent(target) : null
}

export function filterProfilesByOwnership<T extends Pick<MenuProfileLike, 'account'>>(
  profiles: readonly T[],
  prefs: Pick<ModelMenuPrefs, 'showPersonal' | 'showPurchased'>
): T[] {
  if (prefs.showPersonal && prefs.showPurchased) return [...profiles]
  if (!prefs.showPersonal && !prefs.showPurchased) return []
  return profiles.filter(profile => {
    const ownership = profile.account?.ownership
    if (ownership === 'purchased') return prefs.showPurchased
    if (ownership === 'personal') return prefs.showPersonal
    return prefs.showPersonal
  })
}

export function sortProfiles<T extends MenuProfileLike>(profiles: readonly T[], sort: ModelSortMode): T[] {
  if (sort === 'default') return [...profiles]
  return profiles
    .map((profile, index) => ({ profile, index }))
    .sort((a, b) => {
      if (sort === 'weekly' || sort === '5h') {
        const aVal = profileQuotaRemaining(a.profile, sort)
        const bVal = profileQuotaRemaining(b.profile, sort)
        if (aVal === null && bVal === null) return a.index - b.index
        if (aVal === null) return 1
        if (bVal === null) return -1
        return bVal - aVal || a.index - b.index
      }
      const aExp = a.profile.account?.expiresAt
      const bExp = b.profile.account?.expiresAt
      if (!aExp && !bExp) return a.index - b.index
      if (!aExp) return 1
      if (!bExp) return -1
      return aExp.localeCompare(bExp) || a.index - b.index
    })
    .map(entry => entry.profile)
}

export function prepareModelMenuProfiles<T extends MenuProfileLike>(profiles: readonly T[], prefs: ModelMenuPrefs): T[] {
  return sortProfiles(filterProfilesByOwnership(profiles, prefs), prefs.sort)
}

export function loadModelMenuPrefs(storage?: Pick<Storage, 'getItem'>): ModelMenuPrefs {
  try {
    const raw = (storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined))?.getItem(storageKey)
    if (!raw) return { ...defaultModelMenuPrefs }
    const parsed = JSON.parse(raw) as Partial<ModelMenuPrefs> | null
    if (!parsed || typeof parsed !== 'object') return { ...defaultModelMenuPrefs }
    return {
      sort: validSortModes.has(parsed.sort as ModelSortMode) ? parsed.sort as ModelSortMode : defaultModelMenuPrefs.sort,
      showPersonal: typeof parsed.showPersonal === 'boolean' ? parsed.showPersonal : defaultModelMenuPrefs.showPersonal,
      showPurchased: typeof parsed.showPurchased === 'boolean' ? parsed.showPurchased : defaultModelMenuPrefs.showPurchased
    }
  } catch {
    return { ...defaultModelMenuPrefs }
  }
}

export function saveModelMenuPrefs(prefs: ModelMenuPrefs, storage?: Pick<Storage, 'setItem'>) {
  try {
    ;(storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined))?.setItem(storageKey, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota or private mode failures.
  }
}

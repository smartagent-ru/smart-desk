import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.js'
import { extractAccountMetadata, parsePlanExpiry, snapshotAccount } from '../src/core/quotas.js'
import { createServer } from '../src/server/index.js'
import type { Account, QuotaWindow } from '../src/shared/protocol.js'
import {
  defaultModelMenuPrefs,
  filterProfilesByOwnership,
  loadModelMenuPrefs,
  prepareModelMenuProfiles,
  profileQuotaRemaining,
  saveModelMenuPrefs,
  selectCardQuotas,
  sortProfiles,
  type MenuProfileLike
} from '../src/ui/model-menu.js'
import { fixture, scratch } from './helpers.mjs'

function makeProfile(id: string, driver: string, account: Account | null): MenuProfileLike {
  return { id, driver, account }
}

test('selectCardQuotas excludes Claude/3P windows for agy and orders [Gemini Нед, Gemini 5ч]', () => {
  const agyQuota: QuotaWindow[] = [
    { label: 'Gemini 5ч', usedPercent: 20, remainingPercent: 80, windowMinutes: 300 },
    { label: 'Claude/3P 5ч', usedPercent: 90, remainingPercent: 10, windowMinutes: 300 },
    { label: 'Claude/3P Нед', usedPercent: 95, remainingPercent: 5, windowMinutes: 10_080 },
    { label: 'Gemini Нед', usedPercent: 35, remainingPercent: 65, windowMinutes: 10_080 },
    { label: '3p-extra', usedPercent: 50, remainingPercent: 50, windowMinutes: 60 }
  ]
  const selected = selectCardQuotas('agy', agyQuota)
  assert.deepEqual(selected.map(window => window.label), ['Gemini Нед', 'Gemini 5ч'])

  // Even when only 3P/Claude windows exist, agy cards must not show them.
  assert.deepEqual(selectCardQuotas('agy', [
    { label: 'Claude/3P Нед', usedPercent: 40, remainingPercent: 60, windowMinutes: 10_080 },
    { label: 'Claude/3P 5ч', usedPercent: 10, remainingPercent: 90, windowMinutes: 300 }
  ]), [])
})

test('selectCardQuotas keeps codex/claude windows and puts Weekly before 5h', () => {
  const codexQuota: QuotaWindow[] = [
    { label: '5ч', usedPercent: 12, remainingPercent: 88, windowMinutes: 300 },
    { label: 'Неделя', usedPercent: 30, remainingPercent: 70, windowMinutes: 10_080 }
  ]
  assert.deepEqual(selectCardQuotas('codex', codexQuota).map(window => window.label), ['Неделя', '5ч'])

  const claudeQuota: QuotaWindow[] = [
    { label: '5ч', usedPercent: 15, remainingPercent: 85, windowMinutes: 300 },
    { label: 'Неделя', usedPercent: 50, remainingPercent: 50, windowMinutes: 10_080 }
  ]
  assert.deepEqual(selectCardQuotas('claude', claudeQuota).map(window => window.label), ['Неделя', '5ч'])
})

test('parsePlanExpiry and extractAccountMetadata parse ownership and expiry dates', () => {
  assert.deepEqual(parsePlanExpiry('Google AI Ultra до 01.01.2027'), {
    expiresAt: '2027-01-01',
    expiresLabel: 'до 01.01.2027'
  })
  assert.deepEqual(parsePlanExpiry('Google AI Ultra (shared, продавец Тест, до ~02.01.2027)'), {
    expiresAt: '2027-01-02',
    expiresLabel: 'до ~02.01.2027'
  })
  assert.equal(parsePlanExpiry('Google AI Ultra'), undefined)

  // Explicit expires_at takes precedence over plan text.
  assert.deepEqual(extractAccountMetadata(
    { plan: 'Google AI Ultra до 09.01.2027', expires_at: '2027-01-01T12:00:00Z' },
    undefined
  ), {
    ownership: 'personal',
    expiresAt: '2027-01-01',
    expiresLabel: 'до 01.01.2027'
  })

  // paid_until and subscription_end also supported.
  assert.deepEqual(extractAccountMetadata(
    { plan: 'Pro', paid_until: '2027-03-15' }
  ), {
    ownership: 'personal',
    expiresAt: '2027-03-15',
    expiresLabel: 'до 15.03.2027'
  })
  assert.deepEqual(extractAccountMetadata(
    { plan: 'Покупной аккаунт', subscription_end: '2027-04-20' }
  ), {
    ownership: 'purchased',
    expiresAt: '2027-04-20',
    expiresLabel: 'до 20.04.2027'
  })

  // priority === true in direct-accounts marks as purchased even without keywords in plan.
  assert.deepEqual(extractAccountMetadata(
    { plan: 'Google AI Ultra' },
    { plan: 'Google AI Ultra до ~04.01.2027', priority: true }
  ), {
    ownership: 'purchased',
    expiresAt: '2027-01-04',
    expiresLabel: 'до ~04.01.2027'
  })
})

test('snapshotAccount and /api/profiles?quotas=1 expose ownership and expiry from snapshot + AGY_DIRECT_ACCOUNTS_PATH', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const snapshotPath = join(directory, 'accounts-snapshot.json')
  const directPath = join(directory, 'agy-direct-accounts.json')
  const configPath = join(directory, 'config.toml')

  const accounts = [
    {
      provider: 'google',
      login: 'own@example.test',
      nick: 'own',
      home: '/tmp/agy-own',
      plan: 'Google AI Ultra',
      status: 'активен',
      quota_cache: {
        'gemini-5h': { remaining_pct: 90, measured_at: '2026-12-15T12:00:00Z' },
        'gemini-weekly': { remaining_pct: 75, measured_at: '2026-12-15T12:00:00Z' },
        '3p-weekly': { remaining_pct: 10, measured_at: '2026-12-15T12:00:00Z' }
      }
    },
    {
      provider: 'google',
      login: 'bought@example.test',
      nick: 'bought',
      home: '/tmp/agy-bought',
      plan: 'Google AI Ultra (shared)',
      status: 'активен',
      quota_cache: {
        'gemini-5h': { remaining_pct: 40, measured_at: '2026-12-15T12:00:00Z' },
        'gemini-weekly': { remaining_pct: 20, measured_at: '2026-12-15T12:00:00Z' }
      }
    }
  ]
  const direct = [
    {
      name: 'bought',
      login: 'bought@example.test',
      home: '/tmp/agy-bought',
      plan: 'Google AI Ultra (shared, продавец Тест, до ~02.01.2027)',
      priority: true
    }
  ]
  await writeFile(snapshotPath, JSON.stringify({ accounts }))
  await writeFile(directPath, JSON.stringify(direct))
  await writeFile(configPath, `
[quotas]
format = "accounts-snapshot"
file = ${JSON.stringify(snapshotPath)}

[profiles.agy_own]
driver = "agy"
label = "Own"
env = { HOME = "/tmp/agy-own" }

[profiles.agy_bought]
driver = "agy"
label = "Bought"
env = { HOME = "/tmp/agy-bought" }
`)

  const prevDirect = process.env.AGY_DIRECT_ACCOUNTS_PATH
  process.env.AGY_DIRECT_ACCOUNTS_PATH = directPath
  t.after(() => {
    if (prevDirect === undefined) delete process.env.AGY_DIRECT_ACCOUNTS_PATH
    else process.env.AGY_DIRECT_ACCOUNTS_PATH = prevDirect
  })

  const config = loadConfig({
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_AGY_BIN: fixture
  })

  // Direct snapshotAccount check
  const directMatched = snapshotAccount(accounts, config.profiles.agy_bought, Date.now(), undefined, direct)
  assert.equal(directMatched?.ownership, 'purchased')
  assert.equal(directMatched?.expiresAt, '2027-01-02')
  assert.equal(directMatched?.expiresLabel, 'до ~02.01.2027')

  // Server /api/profiles?quotas=1 check
  const { app } = await createServer(config)
  t.after(() => app.close())
  const response = await app.inject({ url: '/api/profiles?quotas=1', headers: { 'x-cockpit-user': 'alice' } })
  assert.equal(response.statusCode, 200, response.body)
  const list = response.json() as Array<{ id: string; account: Account | null }>
  const own = list.find(item => item.id === 'agy_own')?.account
  const bought = list.find(item => item.id === 'agy_bought')?.account
  assert.equal(own?.ownership, 'personal')
  assert.equal(own?.expiresAt, undefined)
  assert.equal(bought?.ownership, 'purchased')
  assert.equal(bought?.expiresAt, '2027-01-02')
  assert.equal(bought?.expiresLabel, 'до ~02.01.2027')
})

test('sortProfiles sorts by weekly DESC, 5h DESC, expiresAt ASC with missing values at bottom', () => {
  const profiles: MenuProfileLike[] = [
    makeProfile('no_data', 'agy', { type: 'google', updatedAt: 1, ownership: 'personal' }),
    makeProfile('low_week_high_5h', 'agy', {
      type: 'google', updatedAt: 1, ownership: 'purchased', expiresAt: '2027-01-09', expiresLabel: 'до ~09.01.2027',
      quota: [
        { label: 'Claude/3P Нед', usedPercent: 0, remainingPercent: 100, windowMinutes: 10_080 },
        { label: 'Gemini Нед', usedPercent: 80, remainingPercent: 20, windowMinutes: 10_080 },
        { label: 'Gemini 5ч', usedPercent: 5, remainingPercent: 95, windowMinutes: 300 }
      ]
    }),
    makeProfile('high_week_low_5h', 'agy', {
      type: 'google', updatedAt: 1, ownership: 'purchased', expiresAt: '2027-01-02', expiresLabel: 'до ~02.01.2027',
      quota: [
        { label: 'Gemini Нед', usedPercent: 10, remainingPercent: 90, windowMinutes: 10_080 },
        { label: 'Gemini 5ч', usedPercent: 70, remainingPercent: 30, windowMinutes: 300 }
      ]
    }),
    makeProfile('mid_week_mid_5h', 'agy', {
      type: 'google', updatedAt: 1, ownership: 'personal', expiresAt: '2027-01-04', expiresLabel: 'до 04.01.2027',
      quota: [
        { label: 'Gemini Нед', usedPercent: 50, remainingPercent: 50, windowMinutes: 10_080 },
        { label: 'Gemini 5ч', usedPercent: 40, remainingPercent: 60, windowMinutes: 300 }
      ]
    })
  ]

  // Verify Claude/3P 100% is ignored for agy weekly remaining calculation.
  assert.equal(profileQuotaRemaining(profiles[1], 'weekly'), 20)

  assert.deepEqual(sortProfiles(profiles, 'default').map(p => p.id),
    ['no_data', 'low_week_high_5h', 'high_week_low_5h', 'mid_week_mid_5h'])
  assert.deepEqual(sortProfiles(profiles, 'weekly').map(p => p.id),
    ['high_week_low_5h', 'mid_week_mid_5h', 'low_week_high_5h', 'no_data'])
  assert.deepEqual(sortProfiles(profiles, '5h').map(p => p.id),
    ['low_week_high_5h', 'mid_week_mid_5h', 'high_week_low_5h', 'no_data'])
  assert.deepEqual(sortProfiles(profiles, 'expires').map(p => p.id),
    ['high_week_low_5h', 'mid_week_mid_5h', 'low_week_high_5h', 'no_data'])
})

test('filterProfilesByOwnership filters personal/purchased and handles missing ownership safely', () => {
  const profiles: MenuProfileLike[] = [
    makeProfile('personal_1', 'agy', { type: 'google', updatedAt: 1, ownership: 'personal' }),
    makeProfile('purchased_1', 'agy', { type: 'google', updatedAt: 1, ownership: 'purchased' }),
    makeProfile('legacy_no_ownership', 'codex', { type: 'codex', updatedAt: 1 }),
    makeProfile('no_account', 'claude', null)
  ]

  assert.deepEqual(filterProfilesByOwnership(profiles, { showPersonal: true, showPurchased: true }).map(p => p.id),
    ['personal_1', 'purchased_1', 'legacy_no_ownership', 'no_account'])
  assert.deepEqual(filterProfilesByOwnership(profiles, { showPersonal: true, showPurchased: false }).map(p => p.id),
    ['personal_1', 'legacy_no_ownership', 'no_account'])
  assert.deepEqual(filterProfilesByOwnership(profiles, { showPersonal: false, showPurchased: true }).map(p => p.id),
    ['purchased_1'])
  assert.deepEqual(filterProfilesByOwnership(profiles, { showPersonal: false, showPurchased: false }).map(p => p.id),
    [])

  // Combined filter + sort
  const combined = prepareModelMenuProfiles(
    [
      makeProfile('p1', 'agy', { type: 'google', updatedAt: 1, ownership: 'purchased', expiresAt: '2027-01-10' }),
      makeProfile('p2', 'agy', { type: 'google', updatedAt: 1, ownership: 'personal', expiresAt: '2027-01-01' }),
      makeProfile('p3', 'agy', { type: 'google', updatedAt: 1, ownership: 'purchased', expiresAt: '2027-01-02' })
    ],
    { sort: 'expires', showPersonal: false, showPurchased: true }
  )
  assert.deepEqual(combined.map(p => p.id), ['p3', 'p1'])
})

test('loadModelMenuPrefs and saveModelMenuPrefs persist valid prefs and handle corrupted storage', () => {
  const store = new Map<string, string>()
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) }
  }
  assert.deepEqual(loadModelMenuPrefs(storage), defaultModelMenuPrefs)
  saveModelMenuPrefs({ sort: 'weekly', showPersonal: false, showPurchased: true }, storage)
  assert.deepEqual(loadModelMenuPrefs(storage), { sort: 'weekly', showPersonal: false, showPurchased: true })

  store.set('cockpit-lite:model-menu-prefs', '{invalid json')
  assert.deepEqual(loadModelMenuPrefs(storage), defaultModelMenuPrefs)
})

import assert from 'node:assert/strict'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  AgyFailover, agySnapshotAccount, evaluateAgyAccountQuota, isAccountBannedMessage, isAccountVerificationMessage,
  isAgyFailoverError, isQuotaFailureMessage, isSnapshotAccountBlocked, profileSupportsModel,
  selectAlternativeAgyProfile, selectInitialAgyProfile, shouldProactivelySwitchAccount
} from '../src/core/agy-failover.js'
import { loadConfig, type Profile } from '../src/core/config.js'
import { Hub } from '../src/core/hub.js'
import { Queue } from '../src/core/queue.js'
import { AgyDriver } from '../src/drivers/agy.js'
import { createServer } from '../src/server/index.js'
import { Attachments } from '../src/storage/attachments.js'
import { openDb } from '../src/storage/db.js'
import { chatById, createChat } from '../src/storage/history.js'
import { scratch, until } from './helpers.mjs'

const limits = { minWeeklyPct: 1.5, min5hPct: 5 }
const gemini = 'gemini-4-neon-medium'
const claude = 'claude-sonnet-4-6'
const profile = (id: string, name: string, driver: Profile['driver'] = 'agy'): Profile => ({
  id, driver, label: id, cwd: '.', model: gemini, models: [], env: { HOME: `/fixture/${name}` }, args: []
})
const profiles = [profile('default', '345'), profile('agy_635', '635'), profile('agy_185', '185'),
  profile('agy_m062', 'm062'), profile('agy_pp06', 'pp06'), profile('agy_n061', 'n061'), profile('codex', 'cx', 'codex')]

const account = (nick: string, weekly: number | null, fiveHour: number | null) => ({
  provider: 'Google', nick, home: `/fixture/${nick}/`, status: 'АКТИВЕН', selectable: true,
  quota_cache: { 'gemini-weekly': { remaining_pct: weekly }, 'gemini-5h': { remaining_pct: fiveHour } }
})
const directPool = [{ name: '635' }, { name: '185' }, { home: '/fixture/m062', plan: 'SHARED plan' },
  { name: 'pp06', priority: true }]
const snapshotAccounts = [account('345', 1.2, 92), account('635', 13.1, 80), account('185', 20.5, 95),
  account('m062', 1.6, 90), account('pp06', 1.9, 90), account('n061', 0, null)]
const selection = { profiles, snapshotAccounts, directPool, model: gemini, limits, chatLoadByProfile: new Map<string, number>() }

test('weekly and five-hour thresholds use raw percentages and strict comparisons', () => {
  for (const [weekly, fiveHour, expected] of [[1.2, 92, true], [3.2, 92, false], [20, 4, true], [1.5, 5, false]] as const) {
    assert.equal(shouldProactivelySwitchAccount(account('345', weekly, fiveHour), gemini, limits), expected)
  }
  assert.equal(agySnapshotAccount([{ ...snapshotAccounts[0], nick: 'wrong' }], profiles[0])?.nick, 'wrong')
  assert.equal(agySnapshotAccount([{ ...snapshotAccounts[1], home: undefined, nick: 'Google / 635' }], profiles[1])?.provider, 'Google')
})

test('a Terms-of-Service ban and verification errors are failover triggers, not only quota events', () => {
  // 13.12.2026: n061 и pp06 получили 403 «violation of Terms of Service». Ход на них не
  // пройдёт никогда, а признак quota не срабатывал — чаты бились в мёртвый аккаунт.
  const ban = 'AGY_ERROR: {"error_code":403,"short_error":"PERMISSION_DENIED (code 403): '
    + 'This service has been disabled in this account for violation of Terms of Service."}'
  assert.equal(isAccountBannedMessage(ban), true)
  assert.equal(isQuotaFailureMessage(ban), false, 'бан не должен притворяться исчерпанием квоты')
  assert.equal(isAgyFailoverError(ban), true)
  assert.equal(isAccountBannedMessage('RESOURCE_EXHAUSTED: quota'), false)
  assert.equal(isAccountBannedMessage('обычный ответ модели'), false)
  for (const error of [
    'HTTP 403 Forbidden',
    'PERMISSION_DENIED: access revoked',
    'Account has been suspended',
    'User does not have a valid license'
  ]) {
    assert.equal(isAccountBannedMessage(error), true, error)
    assert.equal(isAgyFailoverError(error), true, error)
  }
  for (const error of [
    'Verify your account to continue',
    'Account verification is required',
    'Eligibility check failed for this account',
    'User is not eligible for Antigravity'
  ]) {
    assert.equal(isAccountVerificationMessage(error), true, error)
    assert.equal(isAgyFailoverError(error), true, error)
  }
  // Статус из реестра доходит до снимка: забаненный аккаунт не выбирается.
  const banned = { ...account('pp06', 1.9, 100), status: 'заблокирован (403 ToS 13.12, апелляция)' }
  assert.equal(isSnapshotAccountBlocked(banned, gemini), true)
  const next = selectAlternativeAgyProfile({ ...selection, currentProfileId: 'agy_pp06' })
  assert.notEqual(next?.profileId, 'agy_pp06')
})

test('zero, disabled, unavailable and unknown accounts have distinct quota states', () => {
  assert.equal(isSnapshotAccountBlocked(snapshotAccounts[5], gemini), true)
  assert.equal(isSnapshotAccountBlocked(undefined, gemini), true)
  assert.equal(isSnapshotAccountBlocked({ ...account('a', 10, 20), selectable: false }, gemini), true)
  assert.equal(isSnapshotAccountBlocked({ ...account('a', 10, 20), status: 'expired' }, gemini), true)
  assert.equal(isSnapshotAccountBlocked({ ...account('a', 10, 20), status: 'Active' }, gemini), false)
  const partial = evaluateAgyAccountQuota(account('a', null, 7), gemini, limits)
  assert.equal(partial.effectiveRemaining, 7)
  const unknown = evaluateAgyAccountQuota(account('a', NaN, Infinity), gemini, limits)
  assert.equal(unknown.effectiveRemaining, null)
  assert.equal(unknown.shouldSwitch, false)
  assert.equal(selectAlternativeAgyProfile({ ...selection, currentProfileId: 'default',
    snapshotAccounts: [snapshotAccounts[5], account('185', null, null)] }), null)
})

test('Claude and Gemini use separate windows', () => {
  const entry = account('345', 24, 92)
  const combined = { ...entry, quota_cache: { ...entry.quota_cache,
    '3p-weekly': { remaining_pct: 12 }, '3p-5h': { remaining_pct: 2 } } }
  assert.equal(evaluateAgyAccountQuota(combined, gemini, limits).effectiveRemaining, 24)
  assert.equal(evaluateAgyAccountQuota(combined, claude.toUpperCase(), limits).effectiveRemaining, 2)
  assert.equal(shouldProactivelySwitchAccount(combined, claude, limits), true)
})

test('alternatives prefer live shared > 5%, skip low/disabled shared, fall back to personal and honor excludedProfileIds', () => {
  // In base snapshotAccounts, m062 (1.6%) and pp06 (1.9%) are <= 5% shared threshold, so personal agy_185 (20.5%) wins.
  const best = selectAlternativeAgyProfile({ ...selection, currentProfileId: 'default' })
  assert.equal(best?.profileId, 'agy_185')
  assert.equal(best?.effectiveRemaining, 20.5)
  assert.equal(best?.personal, true)

  // Live shared with weekly > 5% (12%) beats personal with 95%.
  const sharedVsPersonal = [
    account('635', 90, 95),
    account('185', 95, 95),
    account('m062', 12, 80),
    account('pp06', 5, 90) // weekly <= 5% -> skipped
  ]
  const sharedChoice = selectAlternativeAgyProfile({ ...selection, currentProfileId: 'default', snapshotAccounts: sharedVsPersonal })
  assert.equal(sharedChoice?.profileId, 'agy_m062')
  assert.equal(sharedChoice?.personal, false)

  // Shared marked via snapshot plan (покупной / продавец) is also recognized as shared.
  const snapshotPlanAccounts = [
    account('185', 95, 95),
    { ...account('635', 10, 80), plan: 'Покупной Ultra' }
  ]
  assert.equal(selectAlternativeAgyProfile({
    ...selection, currentProfileId: 'default', directPool: [], snapshotAccounts: snapshotPlanAccounts
  })?.profileId, 'agy_635')

  // Disabled/banned shared > 5% is skipped -> picks next live shared > 5%, or personal with max remaining.
  const skippedShared = [
    account('635', 20.1, 92),
    account('185', 20.5, 92),
    { ...account('m062', 60, 90), selectable: false },
    { ...account('pp06', 80, 90), status: 'заблокирован' }
  ]
  const personalFallback = { ...selection, currentProfileId: 'default', snapshotAccounts: skippedShared }
  assert.equal(selectAlternativeAgyProfile(personalFallback)?.profileId, 'agy_185')
  assert.equal(selectAlternativeAgyProfile({ ...personalFallback, chatLoadByProfile: new Map([['agy_185', 1]]) })?.profileId, 'agy_635')

  // Within shared tier, balance by lowest chatLoadByProfile, then higher effectiveRemaining.
  const twoShared = [account('185', 95, 95), account('m062', 30, 90), account('pp06', 40, 90)]
  assert.equal(selectAlternativeAgyProfile({ ...selection, currentProfileId: 'default', snapshotAccounts: twoShared })?.profileId, 'agy_pp06')
  assert.equal(selectAlternativeAgyProfile({
    ...selection, currentProfileId: 'default', snapshotAccounts: twoShared,
    chatLoadByProfile: new Map([['agy_pp06', 2], ['agy_m062', 1]])
  })?.profileId, 'agy_m062')

  // excludedProfileIds skips previously failed profiles in reactive failover.
  assert.equal(selectAlternativeAgyProfile({
    ...selection, currentProfileId: 'agy_m062', snapshotAccounts: twoShared,
    excludedProfileIds: new Set(['agy_m062', 'agy_pp06'])
  })?.profileId, 'agy_185')
  assert.equal(selectAlternativeAgyProfile({
    ...selection, currentProfileId: 'agy_185', snapshotAccounts: twoShared,
    excludedProfileIds: new Set(['agy_m062', 'agy_pp06', 'agy_185'])
  }), null)
})

test('initial distribution prefers live shared > 5%, balances load, and falls back to personal or default', () => {
  const options = { ...selection, fallbackProfileId: 'default',
    snapshotAccounts: [account('345', 50, 92), ...snapshotAccounts.slice(1)] }
  const load = new Map([['default', 36]])
  // m062 and pp06 have <= 5% weekly, so personal tier is used.
  assert.equal(selectInitialAgyProfile({ ...options, chatLoadByProfile: load }), 'agy_185')
  load.set('agy_185', 1)
  assert.equal(selectInitialAgyProfile({ ...options, chatLoadByProfile: load }), 'agy_635')
  assert.equal(selectInitialAgyProfile({ ...options, snapshotAccounts: [] }), 'default')
  // Live shared > 5% beats personal with 95%.
  assert.equal(selectInitialAgyProfile({
    ...options,
    snapshotAccounts: [account('185', 95, 95), account('pp06', 12, 92)]
  }), 'agy_pp06')
  // Shared <= 5% is skipped -> personal is picked.
  assert.equal(selectInitialAgyProfile({
    ...options,
    snapshotAccounts: [account('185', 7, 92), account('pp06', 5, 92)]
  }), 'agy_185')
})

test('recognizes quota diagnostics and ignores unrelated failures', () => {
  for (const error of ['no-quota', 'quota exceeded', 'QUOTA_EXCEEDED', 'Rate-limit', 'rate_limit_exceeded',
    'weekly limit reached', 'HTTP 429', 'RESOURCE_EXHAUSTED', 'credits exhausted', 'at capacity', 'Too many requests']) {
    assert.equal(isQuotaFailureMessage(error), true, error)
    assert.equal(isAgyFailoverError(error), true, error)
  }
  for (const error of ['Network disconnected', 'Invalid working directory', 'request 4290', 'ENOENT', 'Permission denied']) {
    assert.equal(isQuotaFailureMessage(error), false, error)
    assert.equal(isAgyFailoverError(error), false, error)
  }
})

test('environment and file switches disable reads even with a cached snapshot', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const file = join(directory, 'snapshot.json')
  const off = join(directory, 'off')
  const pool = join(directory, 'direct.json')
  await Promise.all([writeFile(file, JSON.stringify({ accounts: snapshotAccounts })), writeFile(pool, JSON.stringify(directPool))])
  const env = { AGY_FAILOVER_OFF_FILE: off, AGY_DIRECT_ACCOUNTS_PATH: pool,
    AGY_FAILOVER_DISABLED: '0', AGY_FAILOVER_MIN_WEEKLY_PCT: '2.5', AGY_FAILOVER_MIN_5H_PCT: 'bad',
    AGY_FAILOVER_SHARED_MIN_WEEKLY_PCT: '7.5' }
  const failover = new AgyFailover({ quotaSources: [{ file, cwd: directory }] }, env)
  assert.deepEqual(failover.limits, { minWeeklyPct: 2.5, min5hPct: 5, sharedMinWeeklyPct: 7.5 })
  assert.deepEqual(await failover.snapshot(), { snapshotAccounts, directPool })
  await writeFile(off, '')
  assert.equal(failover.isEnabled(), false)
  assert.equal(await failover.snapshot(), undefined)
  await unlink(off)
  env.AGY_FAILOVER_DISABLED = '1'
  assert.equal(failover.isEnabled(), false)
  assert.equal(await failover.snapshot(), undefined)
  env.AGY_FAILOVER_DISABLED = '0'
  assert.equal(failover.isEnabled(), true)
})

async function configFixture(t: TestContext, weekly: number) {
  const { directory, clean } = await scratch()
  const file = join(directory, 'snapshot.json')
  const log = join(directory, 'turns.ndjson')
  const binary = join(directory, 'agy.mjs')
  const configPath = join(directory, 'test.toml')
  await writeFile(file, JSON.stringify({ accounts: [account('345', weekly, 92), account('635', 75, 92), ...snapshotAccounts.slice(2)] }))
  await writeFile(binary, `#!${process.execPath}
import { appendFileSync, existsSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
const profile = process.env.TEST_PROFILE
const id = 'native-' + profile
const emit = frame => console.log(JSON.stringify(frame))
emit({ event: 'init', conversation_id: id })
for await (const line of createInterface({ input: process.stdin })) {
  const text = JSON.parse(line).message.content
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ profile, text, args: process.argv.slice(2) }) + '\\n')
  emit({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE', step_index: 1 } })
  if (text.includes('held first turn') && profile === 'default') {
    while (!existsSync(${JSON.stringify(join(directory, 'hold.release'))})) await sleep(20)
  }
  if (text.includes('stderr case') && profile === 'default') {
    writeSync(2, 'HTTP 429: too many requests\\n')
    process.exit(1)
  }
  if (text.includes('tool failure')) {
    emit({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'fixture' } })
  }
  const failed = text.includes('quota failure') && (profile === 'default' || text.includes('both profiles'))
  emit({ event: 'result', result: failed ? { status: 'ERROR', error: { code: 'RESOURCE_EXHAUSTED' } }
    : { status: 'SUCCESS', response: 'answer from ' + profile } })
}
`, { mode: 0o700 })
  await writeFile(configPath, `
[quotas]
file = ${JSON.stringify(file)}
format = "accounts-snapshot"
${[['default', '345'], ['agy_185', '185'], ['agy_635', '635']].map(([id, name]) => `[profiles.${id}]
driver = "agy"
model = "${gemini}"
env = { HOME = "/fixture/${name}", TEST_PROFILE = "${id}" }
${id === 'agy_635' ? 'users = ["other-user"]' : ''}
`).join('\n')}
`)
  t.after(clean)
  const config = loadConfig({ COCKPIT_CONFIG: configPath, COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy', COCKPIT_AGY_BIN: binary })
  const turns = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { profile: string; text: string; args: string[] })
  return { config, directory, binary, turns }
}

async function queueFixture(t: TestContext, weekly: number) {
  const { config, directory, binary, turns } = await configFixture(t, weekly)
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const driver = new AgyDriver(binary)
  const failover = new AgyFailover(config, { AGY_FAILOVER_OFF_FILE: join(directory, 'off'),
    AGY_DIRECT_ACCOUNTS_PATH: join(directory, 'absent-pool.json') })
  const queue = new Queue(db, hub, new Attachments(db, directory),
    { agy: driver, codex: driver, claude: driver, 'openai-compat': driver }, config, undefined, undefined, failover)
  t.after(async () => { await queue.close(); hub.close(); db.close() })
  const chat = createChat(db, { owner: 'alice', title: 'Failover', profileId: 'default' })
  db.prepare('UPDATE chats SET selected_model=?,effort=? WHERE id=?').run('gemini-4-neon', 'high', chat.id)
  function send(text: string) {
    return queue.enqueue(chat.id, chat.owner, { text, clientMessageId: text, quote: null, attachments: [] })
  }
  function finish(ticket: string) {
    return until(() => db.prepare('SELECT attempt,outcome,status FROM queue_items WHERE ticket=? AND finished_at IS NOT NULL').get(ticket))
  }
  return { db, chat, queue, send, finish, turns, directory }
}

test('proactive failover waits for the current turn, carries history and preserves model and effort', async t => {
  const { directory, db, chat, send, finish, turns } = await queueFixture(t, 1.2)
  db.prepare('UPDATE chats SET router_locked=1 WHERE id=?').run(chat.id)
  const first = send('held first turn')
  await until(async () => (await turns()).length === 1)
  db.prepare('UPDATE chats SET router_locked=0 WHERE id=?').run(chat.id)
  const second = send('next queued turn')
  assert.equal(chatById(db, chat.id)?.profile_id, 'default')
  await writeFile(join(directory, 'hold.release'), '')
  await finish(first.ticket)
  assert.equal((await finish(second.ticket)).outcome, 'completed')
  const [before, after] = await turns()
  assert.equal(before.profile, 'default')
  assert.equal(after.profile, 'agy_185')
  assert.match(after.text, /user: held first turn/)
  assert.match(after.text, /assistant: answer from default/)
  assert.deepEqual(after.args.slice(-4), ['--model', 'gemini-4-neon', '--effort', 'high'])
  const segments = db.prepare('SELECT profile_id,writable FROM session_segments WHERE chat_id=? ORDER BY id').all(chat.id)
  assert.deepEqual(segments.map(row => [row.profile_id, row.writable]), [['default', 0], ['agy_185', 1]])
})

test('reactive failover retries the same ticket once and never repeats a tool', async t => {
  for (const [text, expectedAttempts, expectedOutcome] of [
    ['quota failure', 2, 'completed'],
    ['quota failure on both profiles', 2, 'failed'],
    ['quota failure after tool failure', 1, 'failed'],
    ['stderr case', 2, 'completed']
  ] as const) {
    await t.test(text, async t => {
      const { chat, db, send, finish, turns } = await queueFixture(t, 24)
      const result = await finish(send(text).ticket)
      assert.equal(result.attempt, expectedAttempts)
      assert.equal(result.outcome, expectedOutcome)
      assert.equal(result.status, 'delivered')
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE chat_id=? AND role='user'").get(chat.id)?.count, 1)
      assert.deepEqual((await turns()).map(turn => turn.profile), expectedAttempts === 2 ? ['default', 'agy_185'] : ['default'])
    })
  }
})

test('queue honors the off file for proactive and reactive failover', async t => {
  const { directory, send, finish, turns } = await queueFixture(t, 1.2)
  await writeFile(join(directory, 'off'), '')
  const result = await finish(send('quota failure').ticket)
  assert.equal(result.attempt, 1)
  assert.equal(result.outcome, 'failed')
  assert.deepEqual((await turns()).map(turn => turn.profile), ['default'])
})

test('a locked chat stays on its profile on quota failure when no candidate supports its model', async t => {
  const { db, chat, send, finish, turns } = await queueFixture(t, 1.2)
  db.prepare('UPDATE chats SET router_locked=1 WHERE id=?').run(chat.id)
  const result = await finish(send('quota failure').ticket)
  assert.equal(result.attempt, 1)
  assert.equal(result.outcome, 'failed')
  assert.equal(chatById(db, chat.id)?.profile_id, 'default')
  assert.equal(chatById(db, chat.id)?.selected_model, 'gemini-4-neon')
  assert.deepEqual((await turns()).map(turn => turn.profile), ['default'])
})

test('a locked chat allows reactive agy failover to another live agy account supporting the same model and preserves it', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const snapshotFile = join(directory, 'snapshot.json')
  const log = join(directory, 'turns.ndjson')
  const binary = join(directory, 'agy.mjs')
  const configPath = join(directory, 'test.toml')

  const accounts = [
    account('345', 1.2, 92),
    account('185', 85, 95),
    account('635', 75, 90)
  ]
  await writeFile(snapshotFile, JSON.stringify({ accounts }))
  await writeFile(binary, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const profile = process.env.TEST_PROFILE
const emit = frame => console.log(JSON.stringify(frame))
emit({ event: 'init', conversation_id: 'native-' + profile })
for await (const line of createInterface({ input: process.stdin })) {
  const text = JSON.parse(line).message.content
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ profile, text, args: process.argv.slice(2) }) + '\\n')
  emit({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE', step_index: 1 } })
  const failed = text.includes('quota failure') && profile === 'default'
  emit({ event: 'result', result: failed ? { status: 'ERROR', error: { code: 'RESOURCE_EXHAUSTED' } }
    : { status: 'SUCCESS', response: 'answer from ' + profile } })
}
`, { mode: 0o700 })

  // agy_185 has higher quota (85%) but only supports claude; agy_635 has default claude AND supports gemini in models.
  await writeFile(configPath, `
[quotas]
file = ${JSON.stringify(snapshotFile)}
format = "accounts-snapshot"

[profiles.default]
driver = "agy"
model = "${gemini}"
env = { HOME = "/fixture/345", TEST_PROFILE = "default" }

[profiles.agy_185]
driver = "agy"
model = "${claude}"
models = { "${claude}" = {} }
env = { HOME = "/fixture/185", TEST_PROFILE = "agy_185" }

[profiles.agy_635]
driver = "agy"
model = "${claude}"
models = { "${claude}" = {}, "${gemini}" = {} }
env = { HOME = "/fixture/635", TEST_PROFILE = "agy_635" }
`)

  const config = loadConfig({ COCKPIT_CONFIG: configPath, COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy', COCKPIT_AGY_BIN: binary })
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const driver = new AgyDriver(binary)
  const failover = new AgyFailover(config, {
    AGY_FAILOVER_DISABLED: '0',
    AGY_FAILOVER_OFF_FILE: join(directory, 'off'),
    AGY_DIRECT_ACCOUNTS_PATH: join(directory, 'absent-pool.json')
  })
  const queue = new Queue(db, hub, new Attachments(db, directory),
    { agy: driver, codex: driver, claude: driver, 'openai-compat': driver }, config, undefined, undefined, failover)
  t.after(async () => { await queue.close(); hub.close(); db.close() })

  const turns = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { profile: string; text: string; args: string[] })
  const finish = (ticket: string) =>
    until(() => db.prepare('SELECT attempt,outcome,status FROM queue_items WHERE ticket=? AND finished_at IS NOT NULL').get(ticket))

  // Unit check for profileSupportsModel & requireModel filtering.
  assert.equal(profileSupportsModel(config.profiles.agy_185, gemini), false)
  assert.equal(profileSupportsModel(config.profiles.agy_635, gemini), true)
  assert.equal(selectAlternativeAgyProfile({
    profiles: Object.values(config.profiles),
    snapshotAccounts: accounts,
    currentProfileId: 'default',
    model: gemini,
    requireModel: true,
    limits,
    chatLoadByProfile: new Map()
  })?.profileId, 'agy_635')

  // Chat has router_locked=1 and selected_model=null (effective model = default's gemini).
  const chat = createChat(db, { owner: 'alice', title: 'Locked Failover', profileId: 'default' })
  db.prepare('UPDATE chats SET router_locked=1 WHERE id=?').run(chat.id)

  // Proactive failover must NOT switch a locked chat when the turn succeeds.
  const ok = queue.enqueue(chat.id, chat.owner, { text: 'normal turn', clientMessageId: 'normal', quote: null, attachments: [] })
  assert.equal((await finish(ok.ticket)).outcome, 'completed')
  assert.equal(chatById(db, chat.id)?.profile_id, 'default')

  // Reactive failover on quota error MUST skip agy_185 (wrong model), switch to agy_635, and explicitly preserve gemini.
  const fail = queue.enqueue(chat.id, chat.owner, { text: 'quota failure', clientMessageId: 'quota', quote: null, attachments: [] })
  const res = await finish(fail.ticket)
  assert.equal(res.outcome, 'completed')
  assert.equal(res.attempt, 2)
  const updated = chatById(db, chat.id)
  assert.equal(updated?.profile_id, 'agy_635')
  assert.equal(updated?.selected_model, gemini)
  assert.equal(updated?.router_locked, 1)

  const trace = await turns()
  assert.deepEqual(trace.map(t => t.profile), ['default', 'default', 'agy_635'])
  assert.deepEqual(trace[2].args.slice(-2), ['--model', gemini])
  const latestSeg = db.prepare('SELECT profile_id,selected_model,writable FROM session_segments WHERE chat_id=? ORDER BY id DESC LIMIT 1')
    .get(chat.id)
  assert.deepEqual({ ...latestSeg }, { profile_id: 'agy_635', selected_model: gemini, writable: 1 })
})

test('POST /api/chats spreads default requests using current loads and honors explicit profiles and access', async t => {
  const { config, directory } = await configFixture(t, 50)
  const old = { ...process.env }
  t.after(() => {
    for (const key of ['AGY_FAILOVER_DISABLED', 'AGY_FAILOVER_OFF_FILE', 'AGY_DIRECT_ACCOUNTS_PATH']) {
      if (old[key] === undefined) delete process.env[key]
      else process.env[key] = old[key]
    }
  })
  process.env.AGY_FAILOVER_DISABLED = '0'
  process.env.AGY_FAILOVER_OFF_FILE = join(directory, 'off')
  process.env.AGY_DIRECT_ACCOUNTS_PATH = join(directory, 'absent-pool.json')
  const { app, db } = await createServer(config)
  t.after(() => app.close())
  for (let i = 0; i < 3; i++) createChat(db, { owner: 'alice', title: 'existing', profileId: 'default' })
  db.prepare('UPDATE chats SET archived=1 WHERE id=?').run(createChat(db, { owner: 'alice', title: 'archived', profileId: 'agy_185' }).id)
  const create = (profileId?: string) => app.inject({ method: 'POST', url: '/api/chats',
    headers: { 'x-cockpit-user': 'alice' }, payload: { title: 'new', profileId } })
  const responses = await Promise.all([create(), create('default'), create(), create()])
  assert.ok(responses.every(response => response.statusCode === 201))
  assert.deepEqual(responses.map(response => response.json().profileId).sort(), ['agy_185', 'agy_185', 'agy_185', 'default'])
  assert.equal((await create('agy_185')).json().profileId, 'agy_185')
  assert.equal((await create('agy_635')).statusCode, 404)
})

async function multiProfileFixture(t: TestContext, options: {
  failProfiles: Record<string, { mode: 'startup-stderr' | 'result'; message: string }>
}) {
  const { directory, clean } = await scratch()
  t.after(clean)
  const snapshotFile = join(directory, 'snapshot.json')
  const directPoolFile = join(directory, 'direct.json')
  const log = join(directory, 'turns.ndjson')
  const binary = join(directory, 'agy.mjs')
  const configPath = join(directory, 'test.toml')

  const accounts = [
    account('m062', 35, 90),
    account('pp06', 25, 90),
    account('185', 85, 95)
  ]
  const pool = [
    { home: '/fixture/m062', plan: 'SHARED plan' },
    { name: 'pp06', priority: true },
    { name: '185' }
  ]
  await writeFile(snapshotFile, JSON.stringify({ accounts }))
  await writeFile(directPoolFile, JSON.stringify(pool))
  await writeFile(binary, `#!${process.execPath}
import { appendFileSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
const profile = process.env.TEST_PROFILE
const failMap = ${JSON.stringify(options.failProfiles)}
const failure = failMap[profile]
if (failure?.mode === 'startup-stderr') {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ phase: 'startup-fail', profile }) + '\\n')
  writeSync(2, failure.message + '\\n')
  process.exit(1)
}
const emit = frame => console.log(JSON.stringify(frame))
emit({ event: 'init', conversation_id: 'native-' + profile })
for await (const line of createInterface({ input: process.stdin })) {
  const text = JSON.parse(line).message.content
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ phase: 'turn', profile, text }) + '\\n')
  emit({ event: 'step_update', step_update: { step_type: 'user_input', state: 'DONE', step_index: 1 } })
  if (failure?.mode === 'result' && !text.includes('warm-up')) {
    emit({ event: 'result', result: { status: 'ERROR', error: failure.message } })
  } else {
    emit({ event: 'result', result: { status: 'SUCCESS', response: 'ok from ' + profile } })
  }
}
`, { mode: 0o700 })

  await writeFile(configPath, `
[quotas]
file = ${JSON.stringify(snapshotFile)}
format = "accounts-snapshot"

[profiles.agy_m062]
driver = "agy"
model = "${gemini}"
env = { HOME = "/fixture/m062", TEST_PROFILE = "agy_m062" }

[profiles.agy_pp06]
driver = "agy"
model = "${gemini}"
env = { HOME = "/fixture/pp06", TEST_PROFILE = "agy_pp06" }

[profiles.agy_185]
driver = "agy"
model = "${gemini}"
env = { HOME = "/fixture/185", TEST_PROFILE = "agy_185" }

[profiles.codex]
driver = "codex"
model = "gpt-5.4"
env = { HOME = "/fixture/cx", TEST_PROFILE = "codex" }
`)

  const config = loadConfig({
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_AGY_BIN: binary
  })
  const db = openDb(':memory:')
  const hub = new Hub(db)
  const driver = new AgyDriver(binary)
  const failover = new AgyFailover(config, {
    AGY_FAILOVER_DISABLED: '0',
    AGY_FAILOVER_OFF_FILE: join(directory, 'off'),
    AGY_DIRECT_ACCOUNTS_PATH: directPoolFile
  })
  const queue = new Queue(db, hub, new Attachments(db, directory),
    { agy: driver, codex: driver, claude: driver, 'openai-compat': driver }, config, undefined, undefined, failover)
  t.after(async () => { await queue.close(); hub.close(); db.close() })

  const events = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { phase: string; profile: string; text?: string })
  const finish = (ticket: string) =>
    until(() => db.prepare('SELECT attempt,outcome,status FROM queue_items WHERE ticket=? AND finished_at IS NOT NULL').get(ticket))

  return { db, queue, events, finish }
}

test('reactive failover switches across shared and personal on startup Verify/403 and carries context', async t => {
  const { db, queue, events, finish } = await multiProfileFixture(t, {
    failProfiles: {
      agy_m062: { mode: 'startup-stderr', message: 'Verify your account: Eligibility check failed' },
      agy_pp06: { mode: 'startup-stderr', message: 'PERMISSION_DENIED (code 403): violation of Terms of Service' }
    }
  })
  const chat = createChat(db, { owner: 'alice', title: 'Shared Failover', profileId: 'agy_m062' })
  // Seed prior conversation history so carry_text transfer is verified.
  const seg0 = Number(db.prepare(`INSERT INTO session_segments(chat_id,profile_id,driver,selected_model,created_at,writable)
    VALUES (?,?,?,?,?,1)`).run(chat.id, 'agy_m062', 'agy', gemini, Date.now() - 2000).lastInsertRowid)
  db.prepare(`INSERT INTO messages(id,chat_id,segment_id,author,role,text,created_at,sender_kind,sender_label)
    VALUES ('m-prev-u',?,?,'alice','user','remember secret key omega-77',?,'human','Alice')`).run(chat.id, seg0, Date.now() - 1500)
  db.prepare(`INSERT INTO messages(id,chat_id,segment_id,role,text,created_at,sender_kind,sender_label)
    VALUES ('m-prev-a',?,?,'assistant','Stored omega-77.',?,'agent','Агент')`).run(chat.id, seg0, Date.now() - 1000)

  const receipt = queue.enqueue(chat.id, chat.owner, {
    text: 'what is the secret key?',
    clientMessageId: 'verify-403-carry',
    attachments: [],
    quote: null
  })
  const done = await finish(receipt.ticket)
  assert.equal(done.outcome, 'completed')
  assert.equal(done.attempt, 3)
  assert.equal(chatById(db, chat.id)?.profile_id, 'agy_185')

  const trace = await events()
  assert.deepEqual(trace.map(e => [e.phase, e.profile]), [
    ['startup-fail', 'agy_m062'],
    ['startup-fail', 'agy_pp06'],
    ['turn', 'agy_185']
  ])
  assert.match(trace[2].text ?? '', /omega-77/)
  assert.match(trace[2].text ?? '', /what is the secret key\?/)

  const segments = db.prepare('SELECT profile_id,writable,carry_text FROM session_segments WHERE chat_id=? ORDER BY id').all(chat.id)
  assert.deepEqual(segments.map(s => [s.profile_id, s.writable]), [
    ['agy_m062', 0],
    ['agy_pp06', 0],
    ['agy_185', 1]
  ])
  assert.match(String(segments[2].carry_text), /omega-77/)
})

test('reactive failover stops cleanly without infinite loop when all candidates fail', async t => {
  const { db, queue, events, finish } = await multiProfileFixture(t, {
    failProfiles: {
      agy_m062: { mode: 'result', message: 'RESOURCE_EXHAUSTED: weekly limit reached' },
      agy_pp06: { mode: 'startup-stderr', message: 'Account verification is required' },
      agy_185: { mode: 'startup-stderr', message: 'HTTP 403 PERMISSION_DENIED' }
    }
  })
  const chat = createChat(db, { owner: 'alice', title: 'All Fail', profileId: 'agy_m062' })
  const receipt = queue.enqueue(chat.id, chat.owner, {
    text: 'try all candidates',
    clientMessageId: 'all-candidates-fail',
    attachments: [],
    quote: null
  })
  const done = await finish(receipt.ticket)
  assert.equal(done.outcome, 'failed')
  assert.equal(done.attempt, 3)
  const trace = await events()
  assert.deepEqual(trace.map(e => e.profile), ['agy_m062', 'agy_pp06', 'agy_185'])
})

test('non-agy profiles are not touched by automatic failover', async t => {
  const { db, queue, events, finish } = await multiProfileFixture(t, {
    failProfiles: {
      codex: { mode: 'result', message: 'HTTP 429 quota exceeded' }
    }
  })
  const chat = createChat(db, { owner: 'alice', title: 'Codex Chat', profileId: 'codex' })
  const receipt = queue.enqueue(chat.id, chat.owner, {
    text: 'run on codex',
    clientMessageId: 'codex-no-failover',
    attachments: [],
    quote: null
  })
  const done = await finish(receipt.ticket)
  assert.equal(done.outcome, 'failed')
  assert.equal(done.attempt, 1)
  assert.equal(chatById(db, chat.id)?.profile_id, 'codex')
  assert.deepEqual((await events()).map(e => e.profile), ['codex'])
})

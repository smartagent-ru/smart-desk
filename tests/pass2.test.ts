import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import WebSocket from 'ws'
import { loadConfig } from '../src/core/config.js'
import { createServer } from '../src/server/index.js'
import type { Account, ChatSummary, HistoryMessage, LiveEvent, Receipt } from '../src/shared/protocol.js'
import { fixture, scratch, until } from './helpers.mjs'

const line = (row: object) => JSON.stringify(row) + '\n'

async function environment(t: TestContext, directory: string, raw: string) {
  const configFile = join(directory, 'test.toml')
  await writeFile(configFile, raw)
  const config = loadConfig({ COCKPIT_CONFIG: configFile, COCKPIT_DATA_DIR: directory,
    COCKPIT_AGY_BIN: fixture, COCKPIT_AUTH_MODE: 'proxy' })
  const { app, db } = await createServer(config)
  t.after(() => app.close())
  const call = (url: string, payload?: object, method: 'GET' | 'POST' | 'PATCH' = payload ? 'POST' : 'GET') =>
    app.inject({ method, url, payload, headers: { 'x-cockpit-user': 'alice' } })
  return { app, db, call, config }
}

test('accounts snapshot resolves profile homes and parses provider windows and timestamps', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const file = join(directory, 'snapshot.json')
  const home = join(directory, 'account')
  const measured_at = '2026-01-02T03:04:05Z'
  const reset = '2026-01-02T08:04:05Z'
  await writeFile(file, JSON.stringify({ accounts: [
    { provider: 'google', home, login: 'fixture@example.test', plan: 'Fixture Ultra', status: 'active',
      quota_cache: { 'gemini-5h': { remaining_pct: 94.2, reset, measured_at },
        '3p-weekly': { remaining_pct: 0, reset: 'invalid', measured_at },
        'gemini-weekly': { remaining_pct: 'unsupported' } } },
    { provider: 'claude', nick: 'claude-fixture', login: 'claude@example.test', plan: 'Fixture Plan', status: 'active',
      quota_cache: { 'claude-5h': { remaining_pct: 21, reset, measured_at } } }
  ] }))
  const { call } = await environment(t, directory, `
[profiles.default]
env = { HOME = ${JSON.stringify(home + '/')} }
[profiles.claude-fixture]
driver = "claude"
[[quotas.sources]]
format = "accounts-snapshot"
file = ${JSON.stringify(file)}
`)
  const profiles = (await call('/api/profiles')).json<{ id: string; account: Account }[]>()
  const account = profiles.find(profile => profile.id === 'default')!.account
  assert.deepEqual([account.login, account.plan, account.status, account.quotaAt],
    ['fixture@example.test', 'Fixture Ultra', 'active', Date.parse(measured_at)])
  assert.equal(account.quota?.length, 2)
  assert.deepEqual(account.quota?.[0], { label: 'Gemini 5ч', windowMinutes: 300, usedPercent: 100 - 94.2,
    remainingPercent: 94, resetsAt: new Date(reset).toISOString() })
  assert.equal(account.quota?.[1].remainingPercent, 0)
  assert.equal(account.quota?.[1].resetsAt, undefined)
  assert.equal(profiles.find(profile => profile.id === 'claude-fixture')!.account.quota?.[0].remainingPercent, 21)
})

const legacySource = (file: string, command = '') => `
[[legacy.sources]]
id = "transcript"
owner = "alice"
chat_id = "imported-chat"
title = "Imported fixture"
file = ${JSON.stringify(file)}
native_id = "fixture-native"
${command}
`
const chatPath = '/api/chats/imported-chat'

test('chat summaries expose the legacy queue while synchronization is enabled', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const transcript = join(directory, 'legacy.jsonl')
  const snapshot = join(directory, 'status.json')
  const queuedItems = [
    { id: 'legacy-1', text: 'First queued message', createdAt: 123 },
    { id: 'legacy-2', text: 'Second queued message' }
  ]
  await Promise.all([
    writeFile(transcript, line({ id: 'initial', role: 'assistant', text: 'Fixture', createdAt: 1 })),
    writeFile(snapshot, JSON.stringify({
      'fixture-native': { state: 'running', label: 'Working', queuedItems, queuePaused: true }
    }))
  ])
  const { call } = await environment(t, directory, `
[legacy]
status_command = ${JSON.stringify([process.execPath, '-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', snapshot])}
${legacySource(transcript, 'bridge_send_command = ["true"]')}
`)
  const status = async () => (await call('/api/chats')).json<ChatSummary[]>()
    .find(chat => chat.id === 'imported-chat')?.liveStatus
  await until(async () => (await status())?.queuedItems?.length)
  assert.deepEqual(await status(), { state: 'running', label: 'Working', queuedItems, queuePaused: true })

  assert.equal((await call(chatPath + '/prefs', { bridgeEnabled: false }, 'PATCH')).statusCode, 200)
  assert.equal((await status())?.queuedItems, undefined)
  assert.equal((await status())?.queuePaused, undefined)
})

test('external delegate metadata merges with SQLite runs and links logs for chat readers', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const transcript = join(directory, 'legacy.jsonl')
  const log = join(directory, 'worker.out')
  const snapshot = join(directory, 'status.json')
  const startedAt = Date.now()
  const shared = { id: 'shared-run', title: 'External name', summary: 'Checks a fixture', status: 'running',
    engine: 'codex', startedAt, logPath: log }
  const script = { id: 'script-run', title: 'Background script', kind: 'script', status: 'running', startedAt }
  await Promise.all([
    writeFile(transcript, line({ id: 'initial', role: 'assistant', text: 'Fixture', createdAt: 1 })),
    writeFile(log, 'Synthetic log'),
    writeFile(snapshot, JSON.stringify({ 'fixture-native': { state: 'idle', label: 'Idle', delegateItems: [shared, script] } }))
  ])
  const { app, call, db } = await environment(t, directory, `
[legacy]
status_command = ${JSON.stringify([process.execPath, '-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', snapshot])}
${legacySource(transcript, 'bridge_send_command = ["true"]')}
`)
  await until(async () => (await call(chatPath + '/delegates')).json().some?.((run: { id: string }) => run.id === script.id))
  db.prepare('INSERT INTO delegates VALUES (?,?,?,?,?,?,?,?)')
    .run('imported-chat', shared.id, 'SQLite name', 'done', null, startedAt, startedAt + 1, 'Result')
  assert.deepEqual((await call(chatPath + '/delegates')).json(), [
    script, { ...shared, title: 'SQLite name', status: 'done', detail: 'Result', messageId: null, finishedAt: startedAt + 1 }
  ])
  assert.equal((await call('/api/chats')).json<ChatSummary[]>()[0].liveStatus?.delegates, 1)

  const member = (await call('/api/users', { username: 'reader', displayName: 'Reader',
    password: 'synthetic reader passphrase', role: 'member', allowedChats: [] })).json()
  const read = (url: string) => app.inject({ url, headers: { 'x-cockpit-user': 'reader' } })
  const logUrl = '/api/files?' + new URLSearchParams({ path: log })
  assert.equal((await read(chatPath + '/delegates')).statusCode, 404)
  assert.equal((await read(logUrl)).statusCode, 404)
  assert.equal((await call('/api/users/' + member.id, { allowedChats: ['imported-chat'] }, 'PATCH')).statusCode, 200)
  assert.equal((await read(chatPath + '/delegates')).statusCode, 200)
  const download = await read(logUrl + '&download=1')
  assert.equal(download.body, 'Synthetic log')
  assert.match(String(download.headers['content-disposition']), /^attachment;/)
})

test('bridge dispatch uses literal arguments and imports canonical history with polling disabled', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const transcript = join(directory, 'legacy.jsonl')
  const directLog = join(directory, 'direct.ndjson')
  const bridgeLog = join(directory, 'bridge.ndjson')
  const script = join(directory, 'bridge.mjs')
  await Promise.all([
    writeFile(transcript, line({ uuid: 'initial', type: 'assistant', message: { content: 'Archive' }, timestamp: 1000 })),
    writeFile(script, `
import { appendFile } from 'node:fs/promises'
const [log, transcript, target, sender, text] = process.argv.slice(2)
await appendFile(log, JSON.stringify([target, sender, text, process.argv.length]) + '\\n')
const at = Date.now()
const marker = text === 'Mail follows bridge' ? '\\u200c\\u200c' : '\\u2063\\u200c\\u200b\\u200c\\u2063'
await appendFile(transcript, [
  { uuid: 'input:' + at, type: 'user', message: { content: marker + text }, timestamp: new Date(at).toISOString() },
  { uuid: 'reply:' + at, type: 'assistant', message: { content: 'Bridge reply' }, timestamp: new Date(at + 1000).toISOString() }
].map(row => JSON.stringify(row) + '\\n').join(''))
`)
  ])
  const { call, db, config } = await environment(t, directory, `
[profiles.default]
env = { FAKE_STATE = ${JSON.stringify(directLog)} }
[legacy]
poll_interval_ms = 0
${legacySource(transcript, 'format = "claude"\nbridge_send_command = ' +
    JSON.stringify([process.execPath, script, bridgeLog, transcript, 'id={native_id}', 'from={sender_label}']))}
`)
  assert.equal(config.legacyPollIntervalMs, 0)
  const get = async () => (await call(chatPath + '/messages')).json<{ messages: HistoryMessage[] }>().messages
  const summary = await until(async () => (await call('/api/chats')).json<ChatSummary[]>()[0])
  assert.equal(summary.bridgeAvailable, true)
  assert.equal(summary.bridgeEnabled, true)
  const text = 'literal "${text}" $(fixture)\nещё строка'
  const input = { text, clientMessageId: 'bridge-client-id' }
  const response = await call(chatPath + '/messages', input)
  assert.equal(response.statusCode, 202)
  const queued = response.json<Receipt & { message: HistoryMessage }>()
  assert.deepEqual([queued.status, queued.receiptKind, queued.bridged], ['queued', 'sqlite', true])
  assert.deepEqual([queued.message.id, queued.message.text, queued.message.receipt?.status], [queued.messageId, text, 'queued'])
  assert.equal((await get()).filter(row => row.id === queued.messageId).length, 1)
  await until(() => db.prepare("SELECT 1 FROM queue_items WHERE ticket=? AND status='delivered'").get(queued.ticket))
  const delivered = (await call(chatPath + '/messages', input)).json<Receipt>()
  assert.deepEqual([delivered.ticket, delivered.status, delivered.nativeId, delivered.outcome],
    [queued.ticket, 'delivered', 'fixture-native', 'pending'])
  await until(async () => (await get()).some(row => row.text === 'Bridge reply'))
  const history = await get()
  assert.deepEqual(history.map(row => row.text), ['Archive', text, 'Bridge reply'])
  assert.deepEqual([history[1].id, history[1].senderKind, history[1].senderLabel], [queued.messageId, 'human', 'alice'])
  assert.deepEqual({ ...db.prepare('SELECT author,text,bridge_staging FROM messages WHERE id=?').get(queued.messageId) },
    { author: 'alice', text, bridge_staging: 0 })
  assert.deepEqual(JSON.parse((await readFile(bridgeLog, 'utf8')).trim()), ['id=fixture-native', 'from=alice', text, 7])
  await assert.rejects(readFile(directLog), { code: 'ENOENT' })

  assert.equal((await call(chatPath + '/prefs', { bridgeEnabled: 0 }, 'PATCH')).json().bridgeEnabled, false)
  const direct = (await call(chatPath + '/messages', { text: 'Direct message', clientMessageId: 'direct' })).json<Receipt>()
  await until(async () => (await get()).some(row => row.receipt?.ticket === direct.ticket && row.receipt.outcome === 'completed'))
  assert.match(await readFile(directLog, 'utf8'), /Direct message/)
  assert.equal((await call(chatPath + '/prefs', { bridgeEnabled: 1 }, 'PATCH')).json().bridgeEnabled, true)

  const mail = { text: 'Mail follows bridge', clientMessageId: 'mail' }
  const mailTicket = (await call('/api/sessions/fixture-native/queue', mail)).json<Receipt>()
  assert.equal(mailTicket.bridged, true)
  await until(() => db.prepare('SELECT 1 FROM messages WHERE id=? AND bridge_staging=0').get(mailTicket.messageId))
  assert.equal((await get()).filter(row => row.text === mail.text).length, 1)
  assert.equal(db.prepare('SELECT text FROM messages WHERE id=?').get(mailTicket.messageId)?.text, mail.text)
  assert.doesNotMatch(await readFile(directLog, 'utf8'), /Mail follows bridge/)

  await call(chatPath + '/queue/pause', { paused: true })
  const oldInput = { text: 'Earlier pending bridge entry', clientMessageId: 'earlier-bridge' }
  const earlier = (await call(chatPath + '/messages', oldInput)).json<Receipt>()
  db.prepare('UPDATE messages SET bridge_staging=1 WHERE id=?').run(earlier.messageId)
  assert.ok(!(await get()).some(row => row.id === earlier.messageId))
  assert.equal((await call(chatPath + '/messages', oldInput)).json().message, undefined)
})

test('legacy polling tails a partial append and announces new history and usage over WebSocket', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const transcript = join(directory, 'live.jsonl')
  const archived = line({ id: 'archived', role: 'assistant', text: 'Archive', createdAt: 1 })
  await writeFile(transcript, archived)
  const { app, db, call, config } = await environment(t, directory, `
[legacy]
poll_interval_ms = 10
${legacySource(transcript)}
`)
  assert.equal(config.legacyPollIntervalMs, 1000)
  await until(() => db.prepare('SELECT offset FROM import_cursors WHERE source_id=?').get('transcript'))
  const url = await app.listen({ port: 0, host: '127.0.0.1' })
  const cursor = Number(db.prepare('SELECT max(seq) AS seq FROM events').get()?.seq ?? 0)
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/ws?sinceSeq=' + cursor, { headers: { 'x-cockpit-user': 'alice' } })
  t.after(() => ws.terminate())
  const frames: LiveEvent[] = []
  ws.on('message', data => frames.push(JSON.parse(data.toString())))
  await once(ws, 'open')

  const at = Date.now()
  const fresh = line({ id: 'reply-live', role: 'assistant', text: 'Live tail', createdAt: at,
    usage: { input_tokens: 45, cache_read_input_tokens: 5 } })
  await appendFile(transcript, fresh.slice(0, -1))
  await new Promise(resolve => setTimeout(resolve, 1150))
  assert.equal(db.prepare('SELECT offset FROM import_cursors').get()?.offset, Buffer.byteLength(archived))
  assert.equal((await call('/api/chats')).json()[0].unread_count, 0)
  await appendFile(transcript, '\n')
  await until(() => ['history', 'chat'].every(type => frames.some(frame => frame.type === type && frame.chatId === 'imported-chat')))
  const [chat] = (await call('/api/chats')).json<ChatSummary[]>()
  assert.deepEqual([chat.preview, chat.updatedAt, chat.unread_count, chat.usage?.used], ['Live tail', at, 1, 50])
  assert.equal(db.prepare('SELECT offset FROM import_cursors').get()?.offset, Buffer.byteLength(archived + fresh))
})

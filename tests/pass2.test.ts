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

test('bridge dispatch uses literal arguments and imports canonical history with polling disabled', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const transcript = join(directory, 'legacy.jsonl')
  const directLog = join(directory, 'direct.ndjson')
  const bridgeLog = join(directory, 'bridge.ndjson')
  const script = join(directory, 'bridge.mjs')
  await Promise.all([
    writeFile(transcript, line({ id: 'initial', role: 'assistant', text: 'Archive', createdAt: 1 })),
    writeFile(script, `
import { appendFile } from 'node:fs/promises'
const [log, transcript, target, text] = process.argv.slice(2)
await appendFile(log, JSON.stringify([target, text, process.argv.length]) + '\\n')
const at = Date.now()
await appendFile(transcript, [
  { id: 'input:' + at, role: 'user', text, createdAt: at },
  { id: 'reply:' + at, role: 'assistant', text: 'Bridge reply', createdAt: at + 1 }
].map(row => JSON.stringify(row) + '\\n').join(''))
`)
  ])
  const { call, db, config } = await environment(t, directory, `
[profiles.default]
env = { FAKE_STATE = ${JSON.stringify(directLog)} }
[legacy]
poll_interval_ms = 0
${legacySource(transcript, 'bridge_send_command = ' +
    JSON.stringify([process.execPath, script, bridgeLog, transcript, 'id={native_id}']))}
`)
  assert.equal(config.legacyPollIntervalMs, 0)
  const get = async () => (await call(chatPath + '/messages')).json<{ messages: HistoryMessage[] }>().messages
  const summary = await until(async () => (await call('/api/chats')).json<ChatSummary[]>()[0])
  assert.equal(summary.bridgeAvailable, true)
  assert.equal(summary.bridgeEnabled, true)
  const text = 'literal "${text}" $(fixture)\nещё строка'
  const input = { text, clientMessageId: 'bridge-client-id' }
  const queued = (await call(chatPath + '/messages', input)).json<Receipt>()
  assert.deepEqual([queued.status, queued.receiptKind, queued.bridged], ['queued', 'sqlite', true])
  await until(() => db.prepare("SELECT 1 FROM queue_items WHERE ticket=? AND status='delivered'").get(queued.ticket))
  const delivered = (await call(chatPath + '/messages', input)).json<Receipt>()
  assert.deepEqual([delivered.ticket, delivered.status, delivered.nativeId, delivered.outcome],
    [queued.ticket, 'delivered', 'fixture-native', 'pending'])
  await until(async () => (await get()).some(row => row.text === 'Bridge reply'))
  const history = await get()
  assert.deepEqual(history.map(row => row.text), ['Archive', text, 'Bridge reply'])
  assert.deepEqual([history[1].id, history[1].senderKind, history[1].senderLabel], [queued.messageId, 'human', 'alice'])
  assert.equal(db.prepare('SELECT author FROM messages WHERE id=?').get(queued.messageId)?.author, 'alice')
  assert.deepEqual(JSON.parse((await readFile(bridgeLog, 'utf8')).trim()), ['id=fixture-native', text, 6])
  await assert.rejects(readFile(directLog), { code: 'ENOENT' })

  assert.equal((await call(chatPath + '/prefs', { bridgeEnabled: 0 }, 'PATCH')).json().bridgeEnabled, false)
  const direct = (await call(chatPath + '/messages', { text: 'Direct message', clientMessageId: 'direct' })).json<Receipt>()
  await until(async () => (await get()).some(row => row.receipt?.ticket === direct.ticket && row.receipt.outcome === 'completed'))
  assert.match(await readFile(directLog, 'utf8'), /Direct message/)
  assert.equal((await call(chatPath + '/prefs', { bridgeEnabled: 1 }, 'PATCH')).json().bridgeEnabled, true)

  const mail = { text: 'Mail follows bridge', clientMessageId: 'mail' }
  const mailTicket = (await call('/api/sessions/fixture-native/queue', mail)).json<Receipt>()
  assert.equal(mailTicket.bridged, true)
  await until(async () => (await get()).some(row => row.text === mail.text))
  assert.equal((await get()).filter(row => row.text === mail.text).length, 1)
  assert.doesNotMatch(await readFile(directLog, 'utf8'), /Mail follows bridge/)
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

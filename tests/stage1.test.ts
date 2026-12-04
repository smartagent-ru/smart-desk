import assert from 'node:assert/strict'
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import WebSocket from 'ws'
import { createServer } from '../src/server/index.js'
import { loadConfig, type ImportSource } from '../src/core/config.js'
import { importJsonl } from '../src/adapters/legacy-jsonl.js'
import { createChat } from '../src/storage/history.js'
import { openDb } from '../src/storage/db.js'
import type { HistoryMessage, Receipt } from '../src/shared/protocol.js'
import { fixture, png, scratch, until } from './helpers.mjs'

const alice = { 'x-cockpit-user': 'alice' }
const bob = { 'x-cockpit-user': 'bob' }
type Inject = { method?: 'GET' | 'PUT' | 'POST'; url: string; headers?: Record<string, string>; payload?: string | Buffer | object }

async function fixtureConfig(directory: string, env: NodeJS.ProcessEnv = {}) {
  const configPath = join(directory, 'test.toml')
  await writeFile(configPath, '')
  return loadConfig({ COCKPIT_CONFIG: configPath, COCKPIT_DATA_DIR: directory, COCKPIT_AGY_BIN: fixture, ...env })
}

async function setup(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const { directory, clean } = await scratch()
  t.after(clean)
  const config = await fixtureConfig(directory, { COCKPIT_AUTH_MODE: 'proxy', ...env })
  const log = join(directory, 'fake.ndjson')
  config.profiles.default.env.FAKE_STATE = log
  const server = await createServer(config)
  t.after(() => server.app.close())
  const call = (options: Inject) => server.app.inject({ ...options, headers: { ...alice, ...options.headers } })
  async function create(title = 'Fixture chat') {
    const response = await call({ method: 'POST', url: '/api/chats', payload: { title } })
    assert.equal(response.statusCode, 201)
    return response.json().id as string
  }
  async function messages(chat: string) {
    const response = await call({ url: `/api/chats/${chat}/messages` })
    assert.equal(response.statusCode, 200)
    return response.json().messages as HistoryMessage[]
  }
  async function send(chat: string, text: string, clientMessageId: string, extra = {}) {
    return call({ method: 'POST', url: `/api/chats/${chat}/messages`, payload: { text, clientMessageId, ...extra } })
  }
  const inputs = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  return { ...server, create, call, messages, send, log, inputs, directory, config }
}

test('FIFO, persisted receipts and idempotency are scoped to clientMessageId', async t => {
  const { create, send, messages, inputs } = await setup(t)
  const chat = await create()
  const first = await send(chat, 'slow same', 'first')
  const duplicate = await send(chat, 'slow same', 'first')
  const second = await send(chat, 'slow same', 'second')
  assert.equal(first.statusCode, 202)
  assert.equal(first.json().status, 'queued')
  assert.equal(first.json().ticket, duplicate.json().ticket)
  assert.notEqual(first.json().ticket, second.json().ticket)
  assert.equal((await send(chat, 'different', 'first')).statusCode, 409)
  const history = await until(async () => {
    const rows = await messages(chat)
    return rows.filter(row => row.receipt?.outcome === 'completed').length === 2 ? rows : undefined
  })
  assert.equal(history.filter(row => row.role === 'assistant').length, 2)
  assert.equal(history.find(row => row.receipt)?.receipt?.receiptKind, 'native')
  const written = await inputs()
  assert.deepEqual(written.map(row => row.content), ['slow same', 'slow same'])
  assert.equal(written[0].pid, written[1].pid)
})

test('SQLite restart resumes queued items and keeps interrupted dispatch uncertain', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const first = openDb(directory)
  createChat(first, { id: 'restart-chat', owner: 'local', title: 'Recovery', profileId: 'default' })
  for (const [at, id, status] of [[1, 'a', 'dispatching'], [2, 'b', 'queued']] as const) {
    first.prepare("INSERT INTO messages(id,chat_id,role,text,created_at) VALUES (?,'restart-chat','user',?,?)").run(id, id, at)
    first.prepare(`INSERT INTO queue_items(ticket,chat_id,author,client_id,message_id,input_hash,status,started_at)
      VALUES (?,'restart-chat','local',?,?,?, ?,?)`).run(id, id, id, 'fixture', status, id === 'a' ? at : null)
  }
  first.close()
  const config = await fixtureConfig(directory)
  const { app, db } = await createServer(config)
  t.after(() => app.close())
  await until(() => db.prepare("SELECT 1 FROM queue_items WHERE ticket='b' AND outcome='completed'").get())
  assert.equal(db.prepare("SELECT status FROM queue_items WHERE ticket='a'").get()?.status, 'uncertain')
  const retry = await app.inject({ method: 'POST', url: '/api/chats/restart-chat/retry/a', payload: {} })
  assert.equal(retry.statusCode, 409)
  const replay = await app.inject({ method: 'POST', url: '/api/chats/restart-chat/retry/a', payload: { confirm: true } })
  assert.equal(replay.json().ticket, 'a')
  await until(() => db.prepare("SELECT 1 FROM queue_items WHERE ticket='a' AND outcome='completed'").get())
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE role='user'").get()?.n, 2)
})

test('attachment access, image-only input and traversal 404', async t => {
  const { create, call, send, messages, config } = await setup(t)
  const chat = await create()
  const upload = await call({ method: 'POST', url: '/api/attachments', headers: { 'content-type': 'image/png' }, payload: png })
  assert.equal(upload.statusCode, 201)
  const id = upload.json().id
  const url = `/api/attachments/${id}`
  assert.deepEqual((await call({ url })).rawPayload, png)
  assert.equal((await call({ url, headers: bob })).statusCode, 404)
  assert.equal((await call({ url: '/api/attachments/%2e%2e%2fconfig.toml' })).statusCode, 404)
  assert.equal((await call({ url: '/api/attachments/..%5cconfig.toml' })).statusCode, 404)
  assert.equal((await send(chat, '', 'image', { attachments: [id] })).statusCode, 202)
  await until(async () => (await messages(chat)).some(row => row.text.startsWith('Изображение прочитано')))
  config.acl.bob = [chat]
  assert.deepEqual((await call({ url, headers: bob })).rawPayload, png)
  const unauthorizedReuse = await call({ method: 'POST', url: `/api/chats/${chat}/messages`,
    headers: bob, payload: { clientMessageId: 'borrowed-image', text: '', attachments: [id] } })
  assert.equal(unauthorizedReuse.statusCode, 404)
})

test('two users: chat ACL, isolated draft revisions and conditional clear', async t => {
  const { app, create, call, config, send } = await setup(t)
  const health = await app.inject({ url: '/api/health', remoteAddress: '127.0.0.1' })
  assert.equal(health.statusCode, 200)
  assert.deepEqual(health.json(), { status: 'ok', stage: 2 })
  assert.equal((await app.inject({ url: '/api/health', remoteAddress: '192.0.2.1' })).statusCode, 403)
  assert.equal((await call({ url: '/api/health' })).json().user, 'alice')
  assert.equal((await app.inject({ url: '/api/chats' })).statusCode, 401)
  const chat = await create()
  const path = `/api/chats/${chat}/draft`
  assert.equal((await call({ url: path, headers: bob })).statusCode, 404)
  assert.deepEqual((await call({ url: '/api/chats', headers: bob })).json(), [])
  config.acl.bob = [chat]
  assert.equal((await call({ method: 'PUT', url: path, payload: { text: 'Alice', revision: 0 } })).json().revision, 1)
  assert.equal((await call({ url: path, headers: bob })).json().text, '')
  await call({ method: 'PUT', url: path, headers: bob, payload: { text: 'Bob', revision: 0 } })
  const conflict = await call({ method: 'PUT', url: path, payload: { text: 'stale', revision: 0 } })
  assert.equal(conflict.statusCode, 409)
  assert.equal(conflict.json().draft.text, 'Alice')
  await send(chat, 'older version', 'a', { draftRevision: 0 })
  assert.equal((await call({ url: path })).json().text, 'Alice')
  await send(chat, 'Alice', 'b', { draftRevision: 1 })
  assert.deepEqual((await call({ url: path })).json(), { text: '', revision: 2, quote: null, attachments: [] })
  assert.equal((await call({ url: path, headers: bob })).json().text, 'Bob')
  assert.equal((await call({ url: '/api/chats', headers: { 'x-cockpit-user': '' } })).statusCode, 401)
  const untrusted = await call({ method: 'POST', url: '/api/chats',
    headers: { origin: 'https://other.example.org' }, payload: { title: 'Cross origin' } })
  assert.equal(untrusted.statusCode, 403)
})

test('legacy JSONL imports only full lines and deduplicates replay and rotation', async t => {
  const { directory, db } = await setup(t)
  const file = join(directory, 'history.jsonl')
  const source: ImportSource = { id: 'source', owner: 'alice', title: 'Read only', chatId: 'import-chat', file,
    nativeId: 'fixture-old-conversation', aliases: ['old-short'], profileId: 'default', format: 'normalized' }
  const first = '{"id":"1","role":"user","text":"old"}\n'
  const second = '{"id":"2","role":"assistant","text":"answer"}'
  await writeFile(file, first + second)
  assert.equal((await importJsonl(db, source)).inserted, 1)
  assert.equal((await importJsonl(db, source)).offset, Buffer.byteLength(first))
  await appendFile(file, '\n')
  assert.equal((await importJsonl(db, source)).inserted, 1)
  await rename(file, file + '.old')
  await writeFile(file, first + second + '\n')
  assert.equal((await importJsonl(db, source)).inserted, 0)
  await writeFile(file, '{"id":"3","role":"user","text":"new"}\n')
  assert.equal((await importJsonl(db, source)).inserted, 1)
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get()?.n, 3)
  assert.equal(await readFile(file, 'utf8'), '{"id":"3","role":"user","text":"new"}\n')
})

test('agy recovers explicit pre-dispatch cancellation twice and resumes its conversation', async t => {
  const { create, send, messages, inputs } = await setup(t)
  const chat = await create()
  const { ticket } = (await send(chat, 'recover then succeed', 'recovery')).json() as Receipt
  await until(async () => (await messages(chat)).some(message => message.receipt?.ticket === ticket &&
    message.receipt?.outcome === 'completed'))
  assert.deepEqual((await inputs()).map(item => item.resumed), [false, true, true])
})

test('agy never replays ambiguous or accepted failed work and resumes the next queued turn', async t => {
  const { create, send, messages, inputs } = await setup(t)
  const chat = await create()
  await send(chat, 'ambiguous failure', 'unknown')
  await send(chat, 'silent-crash', 'accepted')
  await send(chat, 'next', 'next')
  await until(async () => (await messages(chat)).some(row => row.receipt?.clientMessageId === 'next' &&
    row.receipt.outcome === 'completed'))
  const history = await messages(chat)
  assert.equal(history.find(row => row.receipt?.clientMessageId === 'unknown')?.receipt?.status, 'uncertain')
  assert.equal(history.find(row => row.receipt?.clientMessageId === 'accepted')?.receipt?.status, 'delivered')
  assert.equal(history.find(row => row.receipt?.clientMessageId === 'accepted')?.receipt?.outcome, 'failed')
  assert.deepEqual((await inputs()).map(item => [item.content, item.resumed]), [
    ['ambiguous failure', false], ['silent-crash', true], ['next', true]
  ])
})

test('stop matches the current ticket, respected without autoreplay', async t => {
  const { create, call, send, messages, inputs } = await setup(t)
  const chat = await create()
  const { ticket } = (await send(chat, 'stop-me', 'stop')).json()
  await until(async () => (await messages(chat)).some(row => row.receipt?.status === 'delivered'))
  const url = `/api/chats/${chat}/stop`
  assert.equal((await call({ method: 'POST', url, payload: { ticket: 'stale' } })).statusCode, 409)
  assert.equal((await call({ method: 'POST', url, payload: { ticket } })).json().stopped, true)
  await until(async () => (await messages(chat)).some(row => row.receipt?.outcome === 'interrupted'))
  assert.equal((await inputs()).length, 1)
})

test('chat-send resolves historical alias and returns an idempotent machine receipt', async t => {
  const { db, create, call, messages } = await setup(t)
  const chat = await create()
  db.prepare('INSERT INTO chat_aliases VALUES (?,?)').run('legacy', chat)
  const request = { method: 'POST' as const, url: '/api/sessions/legacy/queue',
    payload: { message: 'Letter', sender: 'example', replyAddress: 'example-return', client_message_id: 'letter-1' } }
  const response = await call(request)
  assert.equal(response.statusCode, 202)
  const receipt = response.json() as Receipt
  assert.deepEqual({ ...receipt, ticket: 'ticket', messageId: 'message' }, {
    outcome: 'pending', status: 'queued', nativeId: null, sessionId: chat, clientMessageId: 'letter-1',
    receiptKind: 'sqlite', ticket: 'ticket', messageId: 'message', retryRequiresConfirmation: false
  })
  assert.equal((await call(request)).json().ticket, receipt.ticket)
  assert.equal((await call({ ...request, headers: bob })).statusCode, 404)
  await until(async () => (await messages(chat)).some(row => row.role === 'assistant' && row.text.includes('Letter')))
})

test('WebSocket catches up with monotonic seq and filters shared chat drafts', async t => {
  const { app, config, create, call, send, db } = await setup(t)
  const chat = await create()
  const other = await create('Private chat')
  config.acl.bob = [chat]
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  await call({ method: 'PUT', url: `/api/chats/${chat}/draft`, payload: { text: 'Alice only', revision: 0 } })
  await send(other, 'private', 'private')
  await send(chat, 'slow shared', 'shared')
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws?sinceSeq=0', { headers: bob })
  t.after(() => ws.terminate())
  const frames: { type: string; seq: number; chatId?: string; payload?: any }[] = []
  ws.on('message', data => frames.push(JSON.parse(data.toString())))
  ws.on('error', () => {})
  await until(() => frames.some(frame => frame.type === 'receipt' && frame.payload?.outcome === 'completed'))
  const events = frames.filter(frame => frame.chatId)
  assert.ok(events.every(frame => frame.chatId === chat))
  assert.ok(events.every(frame => frame.type !== 'draft'))
  assert.ok(events.every((frame, index) => !index || frame.seq > events[index - 1].seq))
  assert.ok(events.some(frame => frame.type === 'delta'))
  assert.ok(events.some(frame => frame.type === 'progress' && frame.payload?.activeToolCount > 0))
  assert.ok(Number(db.prepare('SELECT max(seq) AS seq FROM events').get()?.seq) >= events.at(-1)!.seq)
})

test('history anchors and cursor pagination, delegates and goal lifecycle', async t => {
  const { create, call, db, send } = await setup(t)
  const chat = await create()
  for (let index = 0; index < 65; index++) {
    db.prepare("INSERT INTO messages(id,chat_id,role,text,created_at) VALUES (?,?,'user',?,?)")
      .run(`history-${index}`, chat, String(index), index)
  }
  const path = `/api/chats/${chat}/messages`
  const last = (await call({ url: path + '?limit=10' })).json()
  assert.equal(last.messages[0].id, 'history-55')
  assert.equal((await call({ url: path + `?cursor=${last.cursor}&limit=10` })).json().messages[0].id, 'history-45')
  const jump = (await call({ url: path + '?anchor=history-10&limit=10' })).json()
  assert.ok(jump.messages.some((row: HistoryMessage) => row.id === 'history-10'))
  assert.equal((await call({ url: path + '?anchor=missing' })).statusCode, 404)
  const target = `/api/chats/${chat}/goal`
  assert.equal((await call({ method: 'POST', url: target, payload: { text: 'Synthetic goal' } })).json().status, 'active')
  const accepted = await send(chat, 'delegate', 'delegate', { quoteId: 'history-10' })
  assert.equal(accepted.statusCode, 202)
  const delegates = `/api/chats/${chat}/delegates`
  await until(async () => (await call({ url: delegates })).json()[0]?.status === 'done')
  assert.equal((await call({ url: delegates })).json()[0].messageId, accepted.json().messageId)
  assert.equal((await call({ method: 'POST', url: target, payload: { status: 'paused' } })).json().status, 'paused')
  await call({ method: 'POST', url: target + '/clear' })
  assert.equal((await call({ url: target })).json(), null)
})

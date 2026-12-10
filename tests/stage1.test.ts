import assert from 'node:assert/strict'
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import WebSocket from 'ws'
import { createServer } from '../src/server/index.js'
import { loadConfig, type ImportSource } from '../src/core/config.js'
import { importJsonl } from '../src/adapters/legacy-jsonl.js'
import { createChat } from '../src/storage/history.js'
import { bridgeStage, openDb } from '../src/storage/db.js'
import { answerPrefix, type HistoryMessage, type Receipt } from '../src/shared/protocol.js'
import { fixture, png, scratch, until } from './helpers.mjs'

const alice = { 'x-cockpit-user': 'alice' }
type Inject = { method?: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE'; url: string; headers?: Record<string, string>; payload?: string | Buffer | object }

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
  const createdBob = await call({ method: 'POST', url: '/api/users',
    payload: { username: 'bob', displayName: 'Bob', password: 'synthetic-bob', role: 'member', allowedChats: [] } })
  assert.equal(createdBob.statusCode, 201)
  const bobId = createdBob.json().id as string
  const loggedIn = await call({ method: 'POST', url: '/api/auth/login', payload: { username: 'bob', password: 'synthetic-bob' } })
  const bob = { cookie: String(loggedIn.headers['set-cookie']).split(';')[0] }
  async function allowBob(chat: string) {
    await call({ method: 'PATCH', url: '/api/users/' + bobId, payload: { allowedChats: [chat] } })
  }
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
  return { ...server, create, call, messages, send, log, inputs, directory, config, bob, bobId, allowBob }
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
  const config = await fixtureConfig(directory, { COCKPIT_AUTH_MODE: 'proxy' })
  const { app, db } = await createServer(config)
  t.after(() => app.close())
  await until(() => db.prepare("SELECT 1 FROM queue_items WHERE ticket='b' AND outcome='completed'").get())
  assert.equal(db.prepare("SELECT status FROM queue_items WHERE ticket='a'").get()?.status, 'uncertain')
  const retry = await app.inject({ method: 'POST', headers: { 'x-cockpit-user': 'local' }, url: '/api/chats/restart-chat/retry/a', payload: {} })
  assert.equal(retry.statusCode, 409)
  const replay = await app.inject({ method: 'POST', headers: { 'x-cockpit-user': 'local' }, url: '/api/chats/restart-chat/retry/a', payload: { confirm: true } })
  assert.equal(replay.json().ticket, 'a')
  await until(() => db.prepare("SELECT 1 FROM queue_items WHERE ticket='a' AND outcome='completed'").get())
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE role='user'").get()?.n, 2)
})

test('attachment access, image-only input and traversal 404', async t => {
  const { create, call, send, messages, bob, allowBob } = await setup(t)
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
  await allowBob(chat)
  assert.deepEqual((await call({ url, headers: bob })).rawPayload, png)
  const unauthorizedReuse = await call({ method: 'POST', url: `/api/chats/${chat}/messages`,
    headers: bob, payload: { clientMessageId: 'borrowed-image', text: '', attachments: [id] } })
  assert.equal(unauthorizedReuse.statusCode, 404)
})

test('two users: chat ACL, isolated draft revisions and conditional clear', async t => {
  const { app, create, call, send, bob, allowBob } = await setup(t)
  const health = await app.inject({ url: '/api/health', remoteAddress: '127.0.0.1' })
  assert.equal(health.statusCode, 200)
  assert.deepEqual(health.json(), { status: 'ok', stage: 3 })
  assert.equal((await app.inject({ url: '/api/health', remoteAddress: '192.0.2.1' })).statusCode, 200)
  assert.equal((await call({ url: '/api/health' })).json().user, 'alice')
  assert.equal((await app.inject({ url: '/api/chats' })).statusCode, 401)
  const chat = await create()
  const path = `/api/chats/${chat}/draft`
  assert.equal((await call({ url: path, headers: bob })).statusCode, 404)
  assert.deepEqual((await call({ url: '/api/chats', headers: bob })).json(), [])
  await allowBob(chat)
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
  const liveStatus = async () => (await call({ url: '/api/chats' })).json().find(entry => entry.id === chat).liveStatus
  assert.equal((await liveStatus()).state, 'stopped')
  const { ticket } = (await send(chat, 'stop-me', 'stop')).json()
  await until(async () => (await messages(chat)).some(row => row.receipt?.status === 'delivered'))
  assert.equal((await liveStatus()).state, 'running')
  const url = `/api/chats/${chat}/stop`
  assert.equal((await call({ method: 'POST', url, payload: { ticket: 'stale' } })).statusCode, 409)
  assert.equal((await call({ method: 'POST', url, payload: { ticket } })).json().stopped, true)
  await until(async () => (await messages(chat)).some(row => row.receipt?.outcome === 'interrupted'))
  await until(async () => (await liveStatus()).state !== 'running')
  assert.equal((await inputs()).length, 1)
})

test('chat-send resolves historical alias and returns an idempotent machine receipt', async t => {
  const { db, create, call, messages, bob } = await setup(t)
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
  const { app, create, call, send, db, bob, allowBob } = await setup(t)
  const chat = await create()
  const other = await create('Private chat')
  await allowBob(chat)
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
      .run(`history-${index}`, chat, String(index), Math.floor(index / 2))
  }
  db.prepare("INSERT INTO messages(id,chat_id,role,text,created_at,bridge_staging) VALUES (?,?,'user',?,?,?)")
    .run('hidden-history', chat, 'Hidden bridge history', 100, bridgeStage.hidden)
  const path = `/api/chats/${chat}/messages`
  const last = (await call({ url: path + '?limit=10' })).json()
  assert.equal(last.messages[0].id, 'history-55')
  assert.equal(last.total, 65)
  assert.equal(last.afterCount, 0)
  assert.equal(last.nextCursor, null)
  const previous = (await call({ url: path + `?cursor=${last.cursor}&limit=10` })).json()
  assert.equal(previous.messages[0].id, 'history-45')
  assert.equal(previous.total, 65)
  assert.equal(previous.afterCount, 10)
  const next = (await call({ url: path + `?after=${previous.nextCursor}&limit=4` })).json()
  assert.equal(next.messages[0].id, 'history-55')
  assert.equal(next.total, 65)
  assert.equal(next.afterCount, 6)
  const jump = (await call({ url: path + '?anchor=history-10&limit=10' })).json()
  assert.ok(jump.messages.some((row: HistoryMessage) => row.id === 'history-10'))
  assert.equal(jump.total, 65)
  assert.equal(jump.afterCount, 50)
  const empty = (await call({ url: path + '?after=history-64' })).json()
  assert.deepEqual(empty, { messages: [], cursor: null, nextCursor: null, total: 65, afterCount: 0, seenSeq: 0 })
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

test('Wave 1: personal folders, pinning, rename, archive, and delete', async t => {
  const { call, create, db, bob, allowBob } = await setup(t)
  const older = await create('Original')
  const newer = await create('Recent')
  db.prepare('UPDATE chats SET updated_at=1 WHERE id=?').run(older)
  const route = `/api/chats/${older}`
  const created = await call({ method: 'POST', url: '/api/folders', payload: { name: ' Project ' } })
  assert.equal(created.statusCode, 201)
  const folder = created.json()
  assert.equal(folder.name, 'Project')
  assert.deepEqual((await call({ url: '/api/folders' })).json(), [folder])
  assert.deepEqual((await call({ url: '/api/folders', headers: bob })).json(), [])
  assert.equal((await call({ method: 'DELETE', url: '/api/folders/' + folder.id, headers: bob })).statusCode, 404)
  await allowBob(older)
  assert.equal((await call({ method: 'PATCH', url: route, headers: bob, payload: { title: 'Denied' } })).statusCode, 403)
  const change = await call({ method: 'PATCH', url: route, payload: { title: 'Renamed', folder: folder.id, pinned: true } })
  assert.equal(change.statusCode, 200)
  assert.equal(change.json().title, 'Renamed')
  assert.equal(change.json().folder, folder.id)
  assert.ok(change.json().pinned_at > 0)
  assert.deepEqual((await call({ url: '/api/chats' })).json().map(chat => chat.id), [newer, older])
  assert.equal((await call({ method: 'DELETE', url: '/api/folders', payload: { id: folder.id } })).statusCode, 200)
  const archived = await call({ method: 'PATCH', url: route, payload: { archived: true, pinned: false } })
  assert.equal(archived.json().archived, true)
  assert.equal(archived.json().folder, null)
  assert.equal(archived.json().pinned_at, null)
  assert.deepEqual((await call({ url: '/api/chats' })).json().map(chat => chat.id), [newer, older])
  assert.equal((await call({ method: 'PATCH', url: route, payload: { archived: false } })).json().archived, false)
  assert.equal((await call({ method: 'DELETE', url: route })).statusCode, 200)
  assert.equal((await call({ url: route + '/messages' })).statusCode, 404)
  assert.equal((await call({ method: 'POST', url: `/api/sessions/${older}/queue`, payload: { text: 'Deleted' } })).statusCode, 404)
  assert.deepEqual((await call({ url: '/api/chats' })).json().map(chat => chat.id), [newer])
})

test('Chat reorder moves between folders atomically and persists positions', async t => {
  const { call, create, directory, db, bob, bobId } = await setup(t)
  const first = await create()
  const second = await create()
  const moved = await create()
  const unfiled = await create()
  const foreign = createChat(db, { title: 'Shared fixture', owner: bobId, profileId: 'default' }).id
  const folder = async (name: string, headers: Record<string, string> = alice) =>
    (await call({ method: 'POST', url: '/api/folders', headers, payload: { name } })).json().id
  const destination = await folder('Z destination')
  const origin = await folder('A origin')
  const privateFolder = await folder('Private', bob)
  const reorder = (folderId: string | null, orderedIds: string[]) =>
    call({ method: 'POST', url: '/api/chats/reorder', payload: { folderId, orderedIds } })
  assert.equal((await reorder(destination, [first, second])).statusCode, 200)
  assert.equal((await reorder(origin, [moved])).statusCode, 200)
  assert.equal((await reorder(destination, [moved, first, foreign])).statusCode, 403)
  assert.equal((await reorder(destination, [first, first])).statusCode, 400)
  assert.equal((await reorder(privateFolder, [moved])).statusCode, 404)
  assert.equal((await reorder(destination, [moved, 'missing-fixture'])).statusCode, 404)

  const list = async (folderId: string | null) => (await call({ url: '/api/chats' })).json()
    .filter(chat => chat.owner && chat.folder === folderId).map(chat => [chat.id, chat.sortOrder])
  assert.deepEqual(await list(origin), [[moved, 0]])
  assert.deepEqual(await list(destination), [[first, 0], [second, 1]])
  assert.equal((await reorder(destination, [second, moved, first])).statusCode, 200)
  db.prepare('UPDATE chats SET updated_at=? WHERE id=?').run(Date.now() + 100_000, first)
  assert.deepEqual(await list(destination), [[second, 0], [moved, 1], [first, 2]])
  assert.equal((await reorder(null, [first])).statusCode, 200)
  assert.deepEqual(await list(null), [[first, 0], [unfiled, 1]])
  assert.deepEqual(await list(origin), [])
  assert.deepEqual(await list(destination), [[second, 0], [moved, 1]])
  const folders = (await call({ url: '/api/folders' })).json()
  assert.deepEqual(folders.map(folder => [folder.id, folder.sortOrder]), [[destination, 0], [origin, 1]])
  const reopened = openDb(directory)
  try {
    assert.deepEqual(reopened.prepare('SELECT id FROM chats WHERE folder=? ORDER BY sort_order').all(destination)
      .map(row => row.id), [second, moved])
  } finally { reopened.close() }
})

test('Wave 1: exact unread sequence and prefix navigation across history pages', async t => {
  const { call, create, db, bob, allowBob } = await setup(t)
  const chat = await create()
  await allowBob(chat)
  const route = `/api/chats/${chat}`
  const insert = db.prepare('INSERT INTO messages(id,chat_id,role,text,created_at) VALUES (?,?,?,?,?)')
  insert.run('first', chat, 'assistant', answerPrefix + ' first', 10)
  insert.run('inside', chat, 'assistant', 'Quoted ' + answerPrefix, 10)
  for (let i = 0; i < 80; i++) insert.run('history-' + i, chat, 'user', 'History', 10)
  const read = await call({ method: 'PUT', url: route + '/preferences', payload: { seen: true } })
  assert.equal(read.json().unread_count, 0)
  insert.run('second', chat, 'assistant', answerPrefix + ' second', 10)
  insert.run('other', chat, 'assistant', 'Other reply', 9)
  const [ours] = (await call({ url: '/api/chats' })).json()
  const [theirs] = (await call({ url: '/api/chats', headers: bob })).json()
  assert.equal(ours.unread_count, 2)
  assert.equal(theirs.unread_count, 4)
  assert.equal(ours.question_count, 1)
  for (const [query, expected] of [['up', 'second'], ['up&from=second', 'first'], ['down', 'first'],
    ['down&from=first', 'second'], ['down&from=second', null]]) {
    assert.equal((await call({ url: route + '/questions?direction=' + query })).json().messageId, expected)
  }
  const { messages: around } = (await call({ url: route + '/messages?anchor=first&limit=5' })).json()
  assert.ok(around.some(message => message.id === 'first'))
})

test('Question count resets only after a human message in the same chat', async t => {
  const { call, create, db } = await setup(t)
  const chat = await create()
  const other = await create()
  const insert = db.prepare('INSERT INTO messages(id,chat_id,role,text,created_at,sender_kind) VALUES (?,?,?,?,?,?)')
  const questionCount = async () => (await call({ url: '/api/chats' })).json()
    .find(entry => entry.id === chat).question_count

  insert.run('question', chat, 'assistant', answerPrefix + ' first', 10, 'agent')
  assert.equal(await questionCount(), 1)
  insert.run('script', chat, 'user', 'Script notification', 20, 'script')
  assert.equal(await questionCount(), 1)
  insert.run('chat', chat, 'user', 'Message from another chat', 20, 'chat')
  insert.run('other-reply', other, 'user', 'Unrelated reply', 20, 'human')
  assert.equal(await questionCount(), 1)
  insert.run('reply', chat, 'user', 'Human reply', 5, 'human')
  assert.equal(await questionCount(), 0)
  insert.run('next-question', chat, 'assistant', answerPrefix + ' second', 5, 'agent')
  assert.equal(await questionCount(), 1)
  insert.run('old-record', chat, 'user', 'Reply from an older release', 5, null)
  assert.equal(await questionCount(), 0)
})

test('Wave 1: durable paused queue lets urgent work overtake, edit and cancel', async t => {
  const { call, create, db, inputs, messages, send, bob, allowBob } = await setup(t)
  const chat = await create()
  const route = `/api/chats/${chat}`
  await allowBob(chat)
  const pause = async (paused: boolean) => {
    const response = await call({ method: 'POST', url: route + '/queue/pause', payload: { paused } })
    assert.equal(response.statusCode, 200)
    assert.equal(response.json().paused, paused)
  }
  await pause(true)
  const mail = await call({ method: 'POST', url: `/api/sessions/${chat}/queue`,
    payload: { text: 'normal', clientMessageId: 'mail' } })
  const cancelled = (await send(chat, 'cancel', 'no')).json()
  const urgent = (await send(chat, 'urgent', 'yes', { urgent: true })).json()
  const next = (await send(chat, 'urgent next', 'next', { urgent: true })).json()
  const queueUrl = route + '/queue'
  const editUrl = queueUrl + '/' + urgent.ticket
  const queue = (await call({ url: queueUrl })).json()
  assert.equal(queue.paused, true)
  assert.deepEqual(queue.items.map(item => item.ticket), [urgent.ticket, next.ticket, mail.json().ticket, cancelled.ticket])
  assert.equal((await call({ method: 'PATCH', url: editUrl, headers: bob, payload: { text: 'Denied' } })).statusCode, 404)
  assert.equal((await call({ method: 'PATCH', url: editUrl, payload: { text: 'urgent edited' } })).statusCode, 200)
  assert.equal((await call({ method: 'DELETE', url: queueUrl + '/' + cancelled.ticket })).json().status, 'cancelled')
  assert.equal((await send(chat, 'urgent', 'yes', { urgent: true })).json().ticket, urgent.ticket)
  assert.equal((await send(chat, 'urgent', 'yes')).statusCode, 409)
  assert.equal(db.prepare('SELECT count(*) AS n FROM queue_items WHERE attempt>0').get()?.n, 0)
  await pause(false)
  const rows = await until(async () => {
    const rows = await messages(chat)
    return rows.filter(row => row.receipt?.outcome === 'completed').length === 3 && rows
  })
  assert.equal(rows.find(row => row.id === urgent.messageId)?.text, 'urgent edited')
  assert.deepEqual((await inputs()).map(row => row.content), ['urgent edited', 'urgent next', 'normal'])
  assert.deepEqual((await call({ url: queueUrl })).json(), { paused: false, items: [] })
})

test('Wave 1: document attachment uses a private stored path and a downloadable name', async t => {
  const { call, create, directory, messages, send, bob } = await setup(t)
  const chat = await create()
  const bytes = Buffer.from('synthetic document')
  const upload = (name: string, payload = bytes) => call({
    method: 'POST', url: '/api/attachments?' + new URLSearchParams({ name }),
    headers: { 'content-type': 'application/octet-stream' }, payload
  })
  // Unnamed non-image bytes are still rejected with 415
  assert.equal((await call({
    method: 'POST', url: '/api/attachments',
    headers: { 'content-type': 'application/octet-stream' }, payload: bytes
  })).statusCode, 415)
  // Arbitrary named files (.sig, .zip, extensionless, unknown extension) are accepted
  const sig = await upload('contract.sig', Buffer.from('signature-bytes'))
  assert.equal(sig.statusCode, 201)
  assert.equal(sig.json().name, 'contract.sig')
  assert.equal(sig.json().mime, 'application/pgp-signature')
  assert.match(sig.json().id, /^[a-f0-9]{64}\.sig$/)
  assert.deepEqual((await call({ url: '/api/attachments/' + sig.json().id })).rawPayload, Buffer.from('signature-bytes'))
  const zip = await upload('archive.zip', Buffer.from('PK\x03\x04zip'))
  assert.equal(zip.statusCode, 201)
  assert.equal(zip.json().mime, 'application/zip')
  assert.match(zip.json().id, /^[a-f0-9]{64}\.zip$/)
  const noExt = await upload('Makefile', Buffer.from('all:\n\techo ok\n'))
  assert.equal(noExt.statusCode, 201)
  assert.equal(noExt.json().name, 'Makefile')
  assert.equal(noExt.json().mime, 'application/octet-stream')
  assert.match(noExt.json().id, /^[a-f0-9]{64}\.bin$/)
  const unknownExt = await upload('data.customext', Buffer.from('custom'))
  assert.equal(unknownExt.statusCode, 201)
  assert.equal(unknownExt.json().mime, 'application/octet-stream')
  assert.match(unknownExt.json().id, /^[a-f0-9]{64}\.customext$/)
  assert.equal((await upload('large.txt', Buffer.alloc(100 * 1024 * 1024 + 1))).statusCode, 413)
  const boundary = await upload('limit.txt', Buffer.alloc(25 * 1024 * 1024, 65))
  assert.equal(boundary.statusCode, 201)
  assert.equal(boundary.json().size, 25 * 1024 * 1024)
  const result = await upload('subfolder/Fixture.txt')
  assert.equal(result.statusCode, 201)
  const info = result.json()
  assert.equal(info.name, 'Fixture.txt')
  assert.deepEqual(await readFile(join(directory, 'attachments', info.id)), bytes)
  assert.equal((await call({ url: '/api/attachments/' + info.id, headers: bob })).statusCode, 404)
  const downloaded = await call({ url: '/api/attachments/' + info.id })
  assert.equal(downloaded.headers['content-disposition'], "attachment; filename*=UTF-8''Fixture.txt")
  assert.deepEqual(downloaded.rawPayload, bytes)
  const queued = await send(chat, '', 'doc', { attachments: [info.id] })
  assert.equal(queued.statusCode, 202)
  const rows = await until(async () => {
    const rows = await messages(chat)
    return rows.some(row => row.text === 'Документ прочитан: synthetic document') && rows
  })
  assert.deepEqual(rows.find(row => row.id === queued.json().messageId)?.attachmentInfo, [info])
  // Up to 20 attachments allowed; 21 rejected with 400
  const ids: string[] = []
  for (let i = 0; i < 21; i++) {
    const res = await upload(`file-${i}.sig`, Buffer.from(`payload-${i}`))
    assert.equal(res.statusCode, 201)
    ids.push(res.json().id)
  }
  assert.equal((await send(chat, 'too many', 'many-21', { attachments: ids })).statusCode, 400)
  const twenty = await send(chat, 'twenty ok', 'many-20', { attachments: ids.slice(0, 20) })
  assert.equal(twenty.statusCode, 202)
  await until(async () => (await messages(chat)).find(row => row.id === twenty.json().messageId)?.receipt?.outcome === 'completed')
})

test('Wave 1: concise thinking and tool summaries survive reopening SQLite', async t => {
  const { create, directory, messages, send } = await setup(t)
  const chat = await create()
  await send(chat, 'wave-question sample', 'steps')
  const assistant = await until(async () => (await messages(chat)).find(row => row.role === 'assistant'))
  assert.ok(assistant.text.startsWith(answerPrefix))
  const steps = [{ kind: 'thinking', label: 'Думает…' }, { kind: 'tool_use', label: 'Выполняет: fixture_tool' }]
  assert.deepEqual(assistant.toolSteps, steps)
  const reopened = openDb(directory)
  try {
    assert.equal(reopened.prepare('SELECT tool_steps FROM messages WHERE id=?').get(assistant.id)?.tool_steps,
      JSON.stringify(steps))
  } finally { reopened.close() }
})

test('Wave 2: scheduled messages survive restart and enter the regular queue once', async t => {
  const { app, config, db, create, call, messages, scheduler, bob, allowBob } = await setup(t)
  const chat = await create()
  await allowBob(chat)
  const url = `/api/chats/${chat}/scheduled`
  const queueUrl = `/api/chats/${chat}/queue`
  assert.equal((await call({ method: 'POST', url: queueUrl + '/pause', payload: { paused: true } })).statusCode, 200)
  const draftUrl = `/api/chats/${chat}/draft`
  const draft = (await call({ method: 'PUT', url: draftUrl, payload: { revision: 0, text: 'Future message' } })).json()
  const runAt = Date.now() + 60_000
  const created = await call({ method: 'POST', url, payload: { text: 'Future message', runAt, draftRevision: draft.revision } })
  assert.equal(created.statusCode, 201)
  const pending = created.json()
  assert.equal(pending.status, 'pending')
  assert.equal(pending.ticket, null)
  assert.equal((await call({ url: draftUrl })).json().text, '')
  assert.deepEqual((await call({ url, headers: bob })).json(), [])
  assert.equal((await call({ method: 'DELETE', url: url + '/' + pending.id, headers: bob })).statusCode, 404)
  assert.equal((await call({ method: 'POST', url, payload: { text: 'Past', runAt: 1 } })).statusCode, 400)
  const cancelled = (await call({ method: 'POST', url, payload: { text: 'Cancelled', runAt } })).json()
  assert.equal((await call({ method: 'DELETE', url: url + '/' + cancelled.id })).json().status, 'cancelled')
  scheduler.tick()
  assert.deepEqual(await messages(chat), [])

  db.prepare('UPDATE scheduled_messages SET run_at=? WHERE chat_id=?').run(Date.now() - 1, chat)
  await app.close()
  const reopened = await createServer(config)
  try {
    reopened.scheduler.tick()
    const request = (path: string) => reopened.app.inject({ url: path, headers: alice })
    const items = (await request(url)).json()
    assert.equal(items.find(item => item.id === cancelled.id).status, 'cancelled')
    const sent = items.find(item => item.id === pending.id)
    assert.equal(sent.status, 'sent')
    const waiting = (await request(queueUrl)).json()
    assert.deepEqual(waiting.items.map(item => [item.ticket, item.text]), [[sent.ticket, 'Future message']])
    const history = (await request(`/api/chats/${chat}/messages`)).json().messages
    assert.equal(history.length, 1)
    assert.equal(history[0].receipt.status, 'queued')
    assert.equal(history[0].receipt.nativeId, null)
    assert.equal(history[0].receipt.outcome, 'pending')
    assert.equal((await reopened.app.inject({ method: 'DELETE', url: url + '/' + pending.id, headers: alice })).statusCode, 409)
  } finally { await reopened.app.close() }
})

test('Wave 2: mass model change skips route locks and preserves manual model selection', async t => {
  const { create, call, config } = await setup(t)
  config.profiles.default.model = 'fixture-original'
  config.profiles.default.models = [{ id: 'fixture-original' }, { id: 'fixture-target' }]
  const ordinary = await create('Ordinary')
  const locked = await create('Locked')
  const pinned = await create('Pinned')
  const archived = await create('Archived')
  for (const [id, payload] of [[locked, { routerLocked: true }], [pinned, { pinned: true }],
    [archived, { archived: true }]] as const) {
    assert.equal((await call({ method: 'PATCH', url: '/api/chats/' + id, payload })).statusCode, 200)
  }
  const route = { profileId: 'default', model: 'fixture-target' }
  const empty = await call({ method: 'POST', url: '/api/models/bulk', payload: { ...route, chatIds: [] } })
  assert.deepEqual(empty.json(), { switched: 0, skippedLocked: 0, ids: [] })
  assert.equal((await call({ url: '/api/chats' })).json().find(chat => chat.id === ordinary).model, 'fixture-original')
  const bulk = await call({ method: 'POST', url: '/api/models/bulk', payload: route })
  assert.equal(bulk.statusCode, 200, bulk.body)
  assert.deepEqual(bulk.json(), { switched: 1, skippedLocked: 1, ids: [ordinary] })
  const chats = (await call({ url: '/api/chats' })).json()
  assert.equal(chats.find(chat => chat.id === ordinary).model, 'fixture-target')
  for (const id of [locked, pinned, archived]) assert.equal(chats.find(chat => chat.id === id).model, 'fixture-original')
  assert.equal(chats.find(chat => chat.id === locked).routerLocked, true)
  const selected = await call({ method: 'POST', url: '/api/models/bulk', payload: { ...route, chatIds: [locked, pinned, pinned] } })
  assert.deepEqual(selected.json(), { switched: 1, skippedLocked: 1, ids: [pinned] })
  const manual = await call({ method: 'PUT', url: `/api/chats/${locked}/profile`, payload: route })
  assert.equal(manual.json().model, 'fixture-target')
  assert.equal(manual.json().routerLocked, true)
})

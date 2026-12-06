import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import WebSocket from 'ws'
import { loadConfig } from '../src/core/config.js'
import { createServer } from '../src/server/index.js'
import type { ChatSummary, HistoryMessage, HistoryPage, UserAccount, UserProfile, UserRole } from '../src/shared/protocol.js'
import { bridgeStage } from '../src/storage/db.js'
import { createChat } from '../src/storage/history.js'
import { fixture, png, scratch, until } from './helpers.mjs'

const password = 'synthetic account password'
const proxy = { 'x-cockpit-user': 'operator' }

async function setup(t: TestContext, mode: 'proxy' | 'local' = 'proxy') {
  const { directory, clean } = await scratch()
  const configPath = join(directory, 'test.toml')
  await writeFile(configPath, '')
  const server = await createServer(loadConfig({ COCKPIT_CONFIG: configPath, COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: mode, COCKPIT_BOOTSTRAP_PASSWORD: mode === 'local' ? password : undefined, COCKPIT_AGY_BIN: fixture }))
  t.after(async () => { await server.app.close(); await clean() })
  const { app } = server
  const get = (url: string, headers: Record<string, string> = proxy) => app.inject({ url, headers })
  async function create(username: string, role: UserRole, allowedChats: 'all' | string[] = 'all') {
    const response = await app.inject({ method: 'POST', url: '/api/users', headers: proxy,
      payload: { username, displayName: `Name of ${username}`, password, role, allowedChats } })
    assert.equal(response.statusCode, 201, response.body)
    return response.json<UserAccount>()
  }
  async function login(username: string) {
    const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })
    assert.equal(response.statusCode, 200, response.body)
    return { response, cookie: String(response.headers['set-cookie']).split(';')[0] }
  }
  return { ...server, directory, create, get, login }
}

test('hybrid authentication gives priority to the hashed 30-day cookie session', async t => {
  const { app, db, create, get, login } = await setup(t)
  assert.equal((await get('/api/auth/me', {})).statusCode, 401)
  assert.equal((await app.inject({ url: '/api/auth/me', headers: proxy, remoteAddress: '192.0.2.1' })).statusCode, 401)
  assert.deepEqual((await get('/api/auth/me')).json(), {
    id: 'operator', username: 'operator', displayName: 'operator', role: 'admin', canWrite: true, isAdmin: true, viaProxy: true
  })
  const member = await create('member-fixture', 'member')
  const viewer = await create('viewer-fixture', 'viewer', [])
  const admin = await create('admin-fixture', 'admin')
  assert.deepEqual((await get('/api/users')).json<UserAccount[]>().map(user => user.role).sort(), ['admin', 'admin', 'member', 'viewer'])
  assert.doesNotMatch((await get('/api/users')).body, /password|scrypt/)
  assert.match(String(db.prepare('SELECT password_hash FROM users WHERE id=?').get(member.id)?.password_hash),
    /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/)
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login',
    payload: { username: member.username, password: 'wrong fixture password' } })).statusCode, 401)
  const { response, cookie } = await login(member.username)
  assert.match(String(response.headers['set-cookie']), /^cockpit_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/)
  const hash = createHash('sha256').update(cookie.split('=')[1]).digest('hex')
  const row = db.prepare('SELECT * FROM user_sessions WHERE token_hash=?').get(hash)!
  assert.equal(row.user_id, member.id)
  assert.equal(Number(row.expires_at) - Number(row.created_at), 30 * 24 * 60 * 60 * 1000)
  assert.deepEqual((await get('/api/auth/me', { ...proxy, cookie })).json(), {
    id: member.id, username: member.username, displayName: member.displayName, role: 'member', canWrite: true,
    isAdmin: false, viaProxy: false
  })
  assert.equal((await get('/api/users', { ...proxy, cookie })).statusCode, 403)
  assert.equal((await get('/api/auth/me', { cookie: (await login(viewer.username)).cookie })).json<UserProfile>().canWrite, false)
  assert.equal((await get('/api/auth/me', { cookie: (await login(admin.username)).cookie })).json<UserProfile>().isAdmin, true)
  const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } })
  assert.match(String(logout.headers['set-cookie']), /Max-Age=0/)
  assert.equal(db.prepare('SELECT 1 FROM user_sessions WHERE token_hash=?').get(hash), undefined)
  assert.equal((await get('/api/auth/me', { cookie })).statusCode, 401)
  assert.equal((await get('/api/auth/me', { ...proxy, cookie })).json().viaProxy, true)
  const expiring = await login(member.username)
  db.prepare('UPDATE user_sessions SET expires_at=1 WHERE user_id=?').run(member.id)
  assert.equal((await get('/api/auth/me', { cookie: expiring.cookie })).statusCode, 401)
})

test('history opens around the first visible unread sequence and returns each reader’s position', async t => {
  const { app, db, create, get, login } = await setup(t)
  const { id } = createChat(db, { owner: 'operator', title: 'Unread fixture', profileId: 'default' })
  const other = createChat(db, { owner: 'operator', title: 'Other fixture', profileId: 'default' })
  await create('history-reader', 'viewer', [id])
  const reader = { cookie: (await login('history-reader')).cookie }
  const path = '/api/chats/' + id
  const insert = db.prepare("INSERT INTO messages(id,chat_id,role,text,created_at,bridge_staging) VALUES (?,?,'assistant',?,?,?)")
  const seenSeq = Number(insert.run('seen', id, 'Seen fixture', 1, 0).lastInsertRowid)
  const preferences = await app.inject({ method: 'PUT', url: path + '/preferences', headers: reader, payload: { seen: true } })
  assert.equal(preferences.json<ChatSummary>().seenSeq, seenSeq)
  insert.run('other', other.id, 'Different chat', 2, 0)
  insert.run('staged', id, 'Hidden bridge fixture', 3, bridgeStage.hidden)
  const firstUnread = Number(insert.run('first', id, 'First unread', 4, 0).lastInsertRowid)
  insert.run('next', id, 'Next unread', 5, 0)

  const summary = async (headers: Record<string, string>) =>
    (await get('/api/chats', headers)).json<ChatSummary[]>().find(chat => chat.id === id)!
  assert.equal((await summary(reader)).seenSeq, seenSeq)
  assert.equal((await summary(reader)).unread_count, 2)
  assert.equal((await summary(proxy)).seenSeq, 0)
  const around = (await get(`${path}/messages?afterSeq=${seenSeq}&limit=2`, reader)).json<HistoryPage>()
  assert.equal(around.seenSeq, seenSeq)
  assert.equal(around.anchorId, 'first')
  assert.deepEqual(around.messages.map(message => message.seq), [seenSeq, firstUnread])
  assert.equal(around.nextCursor, 'first')
  const last = (await get(path + '/messages?after=' + around.nextCursor, reader)).json<HistoryPage>()
  assert.equal(last.messages[0].id, 'next')
  assert.equal(last.nextCursor, null)
  assert.equal((await summary(reader)).unread_count, 2)
})

test('chat ACL covers both send routes, attachments, seen, websocket events and authors', async t => {
  const { app, db, create, get, login, directory } = await setup(t)
  const shared = createChat(db, { owner: 'operator', title: 'Shared', profileId: 'default' }).id
  const hidden = createChat(db, { owner: 'operator', title: 'Hidden', profileId: 'default' }).id
  const path = '/api/chats/' + shared
  const member = await create('writer', 'member', [shared])
  const viewer = await create('reader', 'viewer', [shared])
  const memberCookie = { cookie: (await login(member.username)).cookie }
  const viewerCookie = { cookie: (await login(viewer.username)).cookie }
  const chats = async (headers: Record<string, string>) => (await get('/api/chats', headers)).json<ChatSummary[]>().map(chat => chat.id)
  assert.deepEqual(await chats(memberCookie), [shared])
  assert.deepEqual(await chats(viewerCookie), [shared])
  assert.deepEqual(new Set(await chats(proxy)), new Set([shared, hidden]))
  const owned = await app.inject({ method: 'POST', url: '/api/chats', headers: memberCookie, payload: { title: 'Owned' } })
  assert.equal(owned.statusCode, 201)
  assert.deepEqual(new Set(await chats(memberCookie)), new Set([shared, owned.json().id]))
  assert.equal((await get('/api/chats/' + hidden + '/messages', viewerCookie)).statusCode, 404)
  assert.equal((await get('/api/chats/' + hidden + '/messages', memberCookie)).statusCode, 404)
  for (const [method, url] of [
    ['POST', path + '/messages'], ['POST', '/api/sessions/' + shared + '/queue'],
    ['POST', '/api/chats'], ['DELETE', path], ['PATCH', path], ['PUT', path + '/profile'],
    ['POST', '/api/models/bulk'], ['POST', path + '/queue/pause'], ['PATCH', path + '/queue/unused'],
    ['POST', '/api/folders'], ['DELETE', '/api/folders/unused'], ['PUT', path + '/draft']
  ] as const) {
    assert.equal((await app.inject({ method, url, headers: viewerCookie })).statusCode, 403, `${method} ${url}`)
  }
  assert.equal((await app.inject({ method: 'PUT', url: path + '/preferences', headers: viewerCookie,
    payload: { seen: true } })).statusCode, 200)
  await app.inject({ method: 'POST', url: path + '/queue/pause', headers: proxy, payload: { paused: true } })
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/ws?sinceSeq=0', { headers: { ...proxy, ...viewerCookie } })
  const frames: { chatId?: string; type: string; payload?: HistoryMessage }[] = []
  socket.on('message', data => frames.push(JSON.parse(data.toString())))
  t.after(() => socket.terminate())
  await once(socket, 'open')

  const upload = await app.inject({ method: 'POST', url: '/api/attachments', payload: png,
    headers: { ...memberCookie, 'content-type': 'image/png' } })
  assert.equal(upload.statusCode, 201)
  const attachment = upload.json().id
  const file = join(directory, 'shared.txt')
  await writeFile(file, 'fixture file')
  const input = { clientMessageId: 'same-id', text: `Shared file ${file}` }
  const [ours, theirs] = await Promise.all([
    app.inject({ method: 'POST', url: path + '/messages', headers: proxy, payload: input }),
    app.inject({ method: 'POST', url: path + '/messages', headers: { ...proxy, ...memberCookie },
      payload: { ...input, attachments: [attachment], senderLabel: 'spoofed', senderKind: 'script' } })
  ])
  assert.equal(ours.statusCode, 202)
  assert.equal(theirs.statusCode, 202)
  assert.notEqual(ours.json().ticket, theirs.json().ticket)
  const messageId = theirs.json().messageId
  assert.deepEqual({ ...db.prepare('SELECT author,sender_kind,sender_label FROM messages WHERE id=?').get(messageId) },
    { author: member.id, sender_kind: 'human', sender_label: member.displayName })
  const history = (await get(path + '/messages', viewerCookie)).json<{ messages: HistoryMessage[] }>().messages
  assert.equal(history.find(message => message.id === messageId)?.senderLabel, member.displayName)
  assert.equal((await get(path + '/jump?mode=mine&direction=up', memberCookie)).json().messageId, messageId)
  assert.deepEqual((await get('/api/attachments/' + attachment, viewerCookie)).rawPayload, png)
  assert.equal((await get('/api/files?' + new URLSearchParams({ path: file, download: '1' }), viewerCookie)).body, 'fixture file')
  assert.equal((await get('/api/files?' + new URLSearchParams({ path: join(directory, 'cockpit.db') }), memberCookie)).statusCode, 404)
  const hiddenSend = await app.inject({ method: 'POST', url: '/api/sessions/' + hidden + '/queue',
    headers: proxy, payload: { clientMessageId: 'hidden', text: 'Private message' } })
  assert.equal(hiddenSend.statusCode, 202)
  await until(() => frames.some(frame => frame.payload?.id === messageId && frame.payload.senderLabel === member.displayName))
  const closed = once(socket, 'close')
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/users/' + viewer.id, headers: proxy,
    payload: { allowedChats: [] } })).statusCode, 200)
  assert.equal((await closed)[0], 1008)
  assert.ok(frames.every(frame => !frame.chatId || frame.chatId === shared))
  assert.deepEqual(await chats(viewerCookie), [])
  assert.equal((await get('/api/attachments/' + attachment, viewerCookie)).statusCode, 404)
  assert.equal((await get('/api/files?' + new URLSearchParams({ path: file }), viewerCookie)).statusCode, 404)
})

test('local bootstrap, user updates, session revocation and last active admin deletion', async t => {
  const { app, db, login } = await setup(t, 'local')
  assert.equal((await app.inject({ url: '/api/auth/me', headers: proxy })).statusCode, 401)
  const { cookie } = await login('local')
  const headers = { cookie }
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/users/local', headers })).statusCode, 409)
  const created = await app.inject({ method: 'POST', url: '/api/users', headers,
    payload: { username: 'other', displayName: 'Second admin', password, role: 'admin' } })
  assert.equal(created.statusCode, 201)
  const id = created.json().id
  const other = await login('other')
  const updated = await app.inject({ method: 'PATCH', url: '/api/users/' + id, headers,
    payload: { displayName: 'Updated', role: 'viewer', allowedChats: ['example'], disabled: true } })
  assert.equal(updated.statusCode, 200)
  assert.deepEqual([updated.json().displayName, updated.json().role, updated.json().allowedChats], ['Updated', 'viewer', ['example']])
  assert.ok(updated.json().disabledAt)
  assert.equal((await app.inject({ url: '/api/auth/me', headers: { cookie: other.cookie } })).statusCode, 401)
  const newPassword = 'second synthetic password'
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/users/' + id, headers,
    payload: { disabled: false, role: 'admin', password: newPassword } })).statusCode, 200)
  const loggedIn = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'other', password: newPassword } })
  assert.equal(loggedIn.statusCode, 200)
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/users/' + id, headers })).statusCode, 200)
  assert.equal(db.prepare('SELECT 1 FROM user_sessions WHERE user_id=?').get(id), undefined)
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/users/local', headers })).statusCode, 409)
})

test('unread_count ignores script/chat background turns and empty tool turns, keeping human replies and questions', async t => {
  const { app, db, get } = await setup(t)
  const { id } = createChat(db, { owner: 'operator', title: 'Filtered unread fixture', profileId: 'default' })
  const path = '/api/chats/' + id
  const insert = db.prepare(`INSERT INTO messages(id,chat_id,role,text,created_at,sender_kind,sender_label)
    VALUES (?,?,?,?,?,?,?)`)
  const seenSeq = Number(insert.run('seen-0', id, 'assistant', 'Initial answer', 1, 'agent', 'Агент').lastInsertRowid)
  await app.inject({ method: 'PUT', url: path + '/preferences', headers: proxy, payload: { seen: true } })

  // Script prompt + agent reply -> background work, must NOT count as unread
  insert.run('script-u', id, 'user', '🤖 Служба «watch»', 2, 'script', 'watch')
  insert.run('script-a', id, 'assistant', 'Принято, перезапустил службу', 3, 'agent', 'Агент')
  // Another chat prompt + agent reply -> background work, must NOT count as unread
  insert.run('chat-u', id, 'user', '✉️ От чата «Маркетинг»', 4, 'chat', 'Маркетинг')
  insert.run('chat-a', id, 'assistant', 'Передал статус', 5, 'agent', 'Агент')
  // Human prompt + empty tool-only assistant turn -> must NOT count as unread
  insert.run('human-u', id, 'user', 'Как дела?', 6, 'human', 'Вы')
  insert.run('human-empty', id, 'assistant', '   ', 7, 'agent', 'Агент')

  const summary = async () => (await get('/api/chats', proxy)).json<ChatSummary[]>().find(chat => chat.id === id)!
  assert.equal((await summary()).unread_count, 0)
  assert.equal((await summary()).unread, false)

  // Real answer to human -> MUST count as unread
  insert.run('human-a', id, 'assistant', 'Всё хорошо, готово', 8, 'agent', 'Агент')
  assert.equal((await summary()).unread_count, 1)
  assert.equal((await summary()).unread, true)

  // Script prompt -> agent escalates with question to CEO -> MUST count as unread
  insert.run('script-u2', id, 'user', '🤖 Служба «watch»', 9, 'script', 'watch')
  insert.run('script-q', id, 'assistant', '❓ Нужен ваш ответ: перезапускать базу?', 10, 'agent', 'Агент')
  assert.equal((await summary()).unread_count, 2)

  // Opening unread history anchors on the first human-addressed reply, skipping earlier script traffic
  const around = (await get(`${path}/messages?afterSeq=${seenSeq}&limit=10`, proxy)).json<HistoryPage>()
  assert.equal(around.anchorId, 'human-a')
})

test('legacy /sessions/:id links redirect authorized users to /?chat=<id> via aliases', async t => {
  const { app, db } = await setup(t)
  const { id } = createChat(db, { owner: 'operator', title: 'Legacy redirect fixture', profileId: 'default' })
  db.prepare('INSERT INTO chat_aliases(alias, chat_id) VALUES (?, ?)').run('legacy-uuid-1234', id)

  const ok = await app.inject({ method: 'GET', url: '/sessions/legacy-uuid-1234?cwd=%2Froot&name=test', headers: proxy })
  assert.equal(ok.statusCode, 302)
  assert.equal(ok.headers.location, `/?chat=${encodeURIComponent(id)}`)

  const unauth = await app.inject({ method: 'GET', url: '/sessions/legacy-uuid-1234' })
  assert.equal(unauth.statusCode, 302)
  assert.equal(unauth.headers.location, '/')

  const root = await app.inject({ method: 'GET', url: '/sessions', headers: proxy })
  assert.equal(root.statusCode, 302)
  assert.equal(root.headers.location, '/')
})

test('lastTurnIssue flags interrupted, failed and uncertain turns and clears after a completed reply', async t => {
  const { db, get } = await setup(t)
  const { id } = createChat(db, { owner: 'operator', title: 'Issue badge fixture', profileId: 'default' })
  const summary = async () => (await get('/api/chats', proxy)).json<ChatSummary[]>().find(chat => chat.id === id)!
  assert.equal((await summary()).lastTurnIssue, null)

  db.prepare("INSERT INTO messages(id,chat_id,role,text,created_at) VALUES (?,?,'user','First',1)").run('m1', id)
  db.prepare(`INSERT INTO queue_items(ticket,chat_id,author,client_id,message_id,input_hash,status,outcome,started_at,finished_at)
    VALUES (?,?,'operator','c1','m1','h1','delivered','interrupted',1,2)`).run('t1', id)
  assert.equal((await summary()).lastTurnIssue, 'interrupted')

  db.prepare("UPDATE queue_items SET status='uncertain', outcome='failed' WHERE ticket='t1'").run()
  assert.equal((await summary()).lastTurnIssue, 'uncertain')

  db.prepare("UPDATE queue_items SET status='delivered', outcome='failed' WHERE ticket='t1'").run()
  assert.equal((await summary()).lastTurnIssue, 'failed')

  db.prepare("INSERT INTO messages(id,chat_id,role,text,created_at) VALUES (?,?,'assistant','Done',3)").run('m2', id)
  assert.equal((await summary()).lastTurnIssue, null)
})

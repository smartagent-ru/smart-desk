import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadConfig } from '../src/core/config.js'
import { createServer } from '../src/server/index.js'
import type { ChatSummary, UserAccount, UserRole } from '../src/shared/protocol.js'
import { createChat, markRead } from '../src/storage/history.js'
import { selectLiveSectionChats } from '../src/ui/live-section.js'
import { selectSmartSortChats } from '../src/ui/smart-sort.js'
import { fixture, scratch } from './helpers.mjs'

const password = 'synthetic manual unread password'
const proxy = { 'x-cockpit-user': 'operator' }

async function setup(t: TestContext) {
  const { directory, clean } = await scratch()
  const configPath = join(directory, 'test.toml')
  await writeFile(configPath, '')
  const server = await createServer(loadConfig({
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_AGY_BIN: fixture
  }))
  t.after(async () => { await server.app.close(); await clean() })
  const { app } = server
  async function createUser(username: string, role: UserRole, allowedChats: 'all' | string[] = 'all') {
    const response = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: proxy,
      payload: { username, displayName: `Display ${username}`, password, role, allowedChats }
    })
    assert.equal(response.statusCode, 201, response.body)
    return response.json<UserAccount>()
  }
  async function login(username: string) {
    const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })
    assert.equal(response.statusCode, 200, response.body)
    return { cookie: String(response.headers['set-cookie']).split(';')[0] }
  }
  return { ...server, createUser, login }
}

test('POST /api/chats/:id/unread toggles manual_unread, preserves seen_at/last_read_seq, and marks fully read on false', async t => {
  const { app, db } = await setup(t)
  const { id } = createChat(db, { owner: 'operator', title: 'Manual unread chat', profileId: 'default' })
  const insert = db.prepare("INSERT INTO messages(id,chat_id,role,text,created_at,bridge_staging) VALUES (?,?,'assistant',?,?,0)")
  const seq1 = Number(insert.run('m1', id, 'First reply', 1000).lastInsertRowid)

  const seenRes = await app.inject({
    method: 'PUT',
    url: `/api/chats/${id}/preferences`,
    headers: proxy,
    payload: { seen: true }
  })
  assert.equal(seenRes.statusCode, 200, seenRes.body)
  const seenSummary = seenRes.json<ChatSummary>()
  assert.equal(seenSummary.unread, false)
  assert.equal(seenSummary.unread_count, 0)
  assert.equal(seenSummary.manual_unread, false)
  assert.equal(seenSummary.seenSeq, seq1)

  const beforeRow = db.prepare('SELECT seen_at, last_read_seq FROM user_chats WHERE user_id=? AND chat_id=?')
    .get('operator', id) as { seen_at: number; last_read_seq: number }

  // Invalid payload rejected
  const badRes = await app.inject({
    method: 'POST',
    url: `/api/chats/${id}/unread`,
    headers: proxy,
    payload: { unread: 'yes' }
  })
  assert.equal(badRes.statusCode, 400)

  // Mark manually unread
  const unreadRes = await app.inject({
    method: 'POST',
    url: `/api/chats/${id}/unread`,
    headers: proxy,
    payload: { unread: true }
  })
  assert.equal(unreadRes.statusCode, 200, unreadRes.body)
  const unreadSummary = unreadRes.json<ChatSummary>()
  assert.equal(unreadSummary.manual_unread, true)
  assert.equal(unreadSummary.unread, true)
  assert.equal(unreadSummary.unread_count, 0)
  assert.equal(unreadSummary.seenSeq, seq1)

  const afterRow = db.prepare('SELECT seen_at, last_read_seq, manual_unread FROM user_chats WHERE user_id=? AND chat_id=?')
    .get('operator', id) as { seen_at: number; last_read_seq: number; manual_unread: number }
  assert.equal(afterRow.seen_at, beforeRow.seen_at)
  assert.equal(afterRow.last_read_seq, beforeRow.last_read_seq)
  assert.equal(afterRow.manual_unread, 1)

  // Hub event published with audience = operator
  const lastEvent = db.prepare('SELECT type, audience FROM events WHERE chat_id=? ORDER BY seq DESC LIMIT 1')
    .get(id) as { type: string; audience: string | null }
  assert.equal(lastEvent.type, 'chat')
  assert.equal(lastEvent.audience, 'operator')

  // Add another unread assistant message, then mark read via unread: false
  const seq2 = Number(insert.run('m2', id, 'Second reply', 2000).lastInsertRowid)
  const readRes = await app.inject({
    method: 'POST',
    url: `/api/chats/${id}/unread`,
    headers: proxy,
    payload: { unread: false }
  })
  assert.equal(readRes.statusCode, 200, readRes.body)
  const readSummary = readRes.json<ChatSummary>()
  assert.equal(readSummary.manual_unread, false)
  assert.equal(readSummary.unread, false)
  assert.equal(readSummary.unread_count, 0)
  assert.equal(readSummary.seenSeq, seq2)
})

test('manual_unread is isolated per user', async t => {
  const { app, db, createUser, login } = await setup(t)
  const { id } = createChat(db, { owner: 'operator', title: 'Shared chat', profileId: 'default' })
  await createUser('second-reader', 'viewer', [id])
  const readerHeaders = await login('second-reader')

  // Operator marks chat unread
  const res = await app.inject({
    method: 'POST',
    url: `/api/chats/${id}/unread`,
    headers: proxy,
    payload: { unread: true }
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json<ChatSummary>().manual_unread, true)

  // Second user still sees manual_unread = false
  const readerChats = (await app.inject({ url: '/api/chats', headers: readerHeaders })).json<ChatSummary[]>()
  const readerChat = readerChats.find(chat => chat.id === id)!
  assert.equal(readerChat.manual_unread, false)
  assert.equal(readerChat.unread, false)

  // Second user marks unread -> operator unaffected when second user clears it
  await app.inject({
    method: 'POST',
    url: `/api/chats/${id}/unread`,
    headers: readerHeaders,
    payload: { unread: true }
  })
  await app.inject({
    method: 'POST',
    url: `/api/chats/${id}/unread`,
    headers: readerHeaders,
    payload: { unread: false }
  })

  const operatorChats = (await app.inject({ url: '/api/chats', headers: proxy })).json<ChatSummary[]>()
  const operatorChat = operatorChats.find(chat => chat.id === id)!
  assert.equal(operatorChat.manual_unread, true)
  assert.equal(operatorChat.unread, true)
})

test('manual_unread resets on markRead, preferences seen=true, and human message send', async t => {
  const { app, db } = await setup(t)
  const { id } = createChat(db, { owner: 'operator', title: 'Reset chat', profileId: 'default' })

  // 1. Direct markRead resets manual_unread
  await app.inject({ method: 'POST', url: `/api/chats/${id}/unread`, headers: proxy, payload: { unread: true } })
  markRead(db, 'operator', id)
  let chat = (await app.inject({ url: '/api/chats', headers: proxy })).json<ChatSummary[]>().find(c => c.id === id)!
  assert.equal(chat.manual_unread, false)
  assert.equal(chat.unread, false)

  // 2. PUT /preferences { seen: true } resets manual_unread
  await app.inject({ method: 'POST', url: `/api/chats/${id}/unread`, headers: proxy, payload: { unread: true } })
  const prefRes = await app.inject({ method: 'PUT', url: `/api/chats/${id}/preferences`, headers: proxy, payload: { seen: true } })
  assert.equal(prefRes.json<ChatSummary>().manual_unread, false)
  assert.equal(prefRes.json<ChatSummary>().unread, false)

  // 3. Human message via POST /api/chats/:id/messages resets manual_unread
  await app.inject({ method: 'POST', url: `/api/chats/${id}/unread`, headers: proxy, payload: { unread: true } })
  const sendRes = await app.inject({
    method: 'POST',
    url: `/api/chats/${id}/messages`,
    headers: proxy,
    payload: { clientMessageId: 'manual-unread-msg-1', text: 'Replying now' }
  })
  assert.equal(sendRes.statusCode, 202, sendRes.body)
  chat = (await app.inject({ url: '/api/chats', headers: proxy })).json<ChatSummary[]>().find(c => c.id === id)!
  assert.equal(chat.manual_unread, false)
})

test('chat with manual_unread enters live section ("Сейчас") and smart sort ("Непрочитанные")', async t => {
  const { app, db } = await setup(t)
  const manualChat = createChat(db, { owner: 'operator', title: 'Marked unread', profileId: 'default' })
  const calmChat = createChat(db, { owner: 'operator', title: 'Calm chat', profileId: 'default' })

  await app.inject({
    method: 'POST',
    url: `/api/chats/${manualChat.id}/unread`,
    headers: proxy,
    payload: { unread: true }
  })

  const summaries = (await app.inject({ url: '/api/chats', headers: proxy })).json<ChatSummary[]>()
  const marked = summaries.find(c => c.id === manualChat.id)!
  assert.equal(marked.unread_count, 0)
  assert.equal(marked.manual_unread, true)
  assert.equal(marked.unread, true)

  const isRunning = (chat: ChatSummary) => Boolean(chat.progress) || chat.liveStatus?.state === 'running'

  const live = selectLiveSectionChats(summaries, isRunning)
  assert.equal(live.unreadCount, 1)
  assert.deepEqual(live.entries.map(c => c.id), [manualChat.id])

  const smart = selectSmartSortChats(summaries, isRunning)
  assert.equal(smart.unreadCount, 1)
  const unreadGroup = smart.groups.find(g => g.tier === 'unread')
  assert.ok(unreadGroup, 'Expected unread group in smart sort')
  assert.deepEqual(unreadGroup.entries.map(c => c.id), [manualChat.id])
  const calmGroup = smart.groups.find(g => g.tier === 'calm')
  assert.ok(calmGroup, 'Expected calm group in smart sort')
  assert.deepEqual(calmGroup.entries.map(c => c.id), [calmChat.id])
})

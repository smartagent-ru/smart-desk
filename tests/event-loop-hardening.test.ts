import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadConfig } from '../src/core/config.js'
import { createServer } from '../src/server/index.js'
import type { ChatSummary, UserAccount } from '../src/shared/protocol.js'
import { bridgeStage, openDb } from '../src/storage/db.js'
import {
  allBaseChatSortMetrics,
  allLastTurnIssues,
  batchMessageCounts,
  createChat,
  lastTurnIssue,
  markRead,
  messageCounts,
  setManualUnread,
  storeChatUsage
} from '../src/storage/history.js'
import { fixture, scratch } from './helpers.mjs'

const proxy = { 'x-cockpit-user': 'operator' }

test('openDb configures WAL mode with synchronous=NORMAL', async t => {
  const { directory, clean } = await scratch()
  t.after(clean)
  const db = openDb(directory)
  t.after(() => db.close())
  const journalMode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? '').toLowerCase()
  const synchronous = Number(db.prepare('PRAGMA synchronous').get()?.synchronous)
  assert.equal(journalMode, 'wal')
  // SQLite PRAGMA synchronous: 0=OFF, 1=NORMAL, 2=FULL, 3=EXTRA
  assert.equal(synchronous, 1)
})

test('batched storage queries match single-chat queries across multiple chats and users', () => {
  const db = openDb(':memory:')
  try {
    const now = Date.UTC(2026, 11, 19, 12, 0, 0)
    const hour = 3_600_000
    const day = 86_400_000

    const c1 = createChat(db, { id: 'chat-human-q', title: 'Human + Question', owner: 'u1', profileId: 'default' })
    const c2 = createChat(db, { id: 'chat-script-only', title: 'Script only', owner: 'u1', profileId: 'default' })
    const c3 = createChat(db, { id: 'chat-empty', title: 'Empty', owner: 'u2', profileId: 'default' })
    const c4 = createChat(db, { id: 'chat-issues', title: 'Issues', owner: 'u1', profileId: 'default' })
    const c5 = createChat(db, { id: 'chat-old', title: 'Old human', owner: 'u2', profileId: 'default' })
    const chatIds = [c1.id, c2.id, c3.id, c4.id, c5.id]

    const insertMsg = db.prepare(`
      INSERT INTO messages(id, chat_id, author, role, text, created_at, sender_kind, bridge_staging)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertQueue = db.prepare(`
      INSERT INTO queue_items(ticket, chat_id, author, client_id, message_id, input_hash, status, outcome)
      VALUES (?, ?, ?, ?, ?, 'h', ?, ?)
    `)

    // c1: human messages in multiple buckets + assistant question + hidden bridge_staging row
    insertMsg.run('m1', c1.id, 'u1', 'user', 'hello', now - 2 * day, 'human', 0)
    insertMsg.run('m2', c1.id, null, 'assistant', 'reply 1', now - 2 * day + 1000, 'agent', 0)
    insertMsg.run('m3', c1.id, 'u1', 'user', 'follow up', now - 3 * hour, 'human', 0)
    insertMsg.run('m4', c1.id, null, 'assistant', '❓ Нужен ваш ответ: confirm?', now - 2 * hour, 'agent', 0)
    insertMsg.run('m5', c1.id, 'u1', 'user', 'hidden staged', now - hour, 'human', bridgeStage.hidden)
    // Failed queue item that WAS answered later -> no issue
    insertQueue.run('t1', c1.id, 'u1', 'cl1', 'm1', 'delivered', 'failed')

    // c2: script user + assistant reply (no human unread) + assistant question
    insertMsg.run('m6', c2.id, 'bot', 'user', 'cron ping', now - hour, 'script', 0)
    insertMsg.run('m7', c2.id, null, 'assistant', 'cron ok', now - hour + 500, 'agent', 0)
    insertMsg.run('m8', c2.id, null, 'assistant', '❓ Нужен ваш ответ: cron question', now - 1000, 'agent', 0)
    insertQueue.run('t2', c2.id, 'u1', 'cl2', 'm6', 'uncertain', 'failed') // answered by m7/m8 -> null

    // c4: human user with unanswered failed turn, then cancelled turn after it
    insertMsg.run('m9', c4.id, 'u1', 'user', 'run task', now - 5 * hour, 'human', 0)
    insertQueue.run('t3', c4.id, 'u1', 'cl3', 'm9', 'delivered', 'interrupted')
    insertMsg.run('m10', c4.id, 'u1', 'user', 'cancelled task', now - 4 * hour, 'human', 0)
    insertQueue.run('t4', c4.id, 'u1', 'cl4', 'm10', 'cancelled', 'cancelled')

    // c5: old human message (>14d ago) + unanswered uncertain turn
    insertMsg.run('m11', c5.id, 'u2', 'user', 'ancient', now - 20 * day, 'human', 0)
    insertQueue.run('t5', c5.id, 'u2', 'cl5', 'm11', 'uncertain', 'failed')

    // Different read states for u1 vs u2
    const m2Seq = Number(db.prepare("SELECT row_id FROM messages WHERE id='m2'").get()?.row_id)
    db.prepare('INSERT INTO user_chats(user_id, chat_id, last_read_seq, seen_at) VALUES (?, ?, ?, ?)')
      .run('u1', c1.id, m2Seq, now - day)
    markRead(db, 'u2', c2.id, now)

    // 1. Compare allBaseChatSortMetrics (batched) vs single-chat
    const batchedMetrics = allBaseChatSortMetrics(db, chatIds, now)
    for (const id of chatIds) {
      const single = allBaseChatSortMetrics(db, [id], now).get(id)
      assert.deepEqual(batchedMetrics.get(id), single, `base sort metrics mismatch for ${id}`)
    }

    // 2. Compare batchMessageCounts vs messageCounts for both users
    for (const userId of ['u1', 'u2']) {
      const seenByChat = new Map<string, number>()
      for (const row of db.prepare('SELECT chat_id, last_read_seq FROM user_chats WHERE user_id=?').all(userId) as { chat_id: string; last_read_seq: number }[]) {
        seenByChat.set(row.chat_id, Number(row.last_read_seq))
      }
      const batchedCounts = batchMessageCounts(db, userId, chatIds, seenByChat)
      for (const id of chatIds) {
        const single = messageCounts(db, id, seenByChat.get(id) ?? 0)
        assert.deepEqual(batchedCounts.get(id), single, `messageCounts mismatch for ${userId}/${id}`)
      }
    }

    // 3. Compare allLastTurnIssues vs lastTurnIssue
    const batchedIssues = allLastTurnIssues(db)
    for (const id of chatIds) {
      assert.equal(batchedIssues.get(id) ?? null, lastTurnIssue(db, id), `lastTurnIssue mismatch for ${id}`)
    }
    assert.equal(batchedIssues.get(c4.id), 'interrupted')
    assert.equal(batchedIssues.get(c5.id), 'uncertain')
    assert.equal(batchedIssues.get(c1.id) ?? null, null)
  } finally {
    db.close()
  }
})

test('GET /api/chats batched response matches GET /api/chats/:id for multiple chats and users', async t => {
  const { directory, clean } = await scratch()
  const configPath = join(directory, 'test.toml')
  await writeFile(configPath, '')
  const server = await createServer(loadConfig({
    COCKPIT_CONFIG: configPath,
    COCKPIT_DATA_DIR: directory,
    COCKPIT_AUTH_MODE: 'proxy',
    COCKPIT_AGY_BIN: fixture
  }))
  t.after(async () => {
    await server.app.close()
    await clean()
  })
  const { app, db } = server

  // Create a second user (member with access to all chats)
  const memberRes = await app.inject({
    method: 'POST',
    url: '/api/users',
    headers: proxy,
    payload: { username: 'alice', displayName: 'Alice', password: 'synthetic-password-123', role: 'member', allowedChats: 'all' }
  })
  assert.equal(memberRes.statusCode, 201, memberRes.body)
  const alice = memberRes.json<UserAccount>()

  const now = Date.now()
  const c1 = createChat(db, { id: 'api-chat-1', title: 'Alpha', owner: 'operator', profileId: 'default' })
  const c2 = createChat(db, { id: 'api-chat-2', title: 'Beta', owner: alice.id, profileId: 'default' })
  const c3 = createChat(db, { id: 'api-chat-3', title: 'Gamma', owner: 'operator', profileId: 'default' })

  const insertMsg = db.prepare(`
    INSERT INTO messages(id, chat_id, author, role, text, created_at, sender_kind, bridge_staging)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  // Tied created_at timestamps to verify row_id tie-breaking in latest message preview
  insertMsg.run('am1', c1.id, 'operator', 'user', 'first msg', now - 5000, 'human', 0)
  insertMsg.run('am2', c1.id, null, 'assistant', 'tie older row', now - 4000, 'agent', 0)
  insertMsg.run('am3', c1.id, null, 'assistant', 'tie newer row', now - 4000, 'agent', 0)
  insertMsg.run('am4', c1.id, null, 'assistant', 'hidden latest', now - 3000, 'agent', bridgeStage.hidden)

  insertMsg.run('am5', c2.id, alice.id, 'user', 'question trigger', now - 2000, 'human', 0)
  insertMsg.run('am6', c2.id, null, 'assistant', '❓ Нужен ваш ответ: pick A or B', now - 1000, 'agent', 0)

  insertMsg.run('am7', c3.id, 'operator', 'user', 'failed prompt', now - 6000, 'human', 0)
  db.prepare(`
    INSERT INTO queue_items(ticket, chat_id, author, client_id, message_id, input_hash, status, outcome)
    VALUES ('tk-fail', ?, 'operator', 'cl-fail', 'am7', 'h', 'delivered', 'failed')
  `).run(c3.id)

  // Usage, active goal, writable segment model, manual unread, and user-specific prefs
  storeChatUsage(db, c1.id, 12345, 200000, now - 1000)
  db.prepare("INSERT INTO goals(chat_id, text, status, updated_at) VALUES (?, 'Ship it', 'active', ?)").run(c1.id, now)
  db.prepare("INSERT INTO goals(chat_id, text, status, updated_at) VALUES (?, 'Paused', 'paused', ?)").run(c2.id, now)
  db.prepare("INSERT INTO session_segments(chat_id, driver, profile_id, model, created_at, writable) VALUES (?, 'agy', 'default', 'old-model', ?, 1)").run(c1.id, now - 2000)
  db.prepare("INSERT INTO session_segments(chat_id, driver, profile_id, model, created_at, writable) VALUES (?, 'agy', 'default', 'latest-model', ?, 1)").run(c1.id, now - 1000)
  db.prepare("INSERT INTO session_segments(chat_id, driver, profile_id, model, created_at, writable) VALUES (?, 'agy', 'default', 'readonly-model', ?, 0)").run(c1.id, now)

  markRead(db, 'operator', c1.id, now - 500)
  setManualUnread(db, 'operator', c3.id, true)
  setManualUnread(db, alice.id, c1.id, true)

  for (const headers of [proxy, { 'x-cockpit-user': 'alice' }]) {
    const listRes = await app.inject({ url: '/api/chats', headers })
    assert.equal(listRes.statusCode, 200, listRes.body)
    const list = listRes.json<ChatSummary[]>()
    assert.equal(list.length, 3)

    for (const item of list) {
      const singleRes = await app.inject({ url: `/api/chats/${item.id}`, headers })
      assert.equal(singleRes.statusCode, 200, singleRes.body)
      const single = singleRes.json<ChatSummary>()
      // Compare all fields (humanScore may vary by 0.001 if wall clock ticks slightly between calls)
      const { humanScore: listScore, ...listRest } = item
      const { humanScore: singleScore, ...singleRest } = single
      assert.deepEqual(listRest, singleRest, `Mismatch between /api/chats and /api/chats/${item.id} for ${headers['x-cockpit-user']}`)
      assert.ok(Math.abs(listScore - singleScore) <= 0.002, `humanScore drifted: ${listScore} vs ${singleScore}`)
    }
  }
})

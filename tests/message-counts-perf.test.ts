import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerPrefix } from '../src/shared/protocol.js'
import { bridgeStage, openDb } from '../src/storage/db.js'
import { createChat, firstMessageAfter, markRead, messageCounts, seenSequence } from '../src/storage/history.js'

test('messageCounts correctness across lastReadSeq, markRead, inserts, text updates, deletes, and bridge_staging', () => {
  const db = openDb(':memory:')
  try {
    const chat = createChat(db, { owner: 'operator', title: 'Counts test', profileId: 'default' })
    const insert = db.prepare(`
      INSERT INTO messages(id, chat_id, role, text, created_at, sender_kind, bridge_staging)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)

    // 1. Orphan assistant (no prior user) -> unread
    const s1 = Number(insert.run('m1', chat.id, 'assistant', 'Orphan reply', 1000, 'agent', 0).lastInsertRowid)
    // 2. Script user + regular assistant -> NOT unread
    const s2 = Number(insert.run('m2', chat.id, 'user', 'Cron tick', 2000, 'script', 0).lastInsertRowid)
    const s3 = Number(insert.run('m3', chat.id, 'assistant', 'Cron ok', 3000, 'agent', 0).lastInsertRowid)
    // 3. Assistant question after script user -> unread AND question
    const s4 = Number(insert.run('m4', chat.id, 'assistant', `${answerPrefix} Approve?`, 4000, 'agent', 0).lastInsertRowid)
    // 4. Whitespace-only assistant -> NOT unread
    insert.run('m5', chat.id, 'assistant', '   \n\t  ', 5000, 'agent', 0)

    // Before staged human message: m1 and m4 are unread (2), m4 is unanswered question (1)
    assert.deepEqual(messageCounts(db, chat.id, 0), { unread_count: 2, question_count: 1 })
    assert.equal(firstMessageAfter(db, chat.id, 0), 'm1')
    assert.equal(firstMessageAfter(db, chat.id, s1), 'm4')

    // Intermediate lastReadSeq
    assert.deepEqual(messageCounts(db, chat.id, s1), { unread_count: 1, question_count: 1 })
    assert.deepEqual(messageCounts(db, chat.id, s3), { unread_count: 1, question_count: 1 })
    assert.deepEqual(messageCounts(db, chat.id, s4), { unread_count: 0, question_count: 1 })

    // Repeat call hits cache and returns identical result
    assert.deepEqual(messageCounts(db, chat.id, 0), { unread_count: 2, question_count: 1 })

    // 5. Hidden human user (bridge_staging=1) + assistant -> still preceded by visible script user -> NOT unread
    const s6 = Number(insert.run('m6', chat.id, 'user', 'Staged human prompt', 6000, 'human', bridgeStage.hidden).lastInsertRowid)
    const s7 = Number(insert.run('m7', chat.id, 'assistant', 'Reply after staged human', 7000, 'agent', 0).lastInsertRowid)
    // 6. Hidden assistant (bridge_staging=1) -> NOT unread
    const s8 = Number(insert.run('m8', chat.id, 'assistant', `${answerPrefix} Hidden question`, 8000, 'agent', bridgeStage.hidden).lastInsertRowid)

    assert.deepEqual(messageCounts(db, chat.id, 0), { unread_count: 2, question_count: 0 })

    // Unhide staged human user m6 -> m7 becomes unread (cache invalidated!)
    db.prepare('UPDATE messages SET bridge_staging=0 WHERE row_id=?').run(s6)
    assert.deepEqual(messageCounts(db, chat.id, 0), { unread_count: 3, question_count: 0 })
    assert.deepEqual(messageCounts(db, chat.id, s4), { unread_count: 1, question_count: 0 })
    assert.equal(firstMessageAfter(db, chat.id, s4), 'm7')

    // Unhide hidden assistant question m8 -> unread +1, question +1 (s8 > s6)
    db.prepare('UPDATE messages SET bridge_staging=0 WHERE row_id=?').run(s8)
    assert.deepEqual(messageCounts(db, chat.id, 0), { unread_count: 4, question_count: 1 })

    // Hide m8 again -> reverts immediately
    db.prepare('UPDATE messages SET bridge_staging=? WHERE row_id=?').run(bridgeStage.hidden, s8)
    assert.deepEqual(messageCounts(db, chat.id, 0), { unread_count: 3, question_count: 0 })

    // markRead updates lastReadSeq -> unread_count becomes 0 for that user
    markRead(db, 'operator', chat.id, 9000)
    const seq = seenSequence(db, 'operator', chat.id)
    assert.equal(seq, s7)
    assert.deepEqual(messageCounts(db, chat.id, seq), { unread_count: 0, question_count: 0 })

    // Adding a new assistant question invalidates cache
    insert.run('m9', chat.id, 'assistant', `${answerPrefix} Need confirm`, 10000, 'agent', 0)
    assert.deepEqual(messageCounts(db, chat.id, seq), { unread_count: 1, question_count: 1 })

    // Adding a new human user message invalidates cache and clears question_count
    insert.run('m10', chat.id, 'user', 'Confirmed', 11000, 'human', 0)
    assert.deepEqual(messageCounts(db, chat.id, seq), { unread_count: 1, question_count: 0 })

    // Updating whitespace-only assistant text m5 to non-empty -> m5 follows script m2 so still 0,
    // but updating to a question makes it unread!
    db.prepare('UPDATE messages SET text=? WHERE id=?').run(`${answerPrefix} Edited into question`, 'm5')
    assert.deepEqual(messageCounts(db, chat.id, 0), { unread_count: 5, question_count: 0 })

    // Deleting script user m2 makes m3 precede-by-none (human) -> unread +1
    db.prepare('DELETE FROM messages WHERE row_id=?').run(s2)
    assert.deepEqual(messageCounts(db, chat.id, 0), { unread_count: 6, question_count: 0 })
  } finally {
    db.close()
  }
})

test('messageCounts is fast cold and cached warm on thousands of messages with lastReadSeq=0', () => {
  const db = openDb(':memory:')
  try {
    const chatCount = 20
    const messagesPerChat = 500
    const chatIds: string[] = []
    for (let i = 0; i < chatCount; i++) {
      chatIds.push(createChat(db, { owner: 'operator', title: `Perf chat ${i}`, profileId: 'default' }).id)
    }

    const insert = db.prepare(`
      INSERT INTO messages(id, chat_id, role, text, created_at, sender_kind, bridge_staging)
      VALUES (?, ?, ?, ?, ?, ?, 0)
    `)
    const padding = 'x'.repeat(2048)
    db.exec('BEGIN')
    let idCounter = 0
    for (let c = 0; c < chatCount; c++) {
      const chatId = chatIds[c]
      for (let m = 0; m < messagesPerChat; m++) {
        idCounter++
        const role = m % 2 === 0 ? 'user' : 'assistant'
        const senderKind = role === 'user' ? (m % 6 === 0 ? 'script' : 'human') : 'agent'
        const text = role === 'assistant' && m === messagesPerChat - 1
          ? `${answerPrefix} Final question ${padding}`
          : `Message ${idCounter} ${padding}`
        insert.run(`msg-${idCounter}`, chatId, role, text, 1000 + idCounter, senderKind)
      }
    }
    db.exec('COMMIT')

    // Initial sync pass across all 20 chats (10,000 newly inserted messages)
    const initialResults = chatIds.map(id => messageCounts(db, id, 0))
    for (const r of initialResults) {
      assert.ok(r.unread_count > 0)
      assert.equal(r.question_count, 1)
    }

    // Invalidate cache with a single new message in chat 0, then measure cold pass across all 20 chats with lastReadSeq=0
    insert.run('msg-extra-user', chatIds[0], 'user', 'Follow-up from human', 999_998, 'human')
    insert.run('msg-extra', chatIds[0], 'assistant', 'Fresh reply', 999_999, 'agent')

    const coldStart = performance.now()
    const coldResults = chatIds.map(id => messageCounts(db, id, 0))
    const coldMs = performance.now() - coldStart

    // Warm pass (all 20 chats served from cache)
    const warmStart = performance.now()
    const warmResults = chatIds.map(id => messageCounts(db, id, 0))
    const warmMs = performance.now() - warmStart

    assert.deepEqual(warmResults, coldResults)
    assert.equal(coldResults[0].unread_count, initialResults[0].unread_count + 1)
    assert.equal(coldResults[0].question_count, 0)
    for (let i = 1; i < chatIds.length; i++) {
      assert.deepEqual(coldResults[i], initialResults[i])
    }

    // Cold pass after incremental insert should be single-digit ms; warm pass sub-ms
    assert.ok(coldMs < 50, `Expected cold 20-chat messageCounts < 50ms, got ${coldMs.toFixed(2)}ms`)
    assert.ok(warmMs < 10, `Expected warm 20-chat messageCounts < 10ms, got ${warmMs.toFixed(2)}ms`)
  } finally {
    db.close()
  }
})

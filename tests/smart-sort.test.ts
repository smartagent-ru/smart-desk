import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bridgeStage, openDb } from '../src/storage/db.js'
import { allChatSortMetrics, chatSortMetrics, createChat, markRead, roundHumanScore } from '../src/storage/history.js'
import {
  HUMAN_SCORE_THRESHOLD,
  selectSmartSortChats,
  type SmartSortChatLike
} from '../src/ui/smart-sort.js'

type TestChat = SmartSortChatLike & {
  title: string
  folder?: string | null
  progress?: { action: string } | null
  liveStatus?: { state?: string; delegates?: number } | null
}

const isRunning = (chat: TestChat) => Boolean(chat.progress) || chat.liveStatus?.state === 'running'

const chat = (id: string, title: string, overrides: Partial<TestChat> = {}): TestChat => ({
  id,
  title,
  archived: false,
  updatedAt: 1000,
  question_count: 0,
  unread_count: 0,
  unread: false,
  approvals: [],
  folder: null,
  oldestQuestionAt: null,
  lastTurnByHuman: false,
  lastHumanAt: null,
  humanScore: 0,
  progress: null,
  liveStatus: undefined,
  ...overrides
})

test('smart sort produces flat prioritized list ignoring folders and excluding archived chats', () => {
  const chats: TestChat[] = [
    chat('arch', 'Архивный с вопросом', { archived: true, question_count: 3, oldestQuestionAt: 100 }),
    chat('calm-z', 'Яндекс Мониторинг', { folder: 'fav', humanScore: 0 }),
    chat('calm-a', 'Алерт БД', { folder: 'ops', humanScore: 0.02 }),
    chat('calm-latin', 'Alpha Bot', { folder: null, humanScore: 0 }),
    chat('calm-human-low', 'Редкий проект', { folder: 'work', humanScore: 0.4, lastHumanAt: 2000 }),
    chat('calm-human-high', 'Основной проект', { folder: 'work', humanScore: 3.5, lastHumanAt: 4000 }),
    chat('work-auto', 'Ночной бот', { folder: 'ops', progress: { action: 'Sync' }, lastTurnByHuman: false, updatedAt: 9999 }),
    chat('work-human', 'Деплой релиза', { folder: 'fav', progress: { action: 'Deploy' }, lastTurnByHuman: true, updatedAt: 3000 }),
    chat('unread-auto', 'Служба бэкапов', { folder: 'ops', unread_count: 2, lastTurnByHuman: false, humanScore: 0, updatedAt: 9000 }),
    chat('unread-human', 'Дизайн ревью', { folder: 'work', unread_count: 1, lastTurnByHuman: true, humanScore: 1.2, updatedAt: 4000 }),
    chat('q-new', 'Свежий вопрос', { folder: 'work', question_count: 1, oldestQuestionAt: 5000, updatedAt: 5000 }),
    chat('q-old', 'Давний вопрос', { folder: 'ops', question_count: 1, oldestQuestionAt: 1000, updatedAt: 6000 })
  ]

  const result = selectSmartSortChats(chats, isRunning)

  assert.deepEqual(
    result.entries.map(c => c.id),
    [
      // 1. Need reply (longest waiting first)
      'q-old',
      'q-new',
      // 2. Unread (human participation first, then rest)
      'unread-human',
      'unread-auto',
      // 3. Working (human-initiated above autonomous)
      'work-human',
      'work-auto',
      // 4. Calm with humanScore > threshold (DESC)
      'calm-human-high',
      'calm-human-low',
      // 5. Calm with humanScore <= threshold (alphabetical ru: A-Z / А-Я)
      'calm-a',
      'calm-z',
      'calm-latin'
    ]
  )

  assert.equal(result.needReplyCount, 2)
  assert.equal(result.unreadCount, 2)
  assert.equal(result.workingCount, 2)
  assert.equal(result.calmCount, 5)
  assert.deepEqual(
    result.groups.map(g => ({ tier: g.tier, label: g.label, count: g.entries.length })),
    [
      { tier: 'need_reply', label: 'Ждут ответа', count: 2 },
      { tier: 'unread', label: 'Непрочитанные', count: 2 },
      { tier: 'working', label: 'В работе', count: 2 },
      { tier: 'calm', label: 'Остальные', count: 5 }
    ]
  )
})

test('smart sort alphabetical calm tier sorts Russian and Latin titles cleanly', () => {
  const chats = [
    chat('c1', 'Яблоко', { humanScore: 0 }),
    chat('c2', 'Арбуз', { humanScore: 0 }),
    chat('c3', 'Банан', { humanScore: HUMAN_SCORE_THRESHOLD }), // <= threshold -> alphabetical
    chat('c4', 'Zebra', { humanScore: 0 }),
    chat('c5', 'Alpha', { humanScore: 0 })
  ]
  const result = selectSmartSortChats(chats, isRunning)
  assert.deepEqual(result.entries.map(c => c.title), ['Арбуз', 'Банан', 'Яблоко', 'Alpha', 'Zebra'])
})

test('SQLite allChatSortMetrics computes oldestQuestionAt, lastTurnByHuman, lastHumanAt, and decaying humanScore', () => {
  const db = openDb(':memory:')
  const DAY = 86_400_000
  const now = 1_800_000_000_000

  try {
    const cQuestions = createChat(db, { id: 'chat-q', title: 'Questions', owner: 'ceo', profileId: 'default' })
    const cRareBoost = createChat(db, { id: 'chat-rare', title: 'Rare Chat', owner: 'ceo', profileId: 'default' })
    const cDecayed = createChat(db, { id: 'chat-old', title: 'Old Chat', owner: 'ceo', profileId: 'default' })
    const cBot = createChat(db, { id: 'chat-bot', title: 'Monitor Bot', owner: 'ceo', profileId: 'default' })

    const insert = db.prepare(
      'INSERT INTO messages(id,chat_id,role,text,created_at,sender_kind,sender_label,bridge_staging) VALUES (?,?,?,?,?,?,?,?)'
    )

    // chat-q: old answered question -> human reply -> two new unanswered questions + script ping
    insert.run('q0', cQuestions.id, 'assistant', '❓ Нужен ваш ответ: старый', now - 5 * DAY, 'agent', 'Агент', 0)
    insert.run('h0', cQuestions.id, 'user', 'Ответил давно', now - 4 * DAY, 'human', 'CEO', 0)
    insert.run('q1', cQuestions.id, 'assistant', '❓ Нужен ваш ответ: первый новый', now - 3600_000, 'agent', 'Агент', 0)
    insert.run('q2', cQuestions.id, 'assistant', '❓ Нужен ваш ответ: второй новый', now - 600_000, 'agent', 'Агент', 0)
    insert.run('s1', cQuestions.id, 'user', 'cron check', now - 300_000, 'script', 'Скрипт', 0)
    // Hidden bridge staging message must be ignored
    insert.run('h-hidden', cQuestions.id, 'user', 'staged', now - 100_000, 'human', 'CEO', bridgeStage.hidden)

    // chat-rare: 1 fresh human message right now -> score = 1.0
    insert.run('r1', cRareBoost.id, 'user', 'Привет, проверь задачу', now, 'human', 'CEO', 0)

    // chat-old: human messages 3 days ago (weight 0.5) and 6 days ago (weight 0.25) and 35 days ago (outside 30d window -> 0)
    insert.run('o1', cDecayed.id, 'user', 'Очень давно', now - 35 * DAY, 'human', 'CEO', 0)
    insert.run('o2', cDecayed.id, 'user', '6 дней назад', now - 6 * DAY, 'human', 'CEO', 0)
    insert.run('o3', cDecayed.id, 'user', '3 дня назад', now - 3 * DAY, 'human', 'CEO', 0)

    // chat-bot: only script messages
    insert.run('b1', cBot.id, 'user', 'healthcheck 1', now - 60_000, 'script', 'Cron', 0)
    insert.run('b2', cBot.id, 'assistant', 'OK', now - 50_000, 'agent', 'Агент', 0)

    const metrics = allChatSortMetrics(db, [cQuestions.id, cRareBoost.id, cDecayed.id, cBot.id], now)

    const mq = metrics.get(cQuestions.id)!
    assert.equal(mq.oldestQuestionAt, now - 3600_000)
    assert.equal(mq.lastTurnByHuman, false) // last user message was script
    assert.equal(mq.lastHumanAt, now - 4 * DAY)
    assert.equal(
      mq.humanScore,
      roundHumanScore(Math.pow(2, -4 / 1.5) + 3.0 * Math.pow(2, -96 / 12) + 0.6)
    )

    const mr = metrics.get(cRareBoost.id)!
    assert.equal(mr.oldestQuestionAt, null)
    assert.equal(mr.lastTurnByHuman, true)
    assert.equal(mr.lastHumanAt, now)
    assert.equal(mr.humanScore, 4.6) // 1.0 session + 3.0 recency + 0.6 habit

    const mo = metrics.get(cDecayed.id)!
    assert.equal(mo.oldestQuestionAt, null)
    assert.equal(mo.lastTurnByHuman, true)
    assert.equal(mo.lastHumanAt, now - 3 * DAY)
    assert.equal(
      mo.humanScore,
      roundHumanScore(Math.pow(2, -6 / 1.5) + Math.pow(2, -3 / 1.5) + 3.0 * Math.pow(2, -72 / 12) + 1.2)
    )

    const mb = metrics.get(cBot.id)!
    assert.equal(mb.oldestQuestionAt, null)
    assert.equal(mb.lastTurnByHuman, false)
    assert.equal(mb.lastHumanAt, null)
    assert.equal(mb.humanScore, 0)

    // Fresh message in rare chat lifts it above older active chat
    const sortedNow = selectSmartSortChats(
      [
        chat(cDecayed.id, cDecayed.title, mo),
        chat(cRareBoost.id, cRareBoost.title, mr),
        chat(cBot.id, cBot.title, mb)
      ],
      isRunning
    )
    assert.deepEqual(sortedNow.entries.map(c => c.id), [cRareBoost.id, cDecayed.id, cBot.id])

    // 15 days later with no new messages: rare chat decays past 14d window -> 0 <= 0.05 -> falls to alphabetical
    const future = now + 15 * DAY
    const rareDecayed = chatSortMetrics(db, cRareBoost.id, future)
    assert.equal(rareDecayed.humanScore, 0)
    assert.ok(rareDecayed.humanScore <= HUMAN_SCORE_THRESHOLD)

    const sortedLater = selectSmartSortChats(
      [
        chat(cRareBoost.id, 'Rare Chat', rareDecayed),
        chat(cBot.id, 'Alpha Bot', chatSortMetrics(db, cBot.id, future))
      ],
      isRunning
    )
    assert.deepEqual(sortedLater.entries.map(c => c.id), [cBot.id, cRareBoost.id])

    // Human reply clears oldestQuestionAt and flips lastTurnByHuman to true
    insert.run('h-reply-now', cQuestions.id, 'user', 'Ответил сейчас', now + 1000, 'human', 'CEO', 0)
    const mqAfter = chatSortMetrics(db, cQuestions.id, now + 1000)
    assert.equal(mqAfter.oldestQuestionAt, null)
    assert.equal(mqAfter.lastTurnByHuman, true)
    assert.equal(mqAfter.lastHumanAt, now + 1000)
  } finally {
    db.close()
  }
})

test('Frecency: 50-message burst 3 days ago does NOT beat 2 messages today', () => {
  const db = openDb(':memory:')
  const DAY = 86_400_000
  // Align to exact hour boundary so all 50 burst messages fall into a single 1-hour bucket
  const now = Math.floor(1_800_000_000_000 / 3_600_000) * 3_600_000

  try {
    const cBurst = createChat(db, { id: 'chat-burst', title: 'Сеть', owner: 'ceo', profileId: 'default' })
    const cToday = createChat(db, { id: 'chat-today', title: 'Сегодняшний', owner: 'ceo', profileId: 'default' })
    const insert = db.prepare(
      'INSERT INTO messages(id,chat_id,role,text,created_at,sender_kind,sender_label,bridge_staging) VALUES (?,?,?,?,?,?,?,?)'
    )

    const burstBase = now - 3 * DAY
    for (let i = 0; i < 50; i++) {
      insert.run(`burst-${i}`, cBurst.id, 'user', `реплика ${i}`, burstBase + i * 30_000, 'human', 'CEO', 0)
    }

    insert.run('today-1', cToday.id, 'user', 'Первое сообщение сегодня', now - 120_000, 'human', 'CEO', 0)
    insert.run('today-2', cToday.id, 'user', 'Второе сообщение сегодня', now, 'human', 'CEO', 0)

    const metrics = allChatSortMetrics(db, [cBurst.id, cToday.id], now, 'ceo')
    const mBurst = metrics.get(cBurst.id)!
    const mToday = metrics.get(cToday.id)!

    assert.ok(mToday.humanScore > mBurst.humanScore, `expected today (${mToday.humanScore}) > burst (${mBurst.humanScore})`)

    const sorted = selectSmartSortChats(
      [
        chat(cBurst.id, cBurst.title, mBurst),
        chat(cToday.id, cToday.title, mToday)
      ],
      isRunning
    )
    assert.deepEqual(sorted.entries.map(c => c.id), [cToday.id, cBurst.id])
  } finally {
    db.close()
  }
})

test('Frecency: regular chat across 5 distinct days in a week beats a single-day burst', () => {
  const db = openDb(':memory:')
  const DAY = 86_400_000
  const now = Math.floor(1_800_000_000_000 / DAY) * DAY + 12 * 3_600_000

  try {
    const cHabit = createChat(db, { id: 'chat-habit', title: 'Регулярный', owner: 'ceo', profileId: 'default' })
    const cSpike = createChat(db, { id: 'chat-spike', title: 'Разовый всплеск', owner: 'ceo', profileId: 'default' })
    const insert = db.prepare(
      'INSERT INTO messages(id,chat_id,role,text,created_at,sender_kind,sender_label,bridge_staging) VALUES (?,?,?,?,?,?,?,?)'
    )

    // 1 message on each of 5 different UTC+3 calendar days in the last 7 days (most recent 2 days ago)
    for (let dayOffset = 2; dayOffset <= 6; dayOffset++) {
      insert.run(`habit-${dayOffset}`, cHabit.id, 'user', `день -${dayOffset}`, now - dayOffset * DAY, 'human', 'CEO', 0)
    }

    // 30 messages in a single 1-hour burst at the same recency (2 days ago)
    const spikeBase = now - 2 * DAY
    for (let i = 0; i < 30; i++) {
      insert.run(`spike-${i}`, cSpike.id, 'user', `всплеск ${i}`, spikeBase + i * 30_000, 'human', 'CEO', 0)
    }

    const metrics = allChatSortMetrics(db, [cHabit.id, cSpike.id], now, 'ceo')
    const mHabit = metrics.get(cHabit.id)!
    const mSpike = metrics.get(cSpike.id)!

    assert.ok(mHabit.humanScore > mSpike.humanScore, `expected habit (${mHabit.humanScore}) > spike (${mSpike.humanScore})`)

    const sorted = selectSmartSortChats(
      [
        chat(cSpike.id, cSpike.title, mSpike),
        chat(cHabit.id, cHabit.title, mHabit)
      ],
      isRunning
    )
    assert.deepEqual(sorted.entries.map(c => c.id), [cHabit.id, cSpike.id])
  } finally {
    db.close()
  }
})

test('Frecency: markRead boosts opened chat per user with 5-minute click_score cooldown', () => {
  const db = openDb(':memory:')
  const MIN = 60_000
  const HOUR = 3_600_000
  const now = 1_800_000_000_000

  try {
    const cOpened = createChat(db, { id: 'chat-opened', title: 'Открываемый', owner: 'ceo', profileId: 'default' })
    const cQuiet = createChat(db, { id: 'chat-quiet', title: 'Абсолютно тихий', owner: 'ceo', profileId: 'default' })

    // First open at now: click_score becomes 1, seen_at = now
    const first = markRead(db, 'ceo', cOpened.id, now)
    assert.equal(first.clickScore, 1)
    assert.equal(first.clickAt, now)
    assert.equal(first.seenAt, now)

    const atFirst = allChatSortMetrics(db, [cOpened.id, cQuiet.id], now, 'ceo')
    assert.equal(atFirst.get(cOpened.id)!.humanScore, 1.6) // 1.2 seen + 0.4 * 1 click
    assert.equal(atFirst.get(cQuiet.id)!.humanScore, 0)

    // Personal per user: another user does not receive ceo's click/seen boost
    const forOther = chatSortMetrics(db, cOpened.id, now, 'other-user')
    assert.equal(forOther.humanScore, 0)

    // Repeated opens within 5 minutes (e.g., F5 reloads) must NOT inflate click_score
    const reload1 = markRead(db, 'ceo', cOpened.id, now + 1 * MIN)
    const reload2 = markRead(db, 'ceo', cOpened.id, now + 4 * MIN)
    assert.equal(reload1.clickScore, 1)
    assert.equal(reload1.clickAt, now)
    assert.equal(reload2.clickScore, 1)
    assert.equal(reload2.clickAt, now)

    // Opening again after >= 5 minutes increments decayed click_score
    const afterCooldownAt = now + 5 * MIN
    const second = markRead(db, 'ceo', cOpened.id, afterCooldownAt)
    assert.equal(second.clickAt, afterCooldownAt)
    assert.ok(second.clickScore > 1.99 && second.clickScore <= 2, `expected ~2, got ${second.clickScore}`)

    const atSecond = chatSortMetrics(db, cOpened.id, afterCooldownAt, 'ceo')
    assert.ok(atSecond.humanScore > 1.6, `expected boost > 1.6 after 2nd valid click, got ${atSecond.humanScore}`)

    // Opened quiet chat is gently lifted above untouched alphabetically earlier chat
    const sorted = selectSmartSortChats(
      [
        chat(cQuiet.id, cQuiet.title, chatSortMetrics(db, cQuiet.id, afterCooldownAt, 'ceo')),
        chat(cOpened.id, cOpened.title, atSecond)
      ],
      isRunning
    )
    assert.deepEqual(sorted.entries.map(c => c.id), [cOpened.id, cQuiet.id])

    // Seen boost decays with 6h half-life; click_score decays with 3d half-life
    const later = afterCooldownAt + 24 * HOUR
    const decayed = chatSortMetrics(db, cOpened.id, later, 'ceo')
    assert.ok(decayed.humanScore < atSecond.humanScore && decayed.humanScore > 0)
  } finally {
    db.close()
  }
})

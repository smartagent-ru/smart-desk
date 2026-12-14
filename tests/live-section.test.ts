import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isQuestionMessage } from '../src/shared/protocol.js'
import { openDb } from '../src/storage/db.js'
import { createChat, messageCounts } from '../src/storage/history.js'
import {
  applyIncomingMessageToChats,
  matchesRunningFilter,
  needReplyCountMap,
  selectLiveSectionChats,
  shouldAutoExpandLiveSection,
  type LiveSectionChatLike
} from '../src/ui/live-section.js'

type TestChat = LiveSectionChatLike & {
  unread_count?: number
  preview?: string
  progress?: { action: string } | null
  liveStatus?: { state?: string; delegates?: number } | null
}

const isRunning = (chat: TestChat) => Boolean(chat.progress) || chat.liveStatus?.state === 'running'

const chat = (id: string, overrides: Partial<TestChat> = {}): TestChat => ({
  id,
  archived: false,
  updatedAt: 1000,
  question_count: 0,
  approvals: [],
  unread_count: 0,
  progress: null,
  liveStatus: undefined,
  ...overrides
})

test('empty chat list returns empty selection and zero counts', () => {
  const result = selectLiveSectionChats<TestChat>([], isRunning)
  assert.deepEqual(result, { entries: [], needReplyCount: 0, workingCount: 0 })
})

test('archived chats are excluded even with questions, approvals, progress or delegates', () => {
  const chats = [
    chat('arch-question', { archived: true, question_count: 2 }),
    chat('arch-approval', { archived: true, approvals: [{ id: 'a1' }] }),
    chat('arch-running', { archived: true, progress: { action: 'Running' } }),
    chat('arch-delegates', { archived: true, liveStatus: { state: 'idle', delegates: 2 } })
  ]
  const result = selectLiveSectionChats(chats, isRunning)
  assert.deepEqual(result, { entries: [], needReplyCount: 0, workingCount: 0 })
})

test('chats needing reply (question_count or approvals) appear above working chats', () => {
  const chats = [
    chat('work-new', { updatedAt: 5000, progress: { action: 'Building' } }),
    chat('question-old', { updatedAt: 1000, question_count: 1 }),
    chat('approval-mid', { updatedAt: 2000, approvals: [{ id: 'ap1' }] })
  ]
  const result = selectLiveSectionChats(chats, isRunning)
  assert.deepEqual(result.entries.map(c => c.id), ['approval-mid', 'question-old', 'work-new'])
  assert.equal(result.needReplyCount, 2)
  assert.equal(result.workingCount, 1)
})

test('idle chats needing reply appear above still-running chats needing reply', () => {
  const chats = [
    chat('running-question-newest', { updatedAt: 9000, question_count: 1, progress: { action: 'Thinking' } }),
    chat('idle-question-older', { updatedAt: 2000, question_count: 1 }),
    chat('running-approval', { updatedAt: 8000, approvals: [{ id: 'ap1' }], liveStatus: { state: 'running' } }),
    chat('idle-approval-newer', { updatedAt: 3000, approvals: [{ id: 'ap2' }] }),
    chat('working-only', { updatedAt: 9999, progress: { action: 'Testing' } })
  ]
  const result = selectLiveSectionChats(chats, isRunning)
  assert.deepEqual(
    result.entries.map(c => c.id),
    ['idle-approval-newer', 'idle-question-older', 'running-question-newest', 'running-approval', 'working-only']
  )
  assert.equal(result.needReplyCount, 4)
  assert.equal(result.workingCount, 1)
})

test('sorts by updatedAt descending within tiers with id tie-breaker', () => {
  const chats = [
    chat('q-b', { updatedAt: 2000, question_count: 1 }),
    chat('q-a', { updatedAt: 2000, question_count: 1 }),
    chat('q-c', { updatedAt: 3000, question_count: 1 }),
    chat('w-b', { updatedAt: 4000, progress: { action: 'Work' } }),
    chat('w-a', { updatedAt: 4000, progress: { action: 'Work' } }),
    chat('w-c', { updatedAt: 5000, progress: { action: 'Work' } })
  ]
  const result = selectLiveSectionChats(chats, isRunning)
  assert.deepEqual(result.entries.map(c => c.id), ['q-c', 'q-a', 'q-b', 'w-c', 'w-a', 'w-b'])
  assert.equal(result.needReplyCount, 3)
  assert.equal(result.workingCount, 3)
})

test('chats with active delegates are included in working tier', () => {
  const chats = [
    chat('with-delegates', { updatedAt: 3000, liveStatus: { state: 'idle', delegates: 2 } }),
    chat('zero-delegates', { updatedAt: 4000, liveStatus: { state: 'idle', delegates: 0 } }),
    chat('running-direct', { updatedAt: 2000, liveStatus: { state: 'running', delegates: 0 } })
  ]
  const result = selectLiveSectionChats(chats, isRunning)
  assert.deepEqual(result.entries.map(c => c.id), ['with-delegates', 'running-direct'])
  assert.equal(result.needReplyCount, 0)
  assert.equal(result.workingCount, 2)
})

test('idle chats without questions/approvals/delegates (even with unread_count) are excluded and disappear after finishing', () => {
  const runningChat = chat('task-1', { updatedAt: 5000, unread_count: 3, progress: { action: 'Running' } })
  const unreadOnlyChat = chat('unread-only', { updatedAt: 6000, unread_count: 5 })

  const duringRun = selectLiveSectionChats([runningChat, unreadOnlyChat], isRunning)
  assert.deepEqual(duringRun.entries.map(c => c.id), ['task-1'])
  assert.equal(duringRun.workingCount, 1)

  const finishedChat = chat('task-1', { updatedAt: 5500, unread_count: 4, progress: null, liveStatus: { state: 'idle', delegates: 0 } })
  const afterRun = selectLiveSectionChats([finishedChat, unreadOnlyChat], isRunning)
  assert.deepEqual(afterRun, { entries: [], needReplyCount: 0, workingCount: 0 })
})

test('running filter keeps idle chats needing reply (question_count or approvals) visible for live section', () => {
  const chats = [
    chat('idle-question', { updatedAt: 1000, question_count: 1 }),
    chat('idle-approval', { updatedAt: 2000, approvals: [{ id: 'ap1' }] }),
    chat('working', { updatedAt: 5000, progress: { action: 'Running' } }),
    chat('with-delegates', { updatedAt: 4000, liveStatus: { state: 'idle', delegates: 1 } }),
    chat('idle-plain', { updatedAt: 6000, unread_count: 2 })
  ]
  const filtered = chats.filter(entry => matchesRunningFilter(entry, isRunning))
  assert.deepEqual(filtered.map(c => c.id), ['idle-question', 'idle-approval', 'working', 'with-delegates'])

  const live = selectLiveSectionChats(filtered, isRunning)
  assert.deepEqual(live.entries.map(c => c.id), ['idle-approval', 'idle-question', 'working', 'with-delegates'])
  assert.equal(live.needReplyCount, 2)
  assert.equal(live.workingCount, 2)
})

test('incoming WS question message immediately promotes chat to top of live section without reload', () => {
  const seen = new Set<string>()
  const initial = [
    chat('working-1', { updatedAt: 9000, progress: { action: 'Building' }, preview: 'Building…' }),
    chat('idle-chat', { updatedAt: 1000, preview: 'Готово' })
  ]

  const updated = applyIncomingMessageToChats(
    initial,
    'idle-chat',
    {
      id: 'msg-q1',
      role: 'assistant',
      text: 'Проверил сервис.\n\n❓ **Нужен ваш ответ:** перезапускать сейчас?',
      createdAt: 9500
    },
    seen
  )

  const live = selectLiveSectionChats(updated, isRunning)
  assert.deepEqual(live.entries.map(c => c.id), ['idle-chat', 'working-1'])
  assert.equal(live.entries[0].question_count, 1)
  assert.equal(live.needReplyCount, 1)
  assert.equal(live.workingCount, 1)

  // Duplicate WS delivery of the same message ID must not double-increment question_count
  const deduped = applyIncomingMessageToChats(
    updated,
    'idle-chat',
    {
      id: 'msg-q1',
      role: 'assistant',
      text: 'Проверил сервис.\n\n❓ **Нужен ваш ответ:** перезапускать сейчас?',
      createdAt: 9500
    },
    seen
  )
  assert.equal(deduped.find(c => c.id === 'idle-chat')?.question_count, 1)

  // Script/system user message must not clear pending question_count
  const afterScript = applyIncomingMessageToChats(
    deduped,
    'idle-chat',
    { id: 'msg-script', role: 'user', text: 'cron ping', createdAt: 9600, senderKind: 'script' },
    seen
  )
  assert.equal(afterScript.find(c => c.id === 'idle-chat')?.question_count, 1)

  // Human reply immediately clears question_count
  const afterHuman = applyIncomingMessageToChats(
    afterScript,
    'idle-chat',
    { id: 'msg-human', role: 'user', text: 'Да, перезапускай', createdAt: 9700, senderKind: 'human' },
    seen
  )
  assert.equal(afterHuman.find(c => c.id === 'idle-chat')?.question_count, 0)
  assert.deepEqual(selectLiveSectionChats(afterHuman, isRunning).entries.map(c => c.id), ['working-1'])
})

test('live section auto-expands when a new question or approval arrives', () => {
  const initial = [chat('c1', { question_count: 0 })]
  const prevEmpty = needReplyCountMap([])
  assert.equal(shouldAutoExpandLiveSection(prevEmpty, initial), false)

  const withFirstQuestion = [chat('c1', { question_count: 1 })]
  assert.equal(shouldAutoExpandLiveSection(prevEmpty, withFirstQuestion), true)

  const prevWithOne = needReplyCountMap(withFirstQuestion)
  assert.equal(shouldAutoExpandLiveSection(prevWithOne, withFirstQuestion), false)

  const withSecondQuestion = [chat('c1', { question_count: 2 })]
  assert.equal(shouldAutoExpandLiveSection(prevWithOne, withSecondQuestion), true)

  const withApproval = [chat('c1', { question_count: 1 }), chat('c2', { approvals: [{ id: 'a1' }] })]
  assert.equal(shouldAutoExpandLiveSection(prevWithOne, withApproval), true)
})

test('robust needs_answer recognition matches formatted and multi-paragraph questions without false positives', () => {
  const shouldMatch = [
    '❓ Нужен ваш ответ:\nВыберите вариант',
    '  \t❓ Нужен ваш ответ: подтверждаете?',
    '**❓ Нужен ваш ответ:** запускать деплой?',
    '❓ **Нужен ваш ответ:** какой номер указать?',
    '### ❓ Нужен ваш ответ:\nПодтвердите бюджет',
    'Перезапустил сервис, проверил логи.\n❓ Нужен ваш ответ:\nНужен QR-код?',
    'Контекст задачи готов.\n\n❓ Нужен ваш ответ — публиковать сейчас?'
  ]
  const shouldNotMatch = [
    'Используйте формат `❓ Нужен ваш ответ:` для эскалации.',
    'Правило: если агент пишет ❓ Нужен ваш ответ: в начале строки, чат поднимается.',
    '> ❓ Нужен ваш ответ: цитата из прошлого сообщения',
    'Обычный статус без вопроса.'
  ]

  for (const text of shouldMatch) {
    assert.equal(isQuestionMessage('assistant', text), true, `Expected match: ${text}`)
    assert.equal(isQuestionMessage('user', text), false, `User message must not match: ${text}`)
  }
  for (const text of shouldNotMatch) {
    assert.equal(isQuestionMessage('assistant', text), false, `Expected no match: ${text}`)
  }

  // Verify SQLite virtual generated column needs_answer + messageCounts match the exact same cases
  const db = openDb(':memory:')
  try {
    const created = createChat(db, { title: 'Synth Q', owner: 'ceo', profileId: 'default' })
    const insert = db.prepare(
      'INSERT INTO messages(id,chat_id,role,text,created_at,sender_kind,sender_label) VALUES (?,?,?,?,?,?,?)'
    )
    let idx = 0
    for (const text of shouldMatch) {
      idx++
      insert.run(`m-yes-${idx}`, created.id, 'assistant', text, 1000 + idx, 'agent', 'Агент')
    }
    for (const text of shouldNotMatch) {
      idx++
      insert.run(`m-no-${idx}`, created.id, 'assistant', text, 2000 + idx, 'agent', 'Агент')
    }
    insert.run('m-user-fake', created.id, 'user', '❓ Нужен ваш ответ: от скрипта', 3000, 'script', 'Скрипт')

    const rows = db.prepare('SELECT id, needs_answer FROM messages WHERE chat_id=? ORDER BY row_id').all(created.id) as {
      id: string
      needs_answer: number
    }[]
    for (const row of rows) {
      if (row.id.startsWith('m-yes-')) assert.equal(row.needs_answer, 1, `SQLite should match ${row.id}`)
      else assert.equal(row.needs_answer, 0, `SQLite should not match ${row.id}`)
    }

    const countsBeforeReply = messageCounts(db, created.id, 0)
    assert.equal(countsBeforeReply.question_count, shouldMatch.length)

    // Human reply clears pending question_count
    insert.run('m-human-reply', created.id, 'user', 'Подтверждаю', 4000, 'human', 'CEO')
    const countsAfterReply = messageCounts(db, created.id, 0)
    assert.equal(countsAfterReply.question_count, 0)
  } finally {
    db.close()
  }
})

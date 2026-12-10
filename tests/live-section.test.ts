import assert from 'node:assert/strict'
import { test } from 'node:test'
import { selectLiveSectionChats, type LiveSectionChatLike } from '../src/ui/live-section.js'

type TestChat = LiveSectionChatLike & {
  unread_count?: number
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

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detectNotificationSound, type NotifyChatLike } from '../src/ui/notify-sound.js'

const chat = (id: string, unread_count = 0, question_count = 0): NotifyChatLike => ({
  id,
  unread_count,
  question_count
})

test('first load with empty prevChats never plays a sound', () => {
  const next = [chat('a', 3, 2), chat('b', 1, 0)]
  assert.equal(detectNotificationSound([], next, 'a', true), null)
  assert.equal(detectNotificationSound([], next, 'a', false), null)
})

test('unread_count growth in another chat returns message', () => {
  const prev = [chat('a', 0, 0), chat('b', 1, 0)]
  const next = [chat('a', 0, 0), chat('b', 2, 0)]
  assert.equal(detectNotificationSound(prev, next, 'a', true), 'message')
})

test('question_count growth returns question and takes priority over message', () => {
  const prev = [chat('a', 0, 0), chat('b', 1, 0), chat('c', 0, 0)]
  const next = [chat('a', 0, 0), chat('b', 2, 0), chat('c', 1, 1)]
  assert.equal(detectNotificationSound(prev, next, 'a', true), 'question')

  // Also when unread_count grows on the same chat alongside question_count
  const sameChatNext = [chat('a', 0, 0), chat('b', 2, 1), chat('c', 0, 0)]
  assert.equal(detectNotificationSound(prev, sameChatNext, 'a', true), 'question')
})

test('growth in active chat while tab is visible returns null', () => {
  const prev = [chat('a', 0, 0), chat('b', 0, 0)]
  assert.equal(detectNotificationSound(prev, [chat('a', 2, 0), chat('b', 0, 0)], 'a', true), null)
  assert.equal(detectNotificationSound(prev, [chat('a', 2, 1), chat('b', 0, 0)], 'a', true), null)
})

test('growth in active chat while tab is hidden returns message or question', () => {
  const prev = [chat('a', 0, 0), chat('b', 0, 0)]
  assert.equal(detectNotificationSound(prev, [chat('a', 1, 0), chat('b', 0, 0)], 'a', false), 'message')
  assert.equal(detectNotificationSound(prev, [chat('a', 1, 1), chat('b', 0, 0)], 'a', false), 'question')
})

test('brand new chat appearing after initial load triggers sound according to counts', () => {
  const prev = [chat('a', 0, 0)]
  assert.equal(detectNotificationSound(prev, [chat('a', 0, 0), chat('b', 1, 0)], 'a', true), 'message')
  assert.equal(detectNotificationSound(prev, [chat('a', 0, 0), chat('b', 1, 1)], 'a', true), 'question')
  assert.equal(detectNotificationSound(prev, [chat('a', 0, 0), chat('b', 0, 0)], 'a', true), null)
})

test('unchanged or decreased counts return null', () => {
  const prev = [chat('a', 2, 1), chat('b', 3, 2)]
  const next = [chat('a', 0, 0), chat('b', 2, 1)]
  assert.equal(detectNotificationSound(prev, next, 'a', false), null)
})

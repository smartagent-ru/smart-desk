import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChatSummary, Folder, HistoryMessage, HistoryPage } from '../src/shared/protocol.js'
import {
  clearOfflineCache,
  createMemoryBackend,
  createOfflineCache,
  loadChatList,
  loadChatPage,
  MAX_CACHED_CHATS,
  MAX_CACHED_MESSAGES,
  resolveFeedState,
  saveChatList,
  saveChatPage,
  selectEvictionKeys,
  trimHistoryPage,
  type OfflineCacheBackend
} from '../src/ui/offline-cache.js'

function makeMessage(seq: number): HistoryMessage {
  return {
    id: `m-${seq}`,
    seq,
    role: seq % 2 === 0 ? 'assistant' : 'user',
    senderKind: seq % 2 === 0 ? 'agent' : 'human',
    text: `Message ${seq}`,
    createdAt: 1_700_000_000_000 + seq * 1000,
    quote: null,
    attachments: []
  }
}

function makePage(count: number, overrides: Partial<HistoryPage> = {}): HistoryPage {
  const messages = Array.from({ length: count }, (_, idx) => makeMessage(idx + 1))
  return {
    messages,
    cursor: count > 0 ? 'cur-older' : null,
    nextCursor: null,
    total: count + 10,
    afterCount: 0,
    seenSeq: count,
    ...overrides
  }
}

function makeChat(id: string): ChatSummary {
  return {
    id,
    title: `Chat ${id}`,
    profileId: 'default',
    profileLabel: 'Default',
    model: 'test-model',
    effort: null,
    actualModel: 'test-model',
    updatedAt: 1_700_000_000_000,
    preview: 'Hello',
    progress: null,
    usage: null,
    activeGoal: false,
    unread: false,
    pinned: false,
    sleeping: false,
    processState: 'warm',
    driver: 'claude',
    approvals: [],
    folder: null,
    sortOrder: 0,
    pinned_at: null,
    archived: false,
    unread_count: 0,
    question_count: 0,
    routerLocked: false,
    bridgeAvailable: false,
    bridgeEnabled: false,
    owner: true,
    canManage: true,
    canPauseGoal: true,
    images: true
  }
}

test('trimHistoryPage keeps at most 60 latest messages and preserves metadata', () => {
  const big = makePage(85, { cursor: 'c-1', nextCursor: null, total: 200, seenSeq: 80, anchorId: 'm-80' })
  const trimmed = trimHistoryPage(big)
  assert.equal(trimmed.messages.length, MAX_CACHED_MESSAGES)
  assert.equal(trimmed.messages[0].seq, 26)
  assert.equal(trimmed.messages[trimmed.messages.length - 1].seq, 85)
  assert.equal(trimmed.cursor, 'c-1')
  assert.equal(trimmed.total, 200)
  assert.equal(trimmed.seenSeq, 80)
  assert.equal(trimmed.anchorId, 'm-80')

  const small = makePage(12)
  const kept = trimHistoryPage(small)
  assert.equal(kept.messages.length, 12)
  assert.notEqual(kept.messages, small.messages)
})

test('selectEvictionKeys evicts oldest entries by cachedAt above maxChats', () => {
  const entries = [
    { key: 'u:c3', cachedAt: 300 },
    { key: 'u:c1', cachedAt: 100 },
    { key: 'u:c4', cachedAt: 400 },
    { key: 'u:c2', cachedAt: 200 }
  ]
  assert.deepEqual(selectEvictionKeys(entries, 4), [])
  assert.deepEqual(selectEvictionKeys(entries, 2), ['u:c1', 'u:c2'])
})

test('offline cache enforces 50-chat limit by cachedAt and trims messages to 60', async () => {
  let clock = 1000
  const cache = createOfflineCache(createMemoryBackend(), { now: () => ++clock })

  for (let i = 1; i <= MAX_CACHED_CHATS + 5; i++) {
    await cache.saveChatPage('user-a', `chat-${i}`, makePage(75))
  }

  for (let i = 1; i <= 5; i++) {
    assert.equal(await cache.loadChatPage('user-a', `chat-${i}`), null)
  }

  const newest = await cache.loadChatPage('user-a', `chat-${MAX_CACHED_CHATS + 5}`)
  assert.ok(newest)
  assert.equal(newest.page.messages.length, MAX_CACHED_MESSAGES)
  assert.equal(newest.page.messages[0].seq, 16)
  assert.equal(newest.page.messages[MAX_CACHED_MESSAGES - 1].seq, 75)
  assert.ok(newest.cachedAt > 1000)
})

test('offline cache isolates pages and lists by userId and clears cleanly', async () => {
  const cache = createOfflineCache(createMemoryBackend(), { now: () => 5000 })
  const foldersA: Folder[] = [{ id: 'f1', name: 'Work', sortOrder: 0 }]
  const foldersB: Folder[] = [{ id: 'f2', name: 'Personal', sortOrder: 0 }]

  await cache.saveChatPage('alice', 'shared-id', makePage(3, { total: 3 }))
  await cache.saveChatPage('bob', 'shared-id', makePage(7, { total: 7 }))
  await cache.saveChatList('alice', [makeChat('c-alice')], foldersA)
  await cache.saveChatList('bob', [makeChat('c-bob')], foldersB)

  const alicePage = await cache.loadChatPage('alice', 'shared-id')
  const bobPage = await cache.loadChatPage('bob', 'shared-id')
  assert.equal(alicePage?.page.messages.length, 3)
  assert.equal(bobPage?.page.messages.length, 7)

  const aliceList = await cache.loadChatList('alice')
  const bobList = await cache.loadChatList('bob')
  assert.deepEqual(aliceList?.chats.map(c => c.id), ['c-alice'])
  assert.deepEqual(aliceList?.folders, foldersA)
  assert.deepEqual(bobList?.chats.map(c => c.id), ['c-bob'])
  assert.deepEqual(bobList?.folders, foldersB)

  await cache.clearOfflineCache('alice')
  assert.equal(await cache.loadChatPage('alice', 'shared-id'), null)
  assert.equal(await cache.loadChatList('alice'), null)
  assert.equal((await cache.loadChatPage('bob', 'shared-id'))?.page.messages.length, 7)
  assert.deepEqual((await cache.loadChatList('bob'))?.chats.map(c => c.id), ['c-bob'])

  await cache.clearOfflineCache()
  assert.equal(await cache.loadChatPage('bob', 'shared-id'), null)
  assert.equal(await cache.loadChatList('bob'), null)
})

test('safe fallback when indexedDB is unavailable or backend throws', async () => {
  assert.equal(typeof globalThis.indexedDB, 'undefined')
  await saveChatPage('u1', 'c1', makePage(5))
  assert.equal(await loadChatPage('u1', 'c1'), null)
  await saveChatList('u1', [makeChat('c1')], [])
  assert.equal(await loadChatList('u1'), null)
  await clearOfflineCache('u1')
  await clearOfflineCache()

  const brokenBackend: OfflineCacheBackend = {
    async putPage() { throw new Error('QuotaExceededError') },
    async getPage() { throw new Error('SecurityError') },
    async listPageMeta() { throw new Error('SecurityError') },
    async deletePages() { throw new Error('SecurityError') },
    async clearPages() { throw new Error('SecurityError') },
    async putList() { throw new Error('QuotaExceededError') },
    async getList() { throw new Error('SecurityError') },
    async deleteList() { throw new Error('SecurityError') },
    async clearLists() { throw new Error('SecurityError') }
  }
  const resilient = createOfflineCache(brokenBackend)
  await resilient.saveChatPage('u1', 'c1', makePage(2))
  assert.equal(await resilient.loadChatPage('u1', 'c1'), null)
  await resilient.saveChatList('u1', [makeChat('c1')], [])
  assert.equal(await resilient.loadChatList('u1'), null)
  await resilient.clearOfflineCache('u1')
})

test('resolveFeedState distinguishes cached-offline, empty-offline, real-empty, loading, messages, and no-chat', () => {
  assert.equal(resolveFeedState({
    hasChat: true,
    loading: false,
    messageCount: 10,
    hasDelta: false,
    historyError: 'Failed to fetch',
    historyFromCache: true
  }), 'cached-offline')

  assert.equal(resolveFeedState({
    hasChat: true,
    loading: false,
    messageCount: 0,
    hasDelta: false,
    historyError: 'Failed to fetch',
    historyFromCache: false
  }), 'empty-offline')

  assert.equal(resolveFeedState({
    hasChat: true,
    loading: false,
    messageCount: 0,
    hasDelta: false,
    historyError: null,
    historyFromCache: false
  }), 'real-empty')

  assert.equal(resolveFeedState({
    hasChat: true,
    loading: true,
    messageCount: 0,
    hasDelta: false,
    historyError: null,
    historyFromCache: false
  }), 'loading')

  assert.equal(resolveFeedState({
    hasChat: true,
    loading: false,
    messageCount: 4,
    hasDelta: false,
    historyError: null,
    historyFromCache: false
  }), 'messages')

  assert.equal(resolveFeedState({
    hasChat: false,
    loading: false,
    messageCount: 0,
    hasDelta: false,
    historyError: null,
    historyFromCache: false
  }), 'no-chat')
})

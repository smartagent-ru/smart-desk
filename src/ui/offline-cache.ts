import type { ChatSummary, Folder, HistoryPage } from '../shared/protocol.js'

export const OFFLINE_CACHE_DB = 'cockpit-lite-offline-cache'
export const OFFLINE_CACHE_VERSION = 1
export const MAX_CACHED_MESSAGES = 60
export const MAX_CACHED_CHATS = 50

const PAGES_STORE = 'pages'
const LISTS_STORE = 'lists'

export type CachedChatPage = {
  page: HistoryPage
  cachedAt: number
}

export type CachedChatList = {
  chats: ChatSummary[]
  folders: Folder[]
  cachedAt: number
}

type StoredPageRecord = {
  key: string
  userId: string
  chatId: string
  page: HistoryPage
  cachedAt: number
}

type StoredListRecord = {
  key: string
  userId: string
  chats: ChatSummary[]
  folders: Folder[]
  cachedAt: number
}

export type OfflineCacheBackend = {
  putPage(record: StoredPageRecord): Promise<void>
  getPage(key: string): Promise<StoredPageRecord | null>
  listPageMeta(): Promise<{ key: string; userId: string; cachedAt: number }[]>
  deletePages(keys: string[]): Promise<void>
  clearPages(): Promise<void>
  putList(record: StoredListRecord): Promise<void>
  getList(key: string): Promise<StoredListRecord | null>
  deleteList(key: string): Promise<void>
  clearLists(): Promise<void>
}

export type FeedStateInput = {
  hasChat: boolean
  loading: boolean
  messageCount: number
  hasDelta: boolean
  historyError: string | null
  historyFromCache: boolean
}

export type FeedState =
  | 'cached-offline'
  | 'messages'
  | 'loading'
  | 'empty-offline'
  | 'real-empty'
  | 'no-chat'

export function pageKey(userId: string, chatId: string): string {
  return `${userId}:${chatId}`
}

export function listKey(userId: string): string {
  return `${userId}:list`
}

export function trimHistoryPage(page: HistoryPage, maxMessages = MAX_CACHED_MESSAGES): HistoryPage {
  const limit = Math.max(0, maxMessages)
  const messages = page.messages.length > limit
    ? page.messages.slice(-limit)
    : [...page.messages]
  return { ...page, messages }
}

export function selectEvictionKeys(
  entries: { key: string; cachedAt: number }[],
  maxChats = MAX_CACHED_CHATS
): string[] {
  const limit = Math.max(0, maxChats)
  if (entries.length <= limit) return []
  const sorted = [...entries].sort((a, b) => a.cachedAt - b.cachedAt || a.key.localeCompare(b.key))
  return sorted.slice(0, entries.length - limit).map(entry => entry.key)
}

export function resolveFeedState(input: FeedStateInput): FeedState {
  const hasContent = input.messageCount > 0 || input.hasDelta
  if (hasContent) {
    return input.historyError ? 'cached-offline' : 'messages'
  }
  if (input.loading) return 'loading'
  if (input.historyError) return 'empty-offline'
  return input.hasChat ? 'real-empty' : 'no-chat'
}

export function createMemoryBackend(): OfflineCacheBackend {
  const pages = new Map<string, StoredPageRecord>()
  const lists = new Map<string, StoredListRecord>()
  return {
    async putPage(record) {
      pages.set(record.key, structuredClone(record))
    },
    async getPage(key) {
      const found = pages.get(key)
      return found ? structuredClone(found) : null
    },
    async listPageMeta() {
      return [...pages.values()].map(({ key, userId, cachedAt }) => ({ key, userId, cachedAt }))
    },
    async deletePages(keys) {
      for (const key of keys) pages.delete(key)
    },
    async clearPages() {
      pages.clear()
    },
    async putList(record) {
      lists.set(record.key, structuredClone(record))
    },
    async getList(key) {
      const found = lists.get(key)
      return found ? structuredClone(found) : null
    },
    async deleteList(key) {
      lists.delete(key)
    },
    async clearLists() {
      lists.clear()
    }
  }
}

function createIndexedDbBackend(): OfflineCacheBackend {
  let dbPromise: Promise<IDBDatabase | null> | null = null

  function open(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null)
    if (dbPromise) return dbPromise
    dbPromise = new Promise<IDBDatabase | null>(resolve => {
      try {
        const request = indexedDB.open(OFFLINE_CACHE_DB, OFFLINE_CACHE_VERSION)
        request.onupgradeneeded = () => {
          const db = request.result
          if (!db.objectStoreNames.contains(PAGES_STORE)) {
            db.createObjectStore(PAGES_STORE, { keyPath: 'key' })
          }
          if (!db.objectStoreNames.contains(LISTS_STORE)) {
            db.createObjectStore(LISTS_STORE, { keyPath: 'key' })
          }
        }
        request.onsuccess = () => {
          const db = request.result
          db.onversionchange = () => {
            db.close()
            dbPromise = null
          }
          db.onclose = () => {
            dbPromise = null
          }
          resolve(db)
        }
        request.onerror = () => {
          dbPromise = null
          resolve(null)
        }
        request.onblocked = () => {
          dbPromise = null
          resolve(null)
        }
      } catch {
        dbPromise = null
        resolve(null)
      }
    })
    return dbPromise
  }

  function runTx<T>(
    storeName: string,
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore) => IDBRequest<T> | void,
    fallback: T
  ): Promise<T> {
    return open().then(db => {
      if (!db) return fallback
      return new Promise<T>(resolve => {
        try {
          const tx = db.transaction(storeName, mode)
          const store = tx.objectStore(storeName)
          const req = work(store)
          let result = fallback
          if (req) {
            req.onsuccess = () => { result = (req.result ?? fallback) as T }
            req.onerror = () => { /* handled on tx.onerror */ }
          }
          tx.oncomplete = () => resolve(result)
          tx.onerror = () => resolve(fallback)
          tx.onabort = () => resolve(fallback)
        } catch {
          resolve(fallback)
        }
      })
    }).catch(() => fallback)
  }

  return {
    async putPage(record) {
      await runTx<void>(PAGES_STORE, 'readwrite', store => { store.put(record) }, undefined)
    },
    async getPage(key) {
      return runTx<StoredPageRecord | null>(PAGES_STORE, 'readonly', store => store.get(key), null)
    },
    async listPageMeta() {
      const records = await runTx<StoredPageRecord[]>(PAGES_STORE, 'readonly', store => store.getAll(), [])
      return records.map(({ key, userId, cachedAt }) => ({ key, userId, cachedAt }))
    },
    async deletePages(keys) {
      if (!keys.length) return
      await runTx<void>(PAGES_STORE, 'readwrite', store => {
        for (const key of keys) store.delete(key)
      }, undefined)
    },
    async clearPages() {
      await runTx<void>(PAGES_STORE, 'readwrite', store => { store.clear() }, undefined)
    },
    async putList(record) {
      await runTx<void>(LISTS_STORE, 'readwrite', store => { store.put(record) }, undefined)
    },
    async getList(key) {
      return runTx<StoredListRecord | null>(LISTS_STORE, 'readonly', store => store.get(key), null)
    },
    async deleteList(key) {
      await runTx<void>(LISTS_STORE, 'readwrite', store => { store.delete(key) }, undefined)
    },
    async clearLists() {
      await runTx<void>(LISTS_STORE, 'readwrite', store => { store.clear() }, undefined)
    }
  }
}

export function createOfflineCache(
  backend: OfflineCacheBackend,
  options: { maxMessages?: number; maxChats?: number; now?: () => number } = {}
) {
  const maxMessages = options.maxMessages ?? MAX_CACHED_MESSAGES
  const maxChats = options.maxChats ?? MAX_CACHED_CHATS
  const now = options.now ?? (() => Date.now())

  async function saveChatPage(userId: string, chatId: string, page: HistoryPage): Promise<void> {
    if (!userId || !chatId) return
    try {
      const trimmed = trimHistoryPage(page, maxMessages)
      const record: StoredPageRecord = {
        key: pageKey(userId, chatId),
        userId,
        chatId,
        page: trimmed,
        cachedAt: now()
      }
      await backend.putPage(record)
      const meta = await backend.listPageMeta()
      const evict = selectEvictionKeys(meta, maxChats)
      if (evict.length) await backend.deletePages(evict)
    } catch {
      // Safe fallback: never break UI when storage is unavailable
    }
  }

  async function loadChatPage(userId: string, chatId: string): Promise<CachedChatPage | null> {
    if (!userId || !chatId) return null
    try {
      const record = await backend.getPage(pageKey(userId, chatId))
      if (!record || record.userId !== userId || record.chatId !== chatId) return null
      return { page: record.page, cachedAt: record.cachedAt }
    } catch {
      return null
    }
  }

  async function saveChatList(userId: string, chats: ChatSummary[], folders: Folder[]): Promise<void> {
    if (!userId) return
    try {
      await backend.putList({
        key: listKey(userId),
        userId,
        chats,
        folders,
        cachedAt: now()
      })
    } catch {
      // Safe fallback
    }
  }

  async function loadChatList(userId: string): Promise<CachedChatList | null> {
    if (!userId) return null
    try {
      const record = await backend.getList(listKey(userId))
      if (!record || record.userId !== userId) return null
      return { chats: record.chats, folders: record.folders, cachedAt: record.cachedAt }
    } catch {
      return null
    }
  }

  async function clearOfflineCache(userId?: string): Promise<void> {
    try {
      if (!userId) {
        await Promise.all([backend.clearPages(), backend.clearLists()])
        return
      }
      const meta = await backend.listPageMeta()
      const userKeys = meta
        .filter(entry => entry.userId === userId || entry.key.startsWith(`${userId}:`))
        .map(entry => entry.key)
      await Promise.all([
        backend.deletePages(userKeys),
        backend.deleteList(listKey(userId))
      ])
    } catch {
      // Safe fallback
    }
  }

  return {
    saveChatPage,
    loadChatPage,
    saveChatList,
    loadChatList,
    clearOfflineCache
  }
}

const defaultCache = createOfflineCache(createIndexedDbBackend())

export const saveChatPage = defaultCache.saveChatPage
export const loadChatPage = defaultCache.loadChatPage
export const saveChatList = defaultCache.saveChatList
export const loadChatList = defaultCache.loadChatList
export const clearOfflineCache = defaultCache.clearOfflineCache

import { isQuestionMessage } from '../shared/protocol.js'
import {
  compareNeedReply,
  compareUnread,
  compareWorking,
  isNeedReplyChat,
  isUnreadChat,
  isWorkingChat,
  type SmartSortChatLike
} from './smart-sort.js'

export { isNeedReplyChat, isUnreadChat, isWorkingChat }

export type LiveSectionChatLike = SmartSortChatLike

export type LiveSectionSelection<T extends LiveSectionChatLike> = {
  entries: T[]
  needReplyCount: number
  unreadCount: number
  workingCount: number
}

export type IncomingMessageLike = {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  senderKind?: string
}

export function matchesRunningFilter<T extends LiveSectionChatLike>(
  chat: T,
  isRunning: (chat: T) => boolean
): boolean {
  return isNeedReplyChat(chat) || isWorkingChat(chat, isRunning)
}

export function applyIncomingMessageToChats<T extends LiveSectionChatLike & { preview?: string }>(
  chats: readonly T[],
  chatId: string,
  message: IncomingMessageLike,
  seenMessageIds?: Set<string>
): T[] {
  if (seenMessageIds) {
    if (seenMessageIds.has(message.id)) return chats as T[]
    if (seenMessageIds.size >= 500) {
      const oldest = seenMessageIds.values().next().value
      if (oldest !== undefined) seenMessageIds.delete(oldest)
    }
    seenMessageIds.add(message.id)
  }

  const isQuestion = isQuestionMessage(message.role, message.text)
  const isUserMessage = message.role === 'user'
  const isHumanReply = isUserMessage && (message.senderKind ?? 'human') === 'human'
  if (!isQuestion && !isUserMessage) return chats as T[]

  let changed = false
  const next = chats.map(entry => {
    if (entry.id !== chatId) return entry
    changed = true
    const updatedAt = Math.max(entry.updatedAt, message.createdAt)
    if (isQuestion) {
      const oldestQuestionAt = entry.oldestQuestionAt != null
        ? Math.min(entry.oldestQuestionAt, message.createdAt)
        : message.createdAt
      return {
        ...entry,
        question_count: entry.question_count + 1,
        oldestQuestionAt,
        updatedAt,
        ...(entry.preview !== undefined ? { preview: message.text.slice(0, 240) } : {})
      }
    }
    if (isHumanReply) {
      return {
        ...entry,
        question_count: 0,
        oldestQuestionAt: null,
        lastTurnByHuman: true,
        lastHumanAt: Math.max(entry.lastHumanAt ?? 0, message.createdAt),
        humanScore: Math.round(((entry.humanScore ?? 0) + 1) * 1000) / 1000,
        updatedAt
      }
    }
    return {
      ...entry,
      lastTurnByHuman: false,
      updatedAt
    }
  })
  return changed ? next : (chats as T[])
}

export function needReplyCountMap(chats: readonly LiveSectionChatLike[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const chat of chats) {
    if (chat.archived) continue
    const total = chat.question_count + chat.approvals.length
    if (total > 0) counts.set(chat.id, total)
  }
  return counts
}

export function shouldAutoExpandLiveSection(
  prevCounts: ReadonlyMap<string, number>,
  chats: readonly LiveSectionChatLike[]
): boolean {
  for (const chat of chats) {
    if (chat.archived) continue
    const total = chat.question_count + chat.approvals.length
    if (total > 0 && total > (prevCounts.get(chat.id) ?? 0)) return true
  }
  return false
}

export function selectLiveSectionChats<T extends LiveSectionChatLike>(
  chats: readonly T[],
  isRunning: (chat: T) => boolean
): LiveSectionSelection<T> {
  const needReply: T[] = []
  const unread: T[] = []
  const working: T[] = []

  for (const chat of chats) {
    if (chat.archived) continue

    if (isNeedReplyChat(chat)) {
      needReply.push(chat)
      continue
    }

    if (isUnreadChat(chat)) {
      unread.push(chat)
      continue
    }

    if (isWorkingChat(chat, isRunning)) {
      working.push(chat)
    }
  }

  needReply.sort(compareNeedReply)
  unread.sort(compareUnread)
  working.sort(compareWorking)

  return {
    entries: [...needReply, ...unread, ...working],
    needReplyCount: needReply.length,
    unreadCount: unread.length,
    workingCount: working.length
  }
}

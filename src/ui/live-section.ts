import { isQuestionMessage } from '../shared/protocol.js'

export type LiveSectionChatLike = {
  id: string
  archived: boolean
  updatedAt: number
  question_count: number
  approvals: readonly unknown[]
  liveStatus?: { delegates?: number } | null
}

export type LiveSectionSelection<T extends LiveSectionChatLike> = {
  entries: T[]
  needReplyCount: number
  workingCount: number
}

export type IncomingMessageLike = {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  senderKind?: string
}

export function isNeedReplyChat(chat: Pick<LiveSectionChatLike, 'question_count' | 'approvals'>): boolean {
  return chat.question_count > 0 || chat.approvals.length > 0
}

export function matchesRunningFilter<T extends LiveSectionChatLike>(
  chat: T,
  isRunning: (chat: T) => boolean
): boolean {
  return isNeedReplyChat(chat) || isRunning(chat) || (chat.liveStatus?.delegates ?? 0) > 0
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
  const isHumanReply = message.role === 'user' && (message.senderKind ?? 'human') === 'human'
  if (!isQuestion && !isHumanReply) return chats as T[]

  let changed = false
  const next = chats.map(entry => {
    if (entry.id !== chatId) return entry
    changed = true
    const updatedAt = Math.max(entry.updatedAt, message.createdAt)
    if (isQuestion) {
      return {
        ...entry,
        question_count: entry.question_count + 1,
        updatedAt,
        ...(entry.preview !== undefined ? { preview: message.text.slice(0, 240) } : {})
      }
    }
    return {
      ...entry,
      question_count: 0,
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

function compareByUpdatedDesc(a: LiveSectionChatLike, b: LiveSectionChatLike): number {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
  if (a.id < b.id) return -1
  if (a.id > b.id) return 1
  return 0
}

export function selectLiveSectionChats<T extends LiveSectionChatLike>(
  chats: readonly T[],
  isRunning: (chat: T) => boolean
): LiveSectionSelection<T> {
  const needReplyIdle: T[] = []
  const needReplyRunning: T[] = []
  const working: T[] = []

  for (const chat of chats) {
    if (chat.archived) continue

    const running = isRunning(chat)
    const needsReply = isNeedReplyChat(chat)

    if (needsReply) {
      if (running) needReplyRunning.push(chat)
      else needReplyIdle.push(chat)
      continue
    }

    if (running || (chat.liveStatus?.delegates ?? 0) > 0) {
      working.push(chat)
    }
  }

  needReplyIdle.sort(compareByUpdatedDesc)
  needReplyRunning.sort(compareByUpdatedDesc)
  working.sort(compareByUpdatedDesc)

  return {
    entries: [...needReplyIdle, ...needReplyRunning, ...working],
    needReplyCount: needReplyIdle.length + needReplyRunning.length,
    workingCount: working.length
  }
}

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
    const needsReply = chat.question_count > 0 || chat.approvals.length > 0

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

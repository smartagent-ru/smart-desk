export const HUMAN_SCORE_THRESHOLD = 0.05

export type SmartSortChatLike = {
  id: string
  title?: string
  archived: boolean
  updatedAt: number
  question_count: number
  unread_count?: number
  unread?: boolean
  manual_unread?: boolean
  approvals: readonly unknown[]
  liveStatus?: { delegates?: number } | null
  oldestQuestionAt?: number | null
  lastTurnByHuman?: boolean
  lastHumanAt?: number | null
  humanScore?: number
}

export type SmartSortTier = 'need_reply' | 'unread' | 'working' | 'calm'

export type SmartSortGroup<T extends SmartSortChatLike> = {
  tier: SmartSortTier
  label: string
  entries: T[]
}

export type SmartSortResult<T extends SmartSortChatLike> = {
  entries: T[]
  groups: SmartSortGroup<T>[]
  needReplyCount: number
  unreadCount: number
  workingCount: number
  calmCount: number
}

const ruCollator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true })

export function isNeedReplyChat(chat: Pick<SmartSortChatLike, 'question_count' | 'approvals'>): boolean {
  return chat.question_count > 0 || chat.approvals.length > 0
}

export function isUnreadChat(chat: Pick<SmartSortChatLike, 'unread_count' | 'unread' | 'manual_unread'>): boolean {
  return (chat.unread_count ?? 0) > 0 || Boolean(chat.unread) || Boolean(chat.manual_unread)
}

export function isWorkingChat<T extends Pick<SmartSortChatLike, 'liveStatus'>>(
  chat: T,
  isRunning: (chat: T) => boolean
): boolean {
  return isRunning(chat) || (chat.liveStatus?.delegates ?? 0) > 0
}

function compareIdAsc(a: Pick<SmartSortChatLike, 'id'>, b: Pick<SmartSortChatLike, 'id'>): number {
  if (a.id < b.id) return -1
  if (a.id > b.id) return 1
  return 0
}

function compareTitleRuAsc(a: Pick<SmartSortChatLike, 'id' | 'title'>, b: Pick<SmartSortChatLike, 'id' | 'title'>): number {
  const titleA = (a.title ?? a.id).trim()
  const titleB = (b.title ?? b.id).trim()
  const cmp = ruCollator.compare(titleA, titleB)
  if (cmp !== 0) return cmp
  return compareIdAsc(a, b)
}

/**
 * Tier 1 (Ждут ответа): кто дольше ждёт ответа, тот выше
 * (oldestQuestionAt ASC, fallback updatedAt ASC).
 */
export function compareNeedReply(a: SmartSortChatLike, b: SmartSortChatLike): number {
  const waitA = a.oldestQuestionAt ?? a.updatedAt
  const waitB = b.oldestQuestionAt ?? b.updatedAt
  if (waitA !== waitB) return waitA - waitB
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt
  return compareIdAsc(a, b)
}

/**
 * Tier 2 (Непрочитанные): сначала где было участие человека
 * (lastTurnByHuman, затем высокий humanScore), затем свежее активность (updatedAt DESC).
 */
export function compareUnread(a: SmartSortChatLike, b: SmartSortChatLike): number {
  const humanA = a.lastTurnByHuman === true ? 1 : 0
  const humanB = b.lastTurnByHuman === true ? 1 : 0
  if (humanA !== humanB) return humanB - humanA

  const scoreA = a.humanScore ?? 0
  const scoreB = b.humanScore ?? 0
  if (scoreA !== scoreB) return scoreB - scoreA

  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
  return compareIdAsc(a, b)
}

/**
 * Tier 3 (В работе): чаты, работающие по участию человека (lastTurnByHuman === true),
 * строго выше автономных/фоновых; внутри — по свежести активности (updatedAt DESC).
 */
export function compareWorking(a: SmartSortChatLike, b: SmartSortChatLike): number {
  const humanA = a.lastTurnByHuman === true ? 1 : 0
  const humanB = b.lastTurnByHuman === true ? 1 : 0
  if (humanA !== humanB) return humanB - humanA

  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
  return compareIdAsc(a, b)
}

/**
 * Tier 4 (Остальные спокойные чаты):
 * - humanScore > HUMAN_SCORE_THRESHOLD: по убыванию humanScore (недавно активные с человеком)
 * - humanScore <= HUMAN_SCORE_THRESHOLD: по алфавиту (ru, A-Z/А-Я)
 */
export function compareCalm(a: SmartSortChatLike, b: SmartSortChatLike): number {
  const scoreA = a.humanScore ?? 0
  const scoreB = b.humanScore ?? 0
  const activeA = scoreA > HUMAN_SCORE_THRESHOLD
  const activeB = scoreB > HUMAN_SCORE_THRESHOLD

  if (activeA !== activeB) return activeA ? -1 : 1

  if (activeA && activeB) {
    if (scoreA !== scoreB) return scoreB - scoreA
    const lastHumanA = a.lastHumanAt ?? 0
    const lastHumanB = b.lastHumanAt ?? 0
    if (lastHumanA !== lastHumanB) return lastHumanB - lastHumanA
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
    return compareTitleRuAsc(a, b)
  }

  return compareTitleRuAsc(a, b)
}

export function selectSmartSortChats<T extends SmartSortChatLike>(
  chats: readonly T[],
  isRunning: (chat: T) => boolean
): SmartSortResult<T> {
  const needReply: T[] = []
  const unread: T[] = []
  const working: T[] = []
  const calm: T[] = []

  for (const chat of chats) {
    if (chat.archived) continue

    if (isNeedReplyChat(chat)) {
      needReply.push(chat)
    } else if (isUnreadChat(chat)) {
      unread.push(chat)
    } else if (isWorkingChat(chat, isRunning)) {
      working.push(chat)
    } else {
      calm.push(chat)
    }
  }

  needReply.sort(compareNeedReply)
  unread.sort(compareUnread)
  working.sort(compareWorking)
  calm.sort(compareCalm)

  const groups: SmartSortGroup<T>[] = []
  if (needReply.length > 0) groups.push({ tier: 'need_reply', label: 'Ждут ответа', entries: needReply })
  if (unread.length > 0) groups.push({ tier: 'unread', label: 'Непрочитанные', entries: unread })
  if (working.length > 0) groups.push({ tier: 'working', label: 'В работе', entries: working })
  if (calm.length > 0) groups.push({ tier: 'calm', label: 'Остальные', entries: calm })

  return {
    entries: [...needReply, ...unread, ...working, ...calm],
    groups,
    needReplyCount: needReply.length,
    unreadCount: unread.length,
    workingCount: working.length,
    calmCount: calm.length
  }
}

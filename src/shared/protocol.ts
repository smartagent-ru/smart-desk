export const userRoles = ['admin', 'member', 'viewer'] as const
export type UserRole = typeof userRoles[number]
export type AllowedChats = 'all' | string[]
export type UserProfile = { id: string; username: string; displayName: string; role: UserRole;
  canWrite: boolean; isAdmin: boolean; viaProxy: boolean }
export type UserAccount = Pick<UserProfile, 'id' | 'username' | 'displayName' | 'role'> & {
  allowedChats: AllowedChats; createdAt: number; disabledAt: number | null
}
export type NewUser = Pick<UserAccount, 'username' | 'displayName' | 'role' | 'allowedChats'> & { password: string }
export type UserPatch = Partial<Omit<NewUser, 'username'>> & { disabled?: boolean }

export type QueueStatus = 'queued' | 'dispatching' | 'delivered' | 'uncertain' | 'cancelled'
export type TurnOutcome = 'pending' | 'completed' | 'failed' | 'interrupted'
export const absoluteFilePath = /(?<![\p{L}\p{N}_:/.-])\/(?:var|tmp|etc|opt|srv|home|root|usr|nvme)\/[^\s<>()"'\x60]+/u
export function fileLinkPath(href: string) {
  try {
    const url = new URL(href)
    if (url.protocol !== 'file:' || url.host) return
    try { return decodeURIComponent(url.pathname) }
    catch { return url.pathname }
  } catch { return undefined }
}

export type Receipt = {
  outcome: TurnOutcome
  status: QueueStatus
  ticket: string
  nativeId: string | null
  sessionId: string
  clientMessageId: string
  receiptKind: 'sqlite' | 'dispatch' | 'native' | 'uncertain' | 'cancelled'
  messageId: string
  bridged?: boolean
  retryRequiresConfirmation?: boolean
}
export type Quote = { messageId: string; text: string }
export const answerPrefix = '❓ Нужен ваш ответ:'
export const answerPhrase = '❓ Нужен ваш ответ'
const questionLinePattern = /(?:^|\n)[ \t]*(?:#{1,3}[ \t]+)?[*_]*❓[*_ \t]*Нужен ваш ответ/
export function isQuestionMessage(role: 'user' | 'assistant', text: string): boolean {
  if (role !== 'assistant' || !text) return false
  return questionLinePattern.test(text.replace(/\r/g, ''))
}
export type ToolStep = { kind: 'tool_use' | 'thinking'; label: string }
export type AttachmentInfo = { id: string; mime: string; size: number; name: string | null }
export type Folder = { id: string; name: string; sortOrder: number }
export type QueueView = { paused: boolean; items: {
  ticket: string; text: string; urgent: boolean; editable: boolean; hasAttachments: boolean
}[] }
export type ScheduledMessage = { id: string; text: string; runAt: number; createdAt: number;
  status: 'pending' | 'sent' | 'cancelled'; ticket: string | null; attachments: string[] }
export type BulkResult = { switched: number; skippedLocked: number; ids: string[] }
export type Sender = { senderKind: 'human' | 'script' | 'chat' | 'agent'; senderLabel?: string; senderSource?: string }
export type JumpMode = 'mine' | 'questions'
export type HistoryMessage = Sender & {
  id: string; seq: number; role: 'user' | 'assistant'; text: string; createdAt: number
  quote: Quote | null; attachments: string[]; attachmentInfo?: AttachmentInfo[]; toolSteps?: ToolStep[]; receipt?: Receipt
}
export type HistoryPage = {
  messages: HistoryMessage[]; cursor: string | null; nextCursor: string | null
  total: number; afterCount: number; seenSeq?: number; anchorId?: string
}
export type Draft = { text: string; quote: Quote | null; attachments: string[]; revision: number }
export type Goal = { text: string; status: 'active' | 'paused' | 'completed' | 'blocked' | 'usageLimited' | 'budgetLimited'; updatedAt: number }
export type Delegate = { id: string; title: string; status: 'running' | 'done' | 'failed' | 'interrupted'; messageId: string | null;
  startedAt: number; finishedAt: number | null; detail: string | null }
export type DelegateItem = { id: string; title: string; summary?: string; kind?: string; engine?: string;
  startedAt?: number; status: 'running' | 'completed' | 'failed'; logPath?: string }
export type DelegateRun = Omit<DelegateItem, 'status'> & {
  status: DelegateItem['status'] | Delegate['status'];
  messageId?: string | null; finishedAt?: number | null; detail?: string | null
}
export type Progress = { ticket: string; startedAt: number; action: string; stepCount: number; activeToolCount: number }
export type ProcessProbe = {
  state: 'active' | 'quiet' | 'idle'
  pid: number | null
  childCount: number
  leafCommand: string | null
  cpuTicks: number
  ioBytes: number
  lastChangeAt: number | null
  outputLine: string | null
  outputUpdatedAt: number | null
  checkedAt: number
}
export type Usage = { used: number; limit: number | null; updatedAt: number }
export type ProcessState = 'warm' | 'closing' | 'asleep' | 'starting'
export type LiveStatus = { state: 'running' | 'idle' | 'stopped'; label: string; action?: string; startedAt?: number
  stepCount?: number; activeToolCount?: number; delegates?: number; delegateItems?: DelegateItem[]
  queuedItems?: { id: string; text: string; createdAt?: number }[]; queuePaused?: boolean }
export type Approval = { requestId: string; action: string }
export type QuotaWindow = { label?: string; usedPercent: number; remainingPercent?: number; windowMinutes?: number; resetsAt?: string }
export type AccountOwnership = 'personal' | 'purchased'
export type Account = {
  type: string; login?: string; plan?: string; status?: string; updatedAt: number; quotaAt?: number; quota?: QuotaWindow[]
  ownership?: AccountOwnership; expiresAt?: string; expiresLabel?: string
}
export type ChatSummary = {
  liveStatus?: LiveStatus
  routerLocked: boolean
  bridgeAvailable: boolean; bridgeEnabled: boolean
  id: string; title: string; profileId: string; profileLabel: string; model: string | null
  effort: string | null; actualModel: string | null; updatedAt: number; preview: string; progress: Progress | null; usage: Usage | null
  activeGoal: boolean; unread: boolean; manual_unread?: boolean; pinned: boolean; sleeping: boolean; processState: ProcessState; driver: string; approvals: Approval[]
  seenSeq?: number
  folder: string | null; sortOrder: number; pinned_at: number | null; archived: boolean; unread_count: number; question_count: number;
  oldestQuestionAt?: number | null
  lastTurnByHuman?: boolean
  lastHumanAt?: number | null
  humanScore?: number
  lastTurnIssue?: 'interrupted' | 'failed' | 'uncertain' | null
  owner: boolean; canManage: boolean;
  canPauseGoal: boolean; images: boolean
}
export type LiveEvent = { seq: number; chatId: string; type: string; payload: unknown; at: number }

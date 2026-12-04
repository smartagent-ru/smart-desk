export type QueueStatus = 'queued' | 'dispatching' | 'delivered' | 'uncertain'
export type TurnOutcome = 'pending' | 'completed' | 'failed' | 'interrupted'
export type Receipt = {
  outcome: TurnOutcome
  status: QueueStatus
  ticket: string
  nativeId: string | null
  sessionId: string
  clientMessageId: string
  receiptKind: 'sqlite' | 'dispatch' | 'native' | 'uncertain'
  messageId: string
  retryRequiresConfirmation?: boolean
}
export type Quote = { messageId: string; text: string }
export type HistoryMessage = {
  id: string; role: 'user' | 'assistant'; text: string; createdAt: number
  quote: Quote | null; attachments: string[]; receipt?: Receipt
}
export type Draft = { text: string; quote: Quote | null; attachments: string[]; revision: number }
export type Goal = { text: string; status: 'active' | 'paused' | 'completed' | 'blocked' | 'usageLimited' | 'budgetLimited'; updatedAt: number }
export type Delegate = { id: string; title: string; status: 'running' | 'done' | 'failed'; messageId: string | null;
  startedAt: number; finishedAt: number | null; detail: string | null }
export type Progress = { ticket: string; startedAt: number; action: string; stepCount: number; activeToolCount: number }
export type Usage = { used: number; limit: number | null; updatedAt: number }
export type ProcessState = 'warm' | 'closing' | 'asleep' | 'starting'
export type Approval = { requestId: string; action: string }
export type Account = { type: string; plan?: string; updatedAt: number; quotaAt?: number; quota?: { windowMinutes?: number; usedPercent: number }[] }
export type ChatSummary = {
  id: string; title: string; profileId: string; profileLabel: string; model: string | null
  effort: string | null; actualModel: string | null; updatedAt: number; preview: string; progress: Progress | null; usage: Usage | null
  activeGoal: boolean; unread: boolean; pinned: boolean; sleeping: boolean; processState: ProcessState; driver: string; approvals: Approval[]
  canPauseGoal: boolean; images: boolean
}
export type LiveEvent = { seq: number; chatId: string; type: string; payload: unknown; at: number }

import type { Profile } from '../core/config.js'
import type { Account, Delegate, Goal, Quote, ToolStep, TurnOutcome } from '../shared/protocol.js'

export interface Capabilities {
  lifecycle: 'process-per-chat' | 'process-per-turn' | 'shared-process' | 'http'
  resume: boolean
  images: boolean
  contextUsage: boolean
  delegates: boolean
  interruptTurn: boolean
  steerTurn?: boolean
  nativeGoal: boolean
  goalPause?: boolean
  approvals: boolean
}
export interface SessionSpec {
  chatId: string
  cwd: string
  profile: Profile
  model?: string
  effort?: string
  generation: number
  segmentId?: number
  freshProcess?: boolean
  goal?: Goal | null
}
export interface NativeSession { id: string; profileId: string }
export interface TurnInput {
  id: string
  text: string
  quote: Quote | null
  attachments: { id: string; path: string }[]
  goal?: string
  messageId?: string
  context?: string
}
export type ApprovalDecision = 'allow' | 'deny'
export type GoalAction = { type: 'get' | 'clear' | 'pause' | 'resume' } | { type: 'set'; goal: Goal }
export type GoalSnapshot = Goal | null
type Event = { generation: number; turnId?: string; nativeId?: string }
export type DriverEvent = Event & (
  | { type: 'ready'; model?: string }
  | { type: 'accepted' }
  | { type: 'account'; account: Account | null }
  | { type: 'approvalResolved'; requestId: string }
  | { type: 'background'; busy: boolean }
  | { type: 'backgroundEnd'; text: string }
  | { type: 'textDelta'; text: string }
  | { type: 'toolStep'; action: string; stepCount: number; activeToolCount: number; step?: { id: string; kind: ToolStep['kind']; label?: string } }
  | { type: 'usage'; used: number; limit: number | null }
  | { type: 'delegate'; delegate: Delegate; dependent?: boolean }
  | { type: 'goal'; goal: GoalSnapshot }
  | { type: 'approvalRequired'; requestId: string; action: string }
  | { type: 'turnEnd'; outcome: Exclude<TurnOutcome, 'pending'>; text: string; safeToRetry: boolean;
      quotaExhausted?: boolean; failureKind?: 'missing_session'; toolSteps?: number }
  | { type: 'exit'; code: number | null; recoverable: boolean }
)
export interface Driver {
  readAccount?(profile: Profile): Promise<Account | null>
  probe(profile: Profile): Promise<Capabilities>
  open(spec: SessionSpec, resume?: NativeSession): Promise<DriverSession>
}
export interface DriverSession {
  events: AsyncIterable<DriverEvent>
  waitUntilIdle?(signal: AbortSignal): Promise<void>
  send(turn: TurnInput): Promise<void>
  steer?(turnId: string, turn: TurnInput): Promise<void>
  interrupt(turnId: string): Promise<void>
  close(): Promise<void>
  replyToApproval?(requestId: string, decision: ApprovalDecision): Promise<void>
  goal?(action: GoalAction): Promise<GoalSnapshot>
  processInfo?(): { pid: number | null; nativeId?: string; home?: string }
}

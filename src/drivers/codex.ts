import { quotaLabel } from '../core/quotas.js'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { formatToolActivity } from '../core/activity.js'
import type { Profile } from '../core/config.js'
import type { Account, Goal } from '../shared/protocol.js'
import { cliEnv, DriverEvents, isImageAttachment, promptText, Stdio, type JsonFrame } from './transport.js'
import type { ApprovalDecision, Capabilities, Driver, DriverSession, GoalAction, NativeSession, SessionSpec, TurnInput } from './types.js'

export const codexCapabilities: Capabilities = { lifecycle: 'shared-process', resume: true, images: true,
  contextUsage: true, delegates: false, interruptTurn: true, steerTurn: true, nativeGoal: true, approvals: true, goalPause: true }
const approvals = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval'])
const exec = promisify(execFile)

function itemActivity(item: JsonFrame, full = false) {
  switch (item.type) {
    case 'commandExecution': return formatToolActivity('Bash', item, full)
    case 'fileChange': return formatToolActivity('Edit', { path: full
      ? item.changes?.map((change: JsonFrame) => change.path).filter(Boolean).join('\n')
      : item.changes?.[0]?.path }, full)
    case 'webSearch': return formatToolActivity('WebSearch', item)
    case 'collabAgentToolCall': return formatToolActivity('Agent', { description: item.prompt ?? item.tool })
    case 'reasoning': return 'Думает…'
    default: return formatToolActivity(item.tool ?? item.type, item.arguments, full)
  }
}

export class CodexDriver implements Driver {
  private readonly profiles = new Map<string, Connection>()
  private readonly supported = new Map<string, Capabilities>()
  constructor(private readonly binary: string, private readonly dataDir: string) {}

  async probe(profile: Profile) {
    const directory = await mkdtemp(join(this.dataDir, 'codex-schema-'))
    try {
      await exec(this.binary, [...profile.args, 'app-server', 'generate-json-schema', '--experimental', '--out', directory],
        { cwd: profile.cwd, env: cliEnv(profile), timeout: 8000 })
      const schema = await readFile(join(directory, 'ClientRequest.json'), 'utf8')
      if (!['thread/start', 'thread/resume', 'thread/unsubscribe', 'turn/start', 'turn/interrupt'].every(method => schema.includes(`"${method}"`))) {
        throw new Error('Codex is missing the required app-server methods')
      }
      const nativeGoal = ['get', 'set', 'clear'].every(method => schema.includes(`"thread/goal/${method}"`))
      const goalSchema = nativeGoal ? await readFile(join(directory, 'v2', 'ThreadGoalSetParams.json'), 'utf8') : ''
      const capabilities = { ...codexCapabilities, nativeGoal, goalPause: goalSchema.includes('"paused"') && goalSchema.includes('"active"') }
      this.supported.set(profile.id, capabilities)
      return capabilities
    } finally { await rm(directory, { recursive: true, force: true }) }
  }

  async readAccount(profile: Profile) {
    const { current, release } = await this.acquire(profile)
    try { return await current.readAccount() }
    finally { await release() }
  }

  private async acquire(profile: Profile, fresh = false) {
    const key = profile.id
    let connection = fresh ? undefined : this.profiles.get(key)
    while (connection?.closing) {
      await connection.closing
      connection = this.profiles.get(key)
    }
    if (!connection) {
      const current = new Connection(this.binary, profile)
      if (!fresh) this.profiles.set(key, current)
      void current.io.exited.then(() => {
        if (this.profiles.get(key) === current) this.profiles.delete(key)
      })
      connection = current
    }
    connection.refs++
    const current = connection
    const release = async () => {
      if (--current.refs === 0) {
        current.closing = current.io.close()
        await current.closing
      }
    }
    return { current, release }
  }

  async open(spec: SessionSpec, resume?: NativeSession) {
    if (resume && resume.profileId !== spec.profile.id) throw new Error('Native session belongs to another profile')
    const { current, release } = await this.acquire(spec.profile, spec.freshProcess)
    void current.readAccount().catch(() => {})
    try {
      await current.initialized
      const select = { cwd: spec.cwd, model: spec.model }
      const data = await current.request(resume ? 'thread/resume' : 'thread/start',
        resume ? { ...select, threadId: resume.id, excludeTurns: true } : select)
      if (typeof data.thread?.id !== 'string' || (resume && data.thread.id !== resume.id)) throw new Error('Invalid Codex thread')
      const session = new CodexSession(current, spec, data.thread.id, release, this.supported.get(spec.profile.id) ?? codexCapabilities)
      session.ready(data)
      if (session.supportsGoal) {
        if (!resume && spec.goal) {
          await session.goal({ type: 'set', goal: spec.goal }).catch(() => {})
        } else {
          await session.goal({ type: 'get' }).catch(() => {})
        }
      }
      return session
    } catch (error) {
      await release()
      throw error
    }
  }
}

class Connection {
  readonly io: Stdio
  readonly initialized: Promise<void>
  readonly threads = new Map<string, CodexSession>()
  refs = 0
  closing?: Promise<number | null>
  private id = 0
  private readonly pending = new Map<number, (frame?: JsonFrame) => void>()
  private account: Account | null = null
  private reading?: Promise<Account | null>
  private fetchedAt = 0

  constructor(binary: string, profile: Profile) {
    this.io = new Stdio(binary, [...profile.args, 'app-server', '--listen', 'stdio://'], profile, frame => this.line(frame))
    void this.io.exited.then(code => {
      for (const complete of this.pending.values()) complete()
      for (const session of this.threads.values()) session.exit(code)
    })
    this.initialized = this.request('initialize', { clientInfo: { name: 'cockpit_lite', version: '0.1.0' },
      capabilities: { experimentalApi: true } }).then(() => this.io.write({ method: 'initialized' }))
  }

  readAccount() {
    if (this.reading) return this.reading
    if (Date.now() - this.fetchedAt < 60_000) return Promise.resolve(this.account)
    this.reading = this.initialized.then(async () => {
      const result = await this.request('account/read', { refreshToken: false })
      this.setAccount(result.account)
      if (this.account?.type === 'chatgpt') {
        const limits = await this.request('account/rateLimits/read', {}).catch(() => null)
        if (limits) this.setQuota(limits.rateLimits)
      }
      this.fetchedAt = Date.now()
      return this.account
    }).finally(() => { this.reading = undefined })
    return this.reading
  }

  request(method: string, params: object) {
    return new Promise<JsonFrame>((resolve, reject) => {
      const id = ++this.id
      const complete = (frame?: JsonFrame) => {
        clearTimeout(timer)
        this.pending.delete(id)
        if (!frame || frame.error) reject(new Error(`Codex request failed (${method})`))
        else resolve(frame.result ?? {})
      }
      const timer = setTimeout(complete, 10_000)
      this.pending.set(id, complete)
      void this.io.write({ id, method, params }).catch(() => complete())
    })
  }
  publishAccount(session?: CodexSession) {
    for (const target of session ? [session] : this.threads.values()) target.account(this.account)
  }
  private setAccount(value?: JsonFrame | null) {
    const type = value?.type ?? value?.authMode
    const previous = this.account?.type === type ? this.account : null
    this.account = typeof type === 'string' ? { ...previous, type,
      login: typeof value?.email === 'string' ? value.email : previous?.login,
      plan: typeof value?.planType === 'string' ? value.planType : previous?.plan, updatedAt: Date.now() } : null
    this.publishAccount()
  }
  private setQuota(value?: JsonFrame) {
    if (!this.account || !value) return
    const windows = new Map(this.account.quota?.map(window => [window.windowMinutes, window]))
    for (const [index, window] of [value.primary, value.secondary].entries()) {
      if (!Number.isFinite(window?.usedPercent)) continue
      const windowMinutes = window.windowDurationMins ?? (index === 0 ? 300 : 10_080)
      const usedPercent = Math.max(0, Math.min(100, window.usedPercent))
      const resetsAt = typeof window.resetsAt === 'number' && window.resetsAt > 0 && window.resetsAt <= 8.64e12
        ? new Date(window.resetsAt * 1000).toISOString() : undefined
      windows.set(windowMinutes, { usedPercent, remainingPercent: Math.max(0, Math.round(100 - usedPercent)),
        label: quotaLabel(windowMinutes), windowMinutes, resetsAt })
    }
    if (!windows.size) return
    this.account = { ...this.account, quota: [...windows.values()], quotaAt: Date.now() }
    this.publishAccount()
  }
  private line(frame: JsonFrame) {
    if (!frame.method) {
      this.pending.get(frame.id)?.(frame)
      return
    }
    if (frame.method === 'account/updated') { this.setAccount(frame.params); return }
    if (frame.method === 'account/rateLimits/updated') { this.setQuota(frame.params?.rateLimits); return }
    const session = this.threads.get(frame.params?.threadId)
    if (session?.frame({ ...frame, params: frame.params ?? {} })) return
    if (typeof frame.id === 'number' || typeof frame.id === 'string') {
      void this.io.write({ id: frame.id, error: { code: -32601, message: 'Unsupported server request' } }).catch(() => {})
    }
  }
}

type Turn = { compact?: boolean; inputId?: string; nativeId?: string; text: string; messages: Map<string, string>; steps: number; tools: Set<string> }
const newTurn = (): Turn => ({ text: '', messages: new Map(), steps: 0, tools: new Set() })
function snapshot(data: JsonFrame | null): Goal | null {
  if (!data || typeof data.objective !== 'string') return null
  return { text: data.objective, status: data.status === 'complete' ? 'completed' : data.status,
    updatedAt: Number(data.updatedAt) * 1000 || Date.now() }
}

class CodexSession implements DriverSession {
  private readonly output: DriverEvents
  readonly events: AsyncIterable<import('./types.js').DriverEvent>
  private readonly idle = new EventEmitter()
  private readonly waiting = new Map<string, JsonFrame>()
  private readonly approvalKeys = new Map<string, string>()
  private readonly background = new Map<string, Turn>()
  private active?: Turn
  private starting?: Promise<void>
  private early: JsonFrame[] = []
  private closing?: Promise<void>
  private ended = false
  constructor(private readonly connection: Connection, private readonly spec: SessionSpec, private readonly threadId: string,
    private readonly release: () => Promise<void>, private readonly capabilities: Capabilities) {
    this.output = new DriverEvents(spec.generation)
    this.events = this.output.read()
    this.connection.threads.set(threadId, this)
  }

  ready(data: JsonFrame) {
    this.output.emit({ type: 'ready', nativeId: this.threadId, model: data.model })
    if (data.thread.status?.type === 'active') this.setBusy(true)
    this.connection.publishAccount(this)
  }

  get supportsGoal() { return this.capabilities.nativeGoal }
  account(account: Account | null) {
    if (!this.ended) this.output.emit({ type: 'account', account })
  }

  private buildInput(input: TurnInput) {
    const text = promptText(input)
    return [...(text ? [{ type: 'text', text }] : []),
      ...input.attachments.filter(isImageAttachment).map(({ path }) => ({ type: 'localImage', path }))]
  }

  send(input: TurnInput) {
    if (this.active || this.ended || this.closing) throw new Error('Codex thread is unavailable')
    const turn = this.active = { ...newTurn(), inputId: input.id }
    turn.compact = input.text.trim() === '/compact' && !input.quote && !input.attachments.length
    const blocks = this.buildInput(input)
    const request = turn.compact ? this.connection.request('thread/compact/start', { threadId: this.threadId })
      : this.connection.request('turn/start', { threadId: this.threadId, input: blocks,
        clientUserMessageId: input.id, model: this.spec.model, effort: this.spec.effort })
    this.starting = request.then(response => {
      if (turn.compact) return
      if (typeof response.turn?.id !== 'string') throw new Error('Missing Codex turn ID')
      turn.nativeId = response.turn.id
      this.output.emit({ type: 'accepted', turnId: turn.inputId, nativeId: turn.nativeId })
    }).catch(error => {
      this.active = undefined
      throw error
    }).finally(() => {
      this.starting = undefined
      const frames = this.early
      this.early = []
      for (const frame of frames) this.frame(frame)
    })
    return this.starting
  }

  async steer(turnId: string, turn: TurnInput): Promise<void> {
    if (this.ended || this.closing) throw new Error('Codex thread is unavailable')
    if (this.starting) await this.starting
    const active = this.active
    if (!active || !this.threadId) throw new Error('No active Codex turn to steer')
    if (active.compact) throw new Error('Cannot steer compact turn')
    const expectedTurnId = active.nativeId
    if (!expectedTurnId || (turnId !== expectedTurnId && turnId !== active.inputId)) {
      throw new Error('Active Codex turn does not match')
    }
    await this.connection.request('turn/steer', {
      threadId: this.threadId,
      expectedTurnId,
      input: this.buildInput(turn)
    })
  }

  async interrupt(turnId: string) {
    const active = this.active
    if (active?.inputId !== turnId) return
    await this.starting
    if (this.active === active && active.nativeId) {
      await this.connection.request('turn/interrupt', { threadId: this.threadId, turnId: active.nativeId })
    }
  }

  async goal(action: GoalAction) {
    if (!this.supportsGoal) throw new Error('Native goal is unavailable')
    if ((action.type === 'pause' || action.type === 'resume') && !this.capabilities.goalPause) throw new Error('Goal pause is unavailable')
    const threadId = this.threadId
    let goal: Goal | null
    if (action.type === 'clear') {
      await this.connection.request('thread/goal/clear', { threadId })
      goal = null
    } else if (action.type === 'get') {
      goal = snapshot((await this.connection.request('thread/goal/get', { threadId })).goal)
    } else {
      const fields = action.type === 'set' ? { objective: action.goal.text,
        status: action.goal.status === 'completed' ? 'complete' : action.goal.status }
        : { status: action.type === 'pause' ? 'paused' : 'active' }
      goal = snapshot((await this.connection.request('thread/goal/set', { threadId, origin: 'user', ...fields })).goal)
    }
    this.output.emit({ type: 'goal', goal })
    return goal
  }

  async replyToApproval(requestId: string, answer: ApprovalDecision) {
    const frame = this.waiting.get(requestId)
    if (!frame) throw new Error('Approval is no longer pending')
    const result = frame.method === 'item/permissions/requestApproval'
      ? { permissions: answer === 'allow' ? frame.params.permissions : {}, scope: 'turn' }
      : { decision: answer === 'allow' ? 'accept' : 'decline' }
    this.waiting.delete(requestId)
    try { await this.connection.io.write({ id: frame.id, result }) }
    catch (error) { this.waiting.set(requestId, frame); throw error }
    this.approvalKeys.delete(JSON.stringify(frame.id))
    this.output.emit({ type: 'approvalResolved', requestId })
  }

  private busy = false
  private setBusy(busy: boolean) {
    if (this.busy === busy) return
    this.busy = busy
    this.output.emit({ type: 'background', busy })
    if (!busy) this.idle.emit('idle')
  }
  async waitUntilIdle(signal: AbortSignal) {
    while (this.busy && !this.ended) await once(this.idle, 'idle', { signal })
  }

  frame(frame: JsonFrame) {
    const { method, params: p, id } = frame
    const nativeId = p.turnId ?? p.turn?.id
    if (this.starting && nativeId && !this.active?.nativeId) {
      this.early.push(frame)
      return true
    }
    if (id !== undefined) {
      if (!approvals.has(method)) return false
      const key = JSON.stringify(id)
      const requestId = this.approvalKeys.get(key) ?? randomUUID()
      this.approvalKeys.set(key, requestId)
      this.waiting.set(requestId, frame)
      const action = [p.command, p.reason, p.networkApprovalContext?.host, p.grantRoot,
        p.permissions && JSON.stringify(p.permissions)].filter(value => typeof value === 'string').join('\n')
      this.output.emit({ type: 'approvalRequired', requestId, action: action || method })
    } else if (method === 'serverRequest/resolved') {
      const key = JSON.stringify(p.requestId)
      const requestId = this.approvalKeys.get(key)
      if (requestId) {
        this.approvalKeys.delete(key)
        this.waiting.delete(requestId)
        this.output.emit({ type: 'approvalResolved', requestId })
      }
    } else if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      this.output.emit({ type: 'goal', goal: snapshot(p.goal) })
    } else if (method === 'thread/status/changed') {
      this.setBusy(p.status?.type === 'active')
    } else if (method === 'thread/tokenUsage/updated') {
      const usage = p.tokenUsage
      if (Number.isFinite(usage?.last?.totalTokens)) {
        this.output.emit({ type: 'usage', turnId: this.active?.inputId,
          used: usage.last.totalTokens, limit: usage.modelContextWindow ?? null })
      }
    } else if (typeof nativeId === 'string') {
      this.turnFrame(nativeId, method, p)
    }
    return true
  }

  private turnFrame(nativeId: string, method: string, p: JsonFrame) {
    if (method === 'turn/started' && this.active?.compact && !this.active.nativeId) {
      this.active.nativeId = nativeId
      this.output.emit({ type: 'accepted', turnId: this.active.inputId, nativeId })
      this.output.emit({ type: 'toolStep', turnId: this.active.inputId, action: 'Сжимаем контекст', stepCount: 1, activeToolCount: 1 })
    }
    if (method === 'turn/started' && this.active?.nativeId !== nativeId) {
      this.background.set(nativeId, newTurn())
      this.setBusy(true)
    }
    const turn = this.active?.nativeId === nativeId ? this.active : this.background.get(nativeId)
    if (!turn) return
    const turnId = turn.inputId
    if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      turn.text += p.delta
      if (turnId) this.output.emit({ type: 'textDelta', turnId, text: p.delta })
    } else if (method === 'item/completed' && p.item?.type === 'agentMessage' && typeof p.item.text === 'string') {
      turn.messages.set(p.item.id, p.item.text)
    } else if ((method === 'item/started' || method === 'item/completed') && p.item && turnId
      && ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'dynamicToolCall', 'collabAgentToolCall', 'reasoning'].includes(p.item.type)) {
      const thinking = p.item.type === 'reasoning'
      if (method === 'item/started') {
        turn.steps++
        if (!thinking) turn.tools.add(p.item.id)
      }
      else turn.tools.delete(p.item.id)
      this.output.emit({ type: 'toolStep', turnId, action: itemActivity(p.item),
        stepCount: turn.steps, activeToolCount: turn.tools.size, step: method === 'item/started'
          ? { id: p.item.id, kind: thinking ? 'thinking' : 'tool_use', label: itemActivity(p.item, true) } : undefined })
    } else if (method === 'turn/completed') {
      const text = [...turn.messages.values()].join('\n\n') || turn.text
      if (turnId) {
        this.active = undefined
        const status = p.turn?.status
        this.output.emit({ type: 'turnEnd', turnId, outcome: status === 'completed' || status === 'interrupted' ? status : 'failed',
          text, safeToRetry: false })
      } else {
        this.background.delete(nativeId)
        this.output.emit({ type: 'backgroundEnd', text })
      }
      if (!this.background.size) this.setBusy(false)
    }
  }

  exit(code: number | null) {
    this.ended = true
    this.setBusy(false)
    this.output.emit({ type: 'exit', code, recoverable: true })
    this.output.close()
  }
  close() {
    return this.closing ??= (async () => {
      try {
        if (!this.ended) await this.connection.request('thread/unsubscribe', { threadId: this.threadId })
      } finally {
        this.connection.threads.delete(this.threadId)
        this.exit(null)
        await this.release()
      }
    })()
  }
}

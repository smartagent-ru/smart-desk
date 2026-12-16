import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter, on } from 'node:events'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { formatToolActivity } from '../core/activity.js'
import { isAgyFailoverError } from '../core/agy-failover.js'
import { agyProxyEnv } from '../core/agy-proxy.js'
import { cliEnv, isImageAttachment, promptText } from './transport.js'
import type { Profile } from '../core/config.js'
import type { Capabilities, Driver, DriverEvent, DriverSession, NativeSession, SessionSpec as Spec, TurnInput } from './types.js'

const exec = promisify(execFile)
export const DEFAULT_AGY_ENV_SYNC_PATH = '/usr/local/lib/agy_env_sync.py'
export const AGY_ENV_SYNC_TTL_MS = 10 * 60 * 1000
const AGY_ENV_SYNC_TIMEOUT_MS = 3000
const AGY_ACCOUNTS_PREFIX = '/var/lib/agy-accounts/'
const agyEnvSyncCache = new Map<string, number>()

export function resetAgyEnvSyncCache() {
  agyEnvSyncCache.clear()
}

export async function triggerAgyEnvSync(home?: string, now = Date.now()): Promise<boolean> {
  const normalized = (home ?? '').trim().replace(/\/+$/, '')
  if (!normalized.startsWith(AGY_ACCOUNTS_PREFIX) || normalized.length <= AGY_ACCOUNTS_PREFIX.length) return false
  const configured = process.env.AGY_ENV_SYNC_PATH
  if (configured === 'off') return false
  const scriptPath = configured || DEFAULT_AGY_ENV_SYNC_PATH
  if (!existsSync(scriptPath)) return false
  const lastRun = agyEnvSyncCache.get(normalized)
  if (lastRun !== undefined && now - lastRun < AGY_ENV_SYNC_TTL_MS) return false
  agyEnvSyncCache.set(normalized, now)
  try {
    await exec('python3', [scriptPath, '--quiet', normalized], { timeout: AGY_ENV_SYNC_TIMEOUT_MS })
    return true
  } catch (error) {
    console.warn('[agy] agy_env_sync failed:', error instanceof Error ? error.message : String(error))
    return false
  }
}

function agyEnv(profile: Profile): NodeJS.ProcessEnv {
  const base = cliEnv(profile)
  return { ...base, ...agyProxyEnv({ home: base.HOME }) }
}
export const agyCapabilities: Capabilities = {
  lifecycle: 'process-per-chat', resume: true, images: true, contextUsage: true,
  delegates: true, interruptTurn: true, nativeGoal: false, approvals: false
}
export class AgyDriver implements Driver {
  constructor(private readonly binary: string) {}
  async probe(profile: Profile) {
    const { stdout, stderr } = await exec(this.binary, ['--help'], { cwd: profile.cwd,
      env: agyEnv(profile), timeout: 5000 })
    const help = stdout + stderr
    if (!['stream-json', '--input-format', '--conversation'].every(flag => help.includes(flag))) {
      throw new Error('agy is missing the stream-json resume protocol')
    }
    return agyCapabilities
  }
  async open(spec: Spec, resume?: NativeSession) {
    if (resume && resume.profileId !== spec.profile.id) throw new Error('Native session belongs to another profile')
    return new AgySession(this.binary, spec, resume?.id)
  }
}

type Turn = {
  input: TurnInput; accepted: boolean; work: boolean; stopped: boolean; written: boolean
  attempts: number; text: string; stderr: string; toolSteps: number
  steps: Set<number>; tools: Set<number>; toolActions: Map<number, string>
}
type Process = {
  child: ChildProcessWithoutNullStreams
  closed: Promise<void>
  cancelled: boolean
  cancelTimer?: NodeJS.Timeout
}
const cancelled = /stream input cancell?ed/i

export function isMissingSessionMessage(text: string) {
  return /\b(?:conversation|session)\s+(?:"[^"]+"|'[^']+'|[\w.:-]+)\s+not\s+found\b|\bconversation\s+not\s+found\b/i
    .test(text)
}

class AgySession implements DriverSession {
  private readonly stream = new EventEmitter()
  private current?: Process
  private turn?: Turn
  private closed = false
  private restarting?: Promise<void>
  constructor(private readonly binary: string, private readonly spec: Spec, private nativeId?: string) {}

  async *eventsIterator() {
    const controller = new AbortController()
    try {
      for await (const [event] of on(this.stream, 'frame', { close: ['end'], signal: controller.signal })) {
        yield event as DriverEvent
      }
    } finally { controller.abort() }
  }
  get events() { return this.eventsIterator() }

  private emit(event: DriverEvent extends infer Frame ? Frame extends DriverEvent
    ? Omit<Frame, 'generation' | 'turnId'> : never : never) {
    this.stream.emit('frame', { generation: this.spec.generation, turnId: this.turn?.input.id, ...event })
  }

  private launch() {
    const args = ['--output-format', 'stream-json', '--input-format', 'stream-json']
    if (this.nativeId) args.push('--conversation', this.nativeId)
    if (this.spec.model) args.push('--model', this.spec.model)
    if (this.spec.effort && !/(?:^|-)(?:low|medium|high|xhigh|max)$/i.test(this.spec.model ?? '')) {
      args.push('--effort', this.spec.effort)
    }
    args.push(...this.spec.profile.args)
    const env = agyEnv(this.spec.profile)
    void triggerAgyEnvSync(env.HOME)
    const child = spawn(this.binary, args, { cwd: this.spec.cwd, env, detached: globalThis.process.platform !== 'win32' })
    let notifyClose!: () => void
    const process: Process = { child, closed: new Promise(resolve => { notifyClose = resolve }), cancelled: false }
    this.current = process
    let tail = ''
    child.stderr.setEncoding('utf8').on('data', chunk => {
      tail = (tail + chunk).slice(-4096)
      const turn = this.turn
      if (turn && this.current === process) turn.stderr = (turn.stderr + chunk).slice(-4096)
      if (!cancelled.test(tail) || this.current !== process || process.cancelled) return
      process.cancelled = true
      // Give a terminal frame a chance to arrive after the stderr diagnostic.
      process.cancelTimer = setTimeout(() => { void this.retire(process, 'SIGTERM') }, 250)
    })
    child.stdin.on('error', () => { void this.retire(process, 'SIGTERM') })
    child.on('error', () => {}) // close supplies the single terminal notification.
    createInterface({ input: child.stdout }).on('line', line => this.line(process, line))
    child.once('close', code => {
      clearTimeout(process.cancelTimer)
      notifyClose()
      if (this.current !== process) return
      this.current = undefined
      if (this.closed) return
      const turn = this.turn
      const stderrText = turn?.stderr || tail
      const missing = Boolean(this.nativeId) && !turn?.accepted && !turn?.work && isMissingSessionMessage(stderrText)
      const failoverError = isAgyFailoverError(stderrText)
      this.emit({ type: 'exit', code, recoverable: !missing && !failoverError && (process.cancelled || code !== 0) })
      if (!turn) return
      if (turn.stopped) this.finish('interrupted', turn.text, !turn.written)
      else if (!turn.written && !failoverError && !missing) this.recover(turn)
      else this.finish('failed', turn.text, !turn.accepted && !turn.work, stderrText)
    })
    return process
  }

  async send(input: TurnInput) {
    if (this.closed || this.turn || this.restarting) throw new Error('Session is unavailable')
    const turn: Turn = { input, accepted: false, work: false, stopped: false, written: false,
      attempts: 0, text: '', stderr: '', toolSteps: 0, steps: new Set(), tools: new Set(), toolActions: new Map() }
    this.turn = turn
    await this.write(turn)
  }

  private async write(turn: Turn) {
    const process = this.current ?? this.launch()
    const attachments = turn.input.attachments.filter(isImageAttachment)
    const parts = [promptText(turn.input)]
    if (attachments.length) {
      // The public NDJSON protocol accepts text blocks. Keep bytes on disk for native file tools.
      parts.push(`Read these attached images with your image/file tool before responding:\n${attachments.map(file => file.path).join('\n')}`)
    }
    const frame = JSON.stringify({ event: 'user', message: { content: parts.filter(Boolean).join('\n\n') } })
    if (!process.child.pid) return
    turn.written = true
    await new Promise<void>(resolve => process.child.stdin.write(frame + '\n', () => resolve()))
  }

  private accept(id?: string) {
    if (!this.turn || this.turn.accepted) return
    this.turn.accepted = true
    this.emit({ type: 'accepted', nativeId: id })
  }

  private line(process: Process, raw: string) {
    if (this.current !== process || this.closed) return
    let frame
    try { frame = JSON.parse(raw) } catch { return }
    if (!frame || typeof frame !== 'object') return
    if (frame.event === 'init') {
      const id = frame.conversation_id ?? frame.init?.conversation_id
      if (typeof id !== 'string' || (this.nativeId && id !== this.nativeId)) {
        void this.retire(process, 'SIGTERM')
        return
      }
      this.nativeId = id
      this.emit({ type: 'ready', nativeId: id, model: frame.init?.model })
    }
    const turn = this.turn
    if (!turn || turn.stopped) return
    if (frame.event === 'step_update' && frame.step_update) this.step(turn, frame.step_update)
    if (frame.event === 'result' && frame.result) this.result(process, turn, frame.result)
  }

  private step(turn: Turn, step: Record<string, unknown>) {
    if (this.nativeId && step.conversation_id && step.conversation_id !== this.nativeId) return
    const index = typeof step.step_index === 'number' ? step.step_index : undefined
    const id = this.nativeId && index !== undefined ? `${this.nativeId}:${index}` : undefined
    if (step.step_type === 'user_input' && step.state === 'DONE') this.accept(id)
    if (step.step_type !== 'user_input') turn.work = true
    if (index !== undefined) turn.steps.add(index)
    const tool = step.step_type === 'tool'
    if (tool) turn.toolSteps++
    if (tool && index !== undefined) {
      if (step.state === 'ACTIVE') turn.tools.add(index)
      else turn.tools.delete(index)
    }
    const thinking = step.step_type === 'thinking' || step.step_type === 'reasoning'
    let action = step.step_type === 'agent_response' ? 'Пишет ответ…' : 'Думает…'
    let label: string | undefined
    if (tool) {
      const toolInfo = step.tool_info as Record<string, unknown> | undefined
      const input = toolInfo?.parameters ?? step.tool_input ?? step.tool_args ?? step.tool_arguments ?? step.input ?? step.arguments
      const summary = step.toolSummary ?? step.tool_summary ?? toolInfo?.summary
      const details = typeof input === 'string' && !summary ? input
        : { ...step, ...(typeof input === 'string' ? { command: input } : input as Record<string, unknown>), toolSummary: summary }
      const name = typeof step.tool_name === 'string' ? step.tool_name : (typeof toolInfo?.name === 'string' ? toolInfo.name : 'инструмент')
      const formatted = formatToolActivity(name, details)
      const previous = index !== undefined ? turn.toolActions.get(index) : undefined
      action = previous && (name === 'инструмент' || formatted === formatToolActivity(name)) ? previous : formatted
      const full = formatToolActivity(name, details, true)
      if (name !== 'инструмент' && (!previous || full !== formatToolActivity(name))) label = full
      if (index !== undefined) turn.toolActions.set(index, action)
    }
    this.emit({ type: 'toolStep', action,
      stepCount: turn.steps.size, activeToolCount: turn.tools.size,
      step: index !== undefined && (thinking || tool)
        ? { id: String(index), kind: thinking ? 'thinking' : 'tool_use', label } : undefined })
    if (typeof step.text_delta === 'string' && step.text_delta && step.step_type === 'agent_response') {
      turn.text += step.text_delta
      this.emit({ type: 'textDelta', text: step.text_delta })
    }
    const usage = step.usage as Record<string, unknown> | undefined
    if (usage && Number.isFinite(usage.input_tokens)) {
      const used = Number(usage.input_tokens) + (Number(usage.cache_read_tokens) || 0)
      const limit = Number(usage.context_limit)
      this.emit({ type: 'usage', used, limit: limit > 0 ? limit : null })
    }
    const info = step.subagent_info as { subagents?: Record<string, unknown>[] } | undefined
    if (Array.isArray(info?.subagents)) for (const agent of info.subagents) {
      if (typeof agent.conversation_id !== 'string') continue
      const status = agent.status === 'failed' ? 'failed' :
        ['done', 'completed', 'success'].includes(String(agent.status)) ? 'done' : 'running'
      this.emit({ type: 'delegate', delegate: { id: agent.conversation_id,
        title: typeof agent.title === 'string' ? agent.title : 'Делегат', status,
        startedAt: Date.now(), finishedAt: status === 'running' ? null : Date.now(), messageId: null,
        detail: typeof agent.result === 'string' ? agent.result : null } })
    }
  }

  private result(process: Process, turn: Turn, result: Record<string, unknown>) {
    if (this.nativeId && result.conversation_id && result.conversation_id !== this.nativeId) return
    const text = typeof result.response === 'string' ? result.response : turn.text
    const diagnostic = [result.error, result.finished_reason, result.status].map(value =>
      typeof value === 'object' ? JSON.stringify(value) : String(value)).join(' ')
    const interrupted = /(?:interrupt|cancel)/i.test(diagnostic)
    if ((cancelled.test(diagnostic) || interrupted) && !text.trim() && !turn.accepted && !turn.work
      && (result.input_accepted === false || result.finished_reason === 'input_cancelled_before_dispatch')) {
      this.recover(turn)
      return
    }
    const outcome = result.status === 'SUCCESS' ? 'completed' : interrupted ? 'interrupted' : 'failed'
    if (outcome === 'completed') this.accept(typeof result.turn_id === 'string' ? result.turn_id : undefined)
    if (interrupted || cancelled.test(diagnostic)) {
      // A stale generation must not read the next queued message.
      this.current = undefined
      this.restarting = this.retire(process).finally(() => { this.restarting = undefined })
      void this.restarting.then(() => {
        if (this.turn === turn) this.finish(turn.stopped ? 'interrupted' : outcome, text, false)
      })
      return
    }
    this.finish(outcome, text, false, diagnostic)
  }

  private async retire(instance: Process, signal?: NodeJS.Signals) {
    clearTimeout(instance.cancelTimer)
    instance.child.stdin.end()
    const kill = (next: NodeJS.Signals) => {
      if (!instance.child.pid) return
      try {
        if (process.platform !== 'win32') process.kill(-instance.child.pid, next)
        else instance.child.kill(next)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    if (signal) kill(signal)
    const terminate = setTimeout(() => kill('SIGTERM'), signal ? 500 : 350)
    const force = setTimeout(() => kill('SIGKILL'), 1500)
    try { await instance.closed } finally { clearTimeout(terminate); clearTimeout(force) }
  }

  private recover(turn: Turn) {
    if (this.restarting) return
    const process = this.current
    this.current = undefined
    this.restarting = (async () => {
      if (process) await this.retire(process)
      if (turn.stopped || this.closed || turn.attempts >= 2 || (this.nativeId && isMissingSessionMessage(turn.stderr))) return false
      turn.attempts++
      turn.written = false
      turn.stderr = ''
      this.emit({ type: 'toolStep', action: `Восстанавливаем чат · ${turn.attempts}/2`, stepCount: 0, activeToolCount: 0 })
      await delay(80 * turn.attempts)
      return true
    })().then(async retry => {
      this.restarting = undefined
      if (turn.stopped || this.closed) this.finish('interrupted', '', true)
      else if (!retry) this.finish('failed', '', true)
      else await this.write(turn)
    }).catch(() => this.finish('failed', '', false))
  }

  private finish(outcome: 'completed' | 'failed' | 'interrupted', text: string, safeToRetry: boolean, diagnostic = '') {
    const turn = this.turn
    if (!turn) return
    const detail = [diagnostic, turn.stderr, text].join(' ')
    const missingSession = outcome === 'failed' && Boolean(this.nativeId) && !turn.accepted && !turn.work &&
      isMissingSessionMessage(detail)
    // Квота, запрос верификации или бан (403 ToS) — повод сменить аккаунт и повторить ход.
    const quotaExhausted = outcome === 'failed' && !missingSession && isAgyFailoverError(detail)
    const failureKind = missingSession ? 'missing_session' as const : undefined
    this.emit({ type: 'turnEnd', outcome, text, safeToRetry: safeToRetry || missingSession, quotaExhausted, failureKind, toolSteps: turn.toolSteps })
    this.turn = undefined
  }

  async interrupt(turnId: string) {
    if (this.turn?.input.id !== turnId) return
    this.turn.stopped = true
    const process = this.current
    if (process) await this.retire(process, 'SIGINT')
    else await this.restarting
  }

  async close() {
    this.closed = true
    const process = this.current
    if (process) await this.retire(process)
    await this.restarting
    this.stream.emit('end')
  }

  processInfo() {
    return { pid: this.current?.child.pid ?? null, nativeId: this.nativeId, home: this.spec.profile.env.HOME ?? process.env.HOME }
  }
}

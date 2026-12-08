import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { formatToolActivity } from '../core/activity.js'
import type { Profile } from '../core/config.js'
import { cliEnv, DriverEvents, imageData, isImageAttachment, promptText, Stdio, type JsonFrame } from './transport.js'
import type { Capabilities, Driver, DriverSession, NativeSession, SessionSpec, TurnInput } from './types.js'

const exec = promisify(execFile)
const streamArgs = ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages']
export const claudeCapabilities: Capabilities = { lifecycle: 'process-per-turn', resume: true, images: true,
  contextUsage: true, delegates: false, interruptTurn: true, nativeGoal: false, approvals: false }

export class ClaudeDriver implements Driver {
  constructor(private readonly binary: string, private readonly retryDelayMs = 2000) {}
  async probe(profile: Profile) {
    const { stdout } = await exec(this.binary, ['--help'], { cwd: profile.cwd, env: cliEnv(profile), timeout: 5000 })
    if (!['--resume', '--include-partial-messages', '--input-format', '--output-format', 'stream-json'].every(flag => stdout.includes(flag))) {
      throw new Error('Claude is missing the stream-json resume protocol')
    }
    return claudeCapabilities
  }
  async open(spec: SessionSpec, resume?: NativeSession) {
    if (resume && resume.profileId !== spec.profile.id) throw new Error('Native session belongs to another profile')
    return new ClaudeSession(this.binary, spec, resume?.id, this.retryDelayMs)
  }
}

type ContentBlock = { type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
type Turn = { id: string; compact: boolean; content: ContentBlock[]; attempt: number; retryTimer?: ReturnType<typeof setTimeout>;
  io?: Stdio; staged: boolean; initialized?: boolean; stopped: boolean; accepted: boolean; text: string;
  messages: Map<string, string>; tools: Set<string>; steps: Map<string, string>; messageId?: string; used?: number; terminal?: JsonFrame }

function sanitizeStderr(raw: string): string {
  return raw
    .replace(/(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]+|(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S+)/gi, '[REDACTED]')
    .slice(-400)
}

class ClaudeSession implements DriverSession {
  private readonly output: DriverEvents
  readonly events
  private turn?: Turn
  private closed = false
  constructor(private readonly binary: string, private readonly spec: SessionSpec, private nativeId?: string,
    private readonly retryDelayMs = 2000) {
    this.output = new DriverEvents(spec.generation)
    this.events = this.output.read()
  }

  async send(input: TurnInput) {
    if (this.closed || this.turn) throw new Error('Claude session is unavailable')
    const turn: Turn = { id: input.id, compact: input.text.trim() === '/compact', content: [], attempt: 0,
      staged: false, stopped: false, accepted: false, text: '',
      messages: new Map(), tools: new Set(), steps: new Map() }
    this.turn = turn
    const text = promptText(input)
    const images = await Promise.all(input.attachments.filter(isImageAttachment).map(async file =>
      ({ type: 'image' as const, source: { type: 'base64' as const, ...await imageData(file.path) } })))
    turn.content = [...(text ? [{ type: 'text' as const, text }] : []), ...images]
    if (turn.stopped || this.closed) {
      this.finish(turn)
      return
    }
    await this.launch(turn)
  }

  private async launch(turn: Turn) {
    const args = [...streamArgs]
    if (this.nativeId) args.push('--resume', this.nativeId)
    if (this.spec.model) args.push('--model', this.spec.model)
    if (this.spec.effort) args.push('--effort', this.spec.effort)
    const io = new Stdio(this.binary, [...args, ...this.spec.profile.args], this.spec.profile, frame => this.line(turn, frame))
    turn.io = io
    void io.exited.then(code => this.finish(turn, code, io))
    turn.staged = true
    await io.write({ type: 'user', session_id: this.nativeId ?? '', parent_tool_use_id: null,
      message: { role: 'user', content: turn.content } })
  }

  private accept(turn: Turn, id?: string) {
    if (!this.nativeId || turn.accepted) return
    turn.accepted = true
    this.output.emit({ type: 'accepted', turnId: turn.id, nativeId: id })
  }

  private tool(turn: Turn, block: JsonFrame) {
    const id = block.type === 'tool_use' ? block.id : block.tool_use_id
    if (typeof id !== 'string') return
    if (block.type === 'tool_use') {
      if (!turn.steps.has(id)) turn.tools.add(id)
      const name = block.name ?? 'инструмент'
      this.step(turn, id, 'tool_use', formatToolActivity(name, block.input), formatToolActivity(name, block.input, true))
    } else {
      turn.tools.delete(id)
      this.output.emit({ type: 'toolStep', turnId: turn.id, action: 'Анализирует результат…',
        stepCount: turn.steps.size, activeToolCount: turn.tools.size })
    }
  }

  private step(turn: Turn, id: string, kind: 'tool_use' | 'thinking', action: string, label = action) {
    if (turn.steps.get(id) === label) return
    turn.steps.set(id, label)
    this.output.emit({ type: 'toolStep', turnId: turn.id, action,
      stepCount: turn.steps.size, activeToolCount: turn.tools.size, step: { id, kind, label } })
  }

  private usage(turn: Turn, usage?: JsonFrame, limit: number | null = null) {
    if (Number.isFinite(usage?.input_tokens)) {
      const next = usage!.input_tokens + (usage!.cache_read_input_tokens ?? 0) + (usage!.cache_creation_input_tokens ?? 0)
      if (next > 0 || turn.compact) turn.used = next
    }
    if (turn.used !== undefined && (turn.used > 0 || turn.compact)) {
      this.output.emit({ type: 'usage', turnId: turn.id, used: turn.used, limit })
    }
  }

  private line(turn: Turn, frame: JsonFrame) {
    if (this.turn !== turn || turn.terminal || turn.stopped) return
    if (frame.type === 'system' && frame.subtype === 'init') {
      if (typeof frame.session_id !== 'string' || (this.nativeId && this.nativeId !== frame.session_id)) {
        void turn.io?.close('SIGTERM')
        return
      }
      turn.initialized = true
      this.nativeId = frame.session_id
      this.output.emit({ type: 'ready', nativeId: this.nativeId, model: frame.model })
    }
    if (!turn.initialized || (frame.session_id && frame.session_id !== this.nativeId)) return
    if (frame.type === 'system' && frame.subtype === 'status' && frame.status === 'compacting') {
      this.step(turn, 'compact:start', 'thinking', 'Сжимаем контекст…')
    } else if (frame.type === 'system' && frame.subtype === 'compact_boundary') {
      this.step(turn, 'compact:done', 'thinking', 'Контекст сжат')
    }
    if (frame.type === 'stream_event') {
      const event = frame.event
      if (event?.type === 'message_start') {
        turn.messageId = event.message?.id
        this.accept(turn, event.message?.id)
        this.usage(turn, event.message?.usage)
      } else if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta'
        && typeof event.delta.text === 'string') {
        this.accept(turn)
        turn.text += event.delta.text
        this.output.emit({ type: 'textDelta', turnId: turn.id, text: event.delta.text })
      } else if (event?.type === 'content_block_start' && event.content_block?.type === 'thinking') {
        this.step(turn, `thinking:${turn.messageId ?? ''}:${event.index}`, 'thinking', 'Думает…')
      } else if (event?.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
        this.accept(turn)
        this.tool(turn, event.content_block)
      }
    } else if (frame.type === 'assistant' && Array.isArray(frame.message?.content)) {
      if (!frame.error) this.accept(turn, frame.message.id ?? frame.uuid)
      const text = frame.message.content.filter((block: JsonFrame) => block.type === 'text').map((block: JsonFrame) => block.text).join('')
      if (text) turn.messages.set(frame.message.id ?? frame.uuid ?? String(turn.messages.size), text)
      for (const [index, block] of frame.message.content.entries()) {
        if (block.type === 'tool_use') this.tool(turn, block)
        if (block.type === 'thinking') {
          this.step(turn, `thinking:${frame.message.id ?? turn.messageId ?? ''}:${index}`, 'thinking', 'Думает…')
        }
      }
      this.usage(turn, frame.message.usage)
    } else if (frame.type === 'user' && Array.isArray(frame.message?.content)) {
      for (const block of frame.message.content) if (block.type === 'tool_result') this.tool(turn, block)
    } else if (frame.type === 'result') {
      turn.terminal = frame
      const hasResultText = typeof frame.result === 'string' && Boolean(frame.result.trim())
      const emptySilent = !turn.compact && turn.steps.size === 0 && !turn.text.trim() && turn.messages.size === 0 && !hasResultText
      if (!frame.is_error && frame.subtype === 'success' && !emptySilent) this.accept(turn, frame.uuid)
      const models = Object.values(frame.modelUsage ?? {}) as { contextWindow?: number }[]
      this.usage(turn, turn.used === undefined ? frame.usage : undefined, models.length === 1 ? models[0].contextWindow ?? null : null)
      void turn.io?.close()
    }
  }

  private finish(turn: Turn, exitCode: number | null = null, io?: Stdio) {
    if (this.turn !== turn) return
    if (io && turn.io && turn.io !== io) return
    const result = turn.terminal
    const text = [...turn.messages.values()].join('\n\n') || turn.text ||
      (result?.subtype === 'success' && typeof result.result === 'string' ? result.result : '')
    const emptySilent = !turn.compact && !text.trim() && turn.steps.size === 0
    const outcome = turn.stopped ? 'interrupted' : result?.subtype === 'success' && !result.is_error && !emptySilent ? 'completed' : 'failed'
    const canRetry = outcome === 'failed'
      && turn.attempt === 0
      && !turn.stopped
      && !this.closed
      && !turn.compact
      && !turn.accepted
      && turn.steps.size === 0
      && !turn.text.trim()
      && turn.messages.size === 0
    if (canRetry) {
      turn.attempt = 1
      turn.io = undefined
      turn.staged = false
      turn.initialized = undefined
      turn.terminal = undefined
      turn.messageId = undefined
      turn.used = undefined
      turn.retryTimer = setTimeout(() => {
        turn.retryTimer = undefined
        if (this.turn !== turn || turn.stopped || this.closed) return
        void this.launch(turn).catch(() => { void turn.io?.close() })
      }, this.retryDelayMs)
      return
    }
    this.turn = undefined
    if (outcome === 'failed') {
      const stderr = sanitizeStderr(turn.io?.stderrTail ?? '')
      console.warn('[claude] turn failed', {
        chatId: this.spec.chatId,
        turnId: turn.id,
        attempt: turn.attempt,
        subtype: result?.subtype ?? null,
        is_error: result?.is_error ?? null,
        exitCode: exitCode ?? null,
        ...(stderr ? { stderr } : {}),
      })
    }
    this.output.emit({ type: 'turnEnd', turnId: turn.id, text, safeToRetry: !turn.staged, outcome })
  }

  async interrupt(turnId: string) {
    const turn = this.turn
    if (turn?.id !== turnId || turn.terminal) return
    turn.stopped = true
    if (turn.retryTimer) {
      clearTimeout(turn.retryTimer)
      turn.retryTimer = undefined
      this.finish(turn, null)
      return
    }
    await turn.io?.close('SIGINT')
  }
  async close() {
    this.closed = true
    if (this.turn) await this.interrupt(this.turn.id)
    this.output.close()
  }
  processInfo() {
    return { pid: this.turn?.io?.child.pid ?? null, nativeId: this.nativeId, home: this.spec.profile.env.HOME ?? process.env.HOME }
  }
}

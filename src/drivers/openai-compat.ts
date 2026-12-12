import { randomUUID } from 'node:crypto'
import type { Profile } from '../core/config.js'
import { buildCarryText, confirmedContext, textCost } from '../storage/context.js'
import type { Db } from '../storage/db.js'
import { CURRENT_MESSAGE_HEADER, DriverEvents, imageData, isImageAttachment, promptText } from './transport.js'
import type { Capabilities, Driver, DriverSession, NativeSession, SessionSpec, TurnInput } from './types.js'

export const compatCapabilities: Capabilities = { lifecycle: 'http', resume: true, images: false,
  contextUsage: false, delegates: false, interruptTurn: true, nativeGoal: false, approvals: false }

async function* sse(body: NonNullable<Awaited<ReturnType<typeof fetch>>['body']>) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let data: string[] = []
  try {
    while (true) {
      const next = await reader.read()
      buffer += decoder.decode(next.value, { stream: !next.done })
      if (next.done && buffer) buffer += '\n\n'
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
        else if (!line && data.length) {
          yield data.join('\n')
          data = []
        }
      }
      if (next.done) {
        if (data.length) yield data.join('\n')
        break
      }
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}

export class OpenAiCompatDriver implements Driver {
  constructor(private readonly db: Db) {}
  async probe(profile: Profile) {
    const endpoint = profile.endpoint
    if (!endpoint || (endpoint.apiKeyEnv && !process.env[endpoint.apiKeyEnv])) throw new Error('OpenAI-compatible endpoint or key is missing')
    return { ...compatCapabilities, contextUsage: endpoint.streamUsage, images: profile.models.some(model => model.images) }
  }
  async open(spec: SessionSpec, resume?: NativeSession) {
    if (resume && resume.profileId !== spec.profile.id) throw new Error('Native session belongs to another profile')
    await this.probe(spec.profile)
    return new CompatSession(this.db, spec, resume?.id ?? randomUUID())
  }
}

class CompatSession implements DriverSession {
  private readonly output: DriverEvents
  readonly events
  private active?: { id: string; controller: AbortController; done?: Promise<void> }
  private closed = false
  constructor(private readonly db: Db, private readonly spec: SessionSpec, sessionId: string) {
    this.output = new DriverEvents(spec.generation)
    this.events = this.output.read()
    this.output.emit({ type: 'ready', nativeId: sessionId })
  }

  async send(input: TurnInput) {
    if (this.closed || this.active) throw new Error('API session is unavailable')
    const controller = new AbortController()
    const active: NonNullable<CompatSession['active']> = { id: input.id, controller }
    this.active = active
    active.done = this.request(input, controller.signal).finally(() => { this.active = undefined })
  }

  private async request(input: TurnInput, signal: AbortSignal) {
    let text = ''
    let accepted = false
    let dispatched = false
    let terminal = false
    const turnId = input.id
    try {
      const model = this.spec.profile.models.find(model => model.id === this.spec.model)!
      const endpoint = this.spec.profile.endpoint!
      if (input.attachments.some(isImageAttachment) && !model.images) throw new Error('Model does not support images')
      const images = await Promise.all(input.attachments.filter(isImageAttachment).map(async file => {
        const { media_type, data } = await imageData(file.path)
        return { type: 'image_url', image_url: { url: `data:${media_type};base64,${data}` } }
      }))
      const basePrompt = promptText({ ...input, context: undefined })
      const limit = model.contextTokens ?? 8192
      const ceiling = limit - Math.max(8, Math.floor(limit / 8)) - images.length * 1024
      const budget = ceiling - textCost(basePrompt)
      if (budget < 0) throw new Error('Input exceeds model context budget')
      const carryOverhead = Buffer.byteLength(CURRENT_MESSAGE_HEADER) + 2 + (basePrompt && !input.text ? 2 : 0)
      const carryCost = input.context ? Buffer.byteLength(input.context) + carryOverhead : 0
      // Reserve room for both the current segment and the carried history on stateless requests.
      const reserved = Math.min(carryCost, Math.floor(budget / 2))
      const history = confirmedContext(this.db, this.spec.chatId, budget - reserved, this.spec.segmentId, input.messageId)
      const carryBudget = budget - history.reduce((used, message) => used + textCost(message.content), 0)
      const context = carryCost <= carryBudget ? input.context : buildCarryText(this.db, this.spec.chatId, {
        byteBudget: carryBudget - carryOverhead, beforeSegmentId: this.spec.segmentId, excludeMessageId: input.messageId
      })
      const prompt = context ? promptText({ ...input, context }) : basePrompt
      const key = endpoint.apiKeyEnv && process.env[endpoint.apiKeyEnv]
      signal.throwIfAborted()
      dispatched = true
      const response = await fetch(endpoint.baseUrl + '/chat/completions', { method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(key && { Authorization: `Bearer ${key}` }) },
        body: JSON.stringify({ model: model.id, stream: true, ...(this.spec.effort && { reasoning_effort: this.spec.effort }),
          ...(endpoint.streamUsage && { stream_options: { include_usage: true } }),
          messages: [...history, { role: 'user', content: images.length
            ? [...(prompt ? [{ type: 'text', text: prompt }] : []), ...images] : prompt }] }) })
      if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel()
        if (response.status >= 400 && response.status < 500 && response.status !== 408) dispatched = false
        throw new Error('Invalid API stream')
      }
      for await (const data of sse(response.body)) {
        if (data === '[DONE]') { terminal = accepted; break }
        const frame = JSON.parse(data)
        if (frame.error) throw new Error('API stream error')
        if (!Array.isArray(frame.choices)) continue
        if (!accepted && frame.choices.length) {
          accepted = true
          this.output.emit({ type: 'accepted', turnId, nativeId: typeof frame.id === 'string' ? frame.id : undefined })
          if (typeof frame.model === 'string') this.output.emit({ type: 'ready', model: frame.model })
        }
        const choice = frame.choices.find((choice: { index?: number }) => (choice.index ?? 0) === 0)
        if (choice?.finish_reason) terminal = true
        const delta = choice?.delta?.content
        if (typeof delta === 'string' && delta) {
          text += delta
          this.output.emit({ type: 'textDelta', turnId, text: delta })
        }
        if (Number.isFinite(frame.usage?.total_tokens)) {
          this.output.emit({ type: 'usage', turnId, used: frame.usage.total_tokens, limit })
        }
      }
    } catch { terminal = false }
    this.output.emit({ type: 'turnEnd', turnId, text, safeToRetry: !dispatched,
      outcome: signal.aborted ? 'interrupted' : terminal ? 'completed' : 'failed' })
  }

  async interrupt(turnId: string) {
    const active = this.active
    if (active?.id !== turnId) return
    active.controller.abort()
    await active.done
  }
  async close() {
    this.closed = true
    if (this.active) await this.interrupt(this.active.id)
    this.output.close()
  }
}

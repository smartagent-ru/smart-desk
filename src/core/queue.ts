import { createHash, randomUUID } from 'node:crypto'
import type { ApprovalDecision, Driver, DriverEvent, DriverSession, GoalAction } from '../drivers/types.js'
import type { Account, Approval, Goal, Progress, Quote, Receipt, TurnOutcome } from '../shared/protocol.js'
import type { Attachments } from '../storage/attachments.js'
import { transaction, type Db } from '../storage/db.js'
import { attachmentIds, chatById, messageById, readDraft, receipt, storeDraft, type QueueRow } from '../storage/history.js'
import type { Config, DriverName } from './config.js'
import { confirmedContext } from '../storage/context.js'
import { Sleep } from './sleep.js'
import { HttpError } from './errors.js'
import type { Hub } from './hub.js'

export type Enqueue = {
  text: string; clientMessageId: string; attachments: string[]; quote: Quote | null; draftRevision?: number
  metadata?: { sender?: string; replyAddress?: string }
}
type Segment = { id: number; native_id: string | null; driver: DriverName; profile_id: string
  selected_model: string | null; carry_text: string | null; carry_sent: number }
type Active = { row: QueueRow; segment: Segment; stopped: boolean; wait: AbortController; done: (end: End) => void; progress: Progress }
type End = { outcome: Exclude<TurnOutcome, 'pending'>; text: string; safeToRetry: boolean }
type ChatWorker = { running?: Promise<void>; session?: DriverSession; active?: Active; generation: number;
  sleep: Sleep; closing?: Promise<void>; opening?: Promise<DriverSession>; stream?: Promise<void>
  control?: Promise<unknown>; controls: number; segment?: Segment; background: boolean; dependent: Set<string>
  approvals: Map<string, Approval>; delta: string; flush?: NodeJS.Timeout }

export class Queue {
  private readonly workers = new Map<string, ChatWorker>()
  private stopping = false
  private readonly shutdown = new AbortController()
  private readonly accounts = new Map<string, Account | null>()
  constructor(private readonly db: Db, private readonly hub: Hub, private readonly files: Attachments,
    private readonly drivers: Record<DriverName, Driver>, private readonly config: Config) {}

  private get(ticket: string) {
    return this.db.prepare('SELECT * FROM queue_items WHERE ticket=?').get(ticket) as QueueRow
  }
  private publish(row: QueueRow) {
    this.hub.append(row.chat_id, 'receipt', receipt(row))
  }

  enqueue(chatId: string, user: string, input: Enqueue): Receipt {
    const { clientMessageId, text, quote, attachments, draftRevision, metadata } = input
    const hash = createHash('sha256').update(JSON.stringify([text, quote, attachments, metadata])).digest('hex')
    const result = transaction(this.db, () => {
      const known = this.db.prepare('SELECT * FROM queue_items WHERE chat_id=? AND author=? AND client_id=?')
        .get(chatId, user, clientMessageId) as QueueRow | undefined
      if (known) {
        if (known.input_hash !== hash) throw new HttpError(409, 'clientMessageId already has different content')
        return receipt(known)
      }
      if (!text.trim() && !attachments.length) throw new HttpError(400, 'Message or image required')
      for (const id of attachments) {
        if (!this.files.owns(user, id)) throw new HttpError(404, 'Attachment not found')
      }
      const ticket = randomUUID()
      const messageId = randomUUID()
      const now = Date.now()
      this.db.prepare(`INSERT INTO messages(id,chat_id,author,role,text,quote_id,quote_text,created_at)
        VALUES (?,?,?,'user',?,?,?,?)`).run(messageId, chatId, user, text, quote?.messageId ?? null, quote?.text ?? null, now)
      const link = this.db.prepare('INSERT INTO message_attachments VALUES (?,?,?)')
      attachments.forEach((id, index) => link.run(messageId, id, index))
      this.db.prepare(`INSERT INTO queue_items(ticket,chat_id,author,client_id,message_id,input_hash,metadata,status)
        VALUES (?,?,?,?,?,?,?,'queued')`).run(ticket, chatId, user, clientMessageId, messageId, hash, metadata ? JSON.stringify(metadata) : null)
      this.db.prepare('UPDATE chats SET updated_at=? WHERE id=?').run(now, chatId)
      this.hub.append(chatId, 'message', messageById(this.db, messageId))
      if (draftRevision !== undefined && readDraft(this.db, user, chatId).revision === draftRevision) {
        const draft = storeDraft(this.db, user, chatId, { revision: draftRevision, text: '', quote: null, attachments: [] })
        this.hub.append(chatId, 'draft', draft, user)
      }
      return receipt(this.get(ticket))
    })
    this.hub.notify()
    this.kick(chatId)
    return result
  }

  recover() {
    transaction(this.db, () => {
      const interrupted = this.db.prepare(`SELECT * FROM queue_items
        WHERE started_at IS NOT NULL AND finished_at IS NULL`).all() as QueueRow[]
      for (const item of interrupted) {
        this.db.prepare(`UPDATE queue_items SET status=?,outcome='interrupted',finished_at=?
          WHERE ticket=?`).run(item.status === 'delivered' ? 'delivered' : 'uncertain', Date.now(), item.ticket)
        this.publish(this.get(item.ticket))
        this.hub.append(item.chat_id, 'progress', null)
      }
    })
    this.hub.notify()
    for (const row of this.db.prepare("SELECT DISTINCT chat_id FROM queue_items WHERE status='queued'").all()) {
      this.kick(String(row.chat_id))
    }
  }

  retry(chatId: string, user: string, ticket: string, confirm: boolean) {
    const result = transaction(this.db, () => {
      const row = this.get(ticket)
      if (!row || row.chat_id !== chatId || row.author !== user) throw new HttpError(404, 'Ticket not found')
      if (row.status !== 'uncertain') return receipt(row)
      if (!row.retry_safe && !confirm) {
        throw new HttpError(409, 'Delivery is uncertain. Confirm replay of the same ticket.', { receipt: receipt(row) })
      }
      this.db.prepare(`UPDATE queue_items SET status='queued',outcome='pending',started_at=NULL,finished_at=NULL,
        native_id=NULL,retry_safe=0 WHERE ticket=?`).run(ticket)
      const retried = this.get(ticket)
      this.publish(retried)
      return receipt(retried)
    })
    this.hub.notify()
    this.kick(chatId)
    return result
  }

  async changeProfile(chatId: string, profileId: string, effort: string | null, model: string | null, carry: boolean) {
    const worker = this.workers.get(chatId)
    await worker?.control?.catch(() => {})
    const chat = chatById(this.db, chatId)!
    const profile = this.config.profiles[profileId]
    const changed = chat.profile_id !== profileId ||
      (chat.selected_model ?? this.config.profiles[chat.profile_id]?.model ?? null) !== (model ?? profile.model ?? null)
    if (!changed && chat.effort === effort) return
    transaction(this.db, () => {
      if (this.hasWork(chatId) || worker?.background || worker?.dependent.size || worker?.approvals.size) {
        throw new HttpError(409, 'Wait for the current queue to finish')
      }
      if (changed) {
        const context = carry ? confirmedContext(this.db, chatId, 6000)
          .map(({ role, content }) => `${role}: ${content}`).join('\n\n') : ''
        this.db.prepare('UPDATE session_segments SET writable=0 WHERE chat_id=? AND writable=1').run(chatId)
        this.db.prepare('DELETE FROM chat_usage WHERE chat_id=?').run(chatId)
        this.db.prepare('DELETE FROM goals WHERE chat_id=?').run(chatId)
        this.hub.append(chatId, 'goal', null)
        this.createSegment(chatId, profileId, profile.driver, model ?? profile.model ?? null, context || null)
      }
      this.db.prepare('UPDATE chats SET profile_id=?,effort=?,selected_model=? WHERE id=?').run(profileId, effort, model, chatId)
      this.hub.append(chatId, 'chat', {})
    })
    if (worker) await this.closeSession(chatId, worker)
    this.hub.notify()
  }

  state(chatId: string) { return this.workers.get(chatId)?.sleep.state ?? 'asleep' }
  approvals(chatId: string) { return [...(this.workers.get(chatId)?.approvals.values() ?? [])] }
  account(profileId: string) { return this.accounts.get(profileId) ?? null }

  async replyToApproval(chatId: string, requestId: string, decision: ApprovalDecision) {
    const worker = this.workers.get(chatId)
    if (!worker?.approvals.has(requestId) || !worker.session?.replyToApproval) throw new HttpError(409, 'Approval is no longer pending')
    await worker.session.replyToApproval(requestId, decision)
  }

  goalSnapshot(chatId: string) {
    return this.db.prepare('SELECT text,status,updated_at AS updatedAt FROM goals WHERE chat_id=?').get(chatId) as Goal | undefined ?? null
  }

  private storeGoal(chatId: string, goal: Goal | null) {
    transaction(this.db, () => {
      if (!goal) this.db.prepare('DELETE FROM goals WHERE chat_id=?').run(chatId)
      else this.db.prepare(`INSERT INTO goals VALUES (?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET
        text=excluded.text,status=excluded.status,updated_at=excluded.updated_at`)
        .run(chatId, goal.text, goal.status, goal.updatedAt)
      this.hub.append(chatId, 'goal', goal)
    })
    this.hub.notify()
  }

  goal(chatId: string, action: GoalAction, native: boolean) {
    const worker = this.worker(chatId)
    worker.controls++
    worker.sleep.activity()
    const previous = worker.control
    const task = (async () => {
      await previous?.catch(() => {})
      const old = this.goalSnapshot(chatId)
      if (native) {
        if ((action.type === 'get' || action.type === 'clear') && !worker.session && !this.currentSegment(chatId)?.native_id) {
          if (action.type === 'clear') this.storeGoal(chatId, null)
          return action.type === 'clear' ? null : old
        }
        const session = await this.openSession(chatId, worker)
        if (!session.goal) throw new HttpError(409, 'Native goal is unavailable')
        return session.goal(action)
      }
      if (action.type === 'get') return old
      const goal = action.type === 'set' ? action.goal : action.type === 'clear' || !old ? null
        : { ...old, status: action.type === 'pause' ? 'paused' as const : 'active' as const, updatedAt: Date.now() }
      this.storeGoal(chatId, goal)
      return goal
    })().finally(() => {
      worker.controls--
      if (worker.control === task) worker.control = undefined
      this.watch(chatId, worker)
    })
    worker.control = task
    return task
  }

  progress(chatId: string) {
    return this.workers.get(chatId)?.active?.progress ?? null
  }

  async stop(chatId: string, ticket: string) {
    const worker = this.workers.get(chatId)
    const active = worker?.active
    if (!active || active.row.ticket !== ticket) return false
    active.stopped = true
    active.wait.abort()
    if (worker.session) await worker.session.interrupt(this.turnId(active.row))
    return true
  }

  private ephemera(chatId: string, kind: string, value: unknown) {
    this.hub.append(chatId, kind, value)
    this.hub.notify()
  }

  private worker(chatId: string) {
    let worker = this.workers.get(chatId)
    if (!worker) {
      worker = { generation: 0, delta: '', controls: 0, background: false, dependent: new Set(), approvals: new Map(),
        sleep: new Sleep(this.config.idleMs, state => this.ephemera(chatId, 'sleep', state)) }
      this.workers.set(chatId, worker)
    }
    return worker
  }

  private hasWork(chatId: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM queue_items WHERE chat_id=? AND
      (status='queued' OR (started_at IS NOT NULL AND finished_at IS NULL)) LIMIT 1`).get(chatId))
  }

  private watch(chatId: string, worker: ChatWorker) {
    worker.sleep.watch(() => !this.stopping && !worker.running && !worker.controls && !worker.active &&
      !worker.approvals.size && !worker.background && !worker.dependent.size && !this.hasWork(chatId),
    () => { void this.closeSession(chatId, worker) })
    this.cleanWorker(chatId, worker)
  }

  private cleanWorker(chatId: string, worker: ChatWorker) {
    if (!worker.running && !worker.controls && !worker.closing && !worker.opening && !worker.session &&
      this.workers.get(chatId) === worker) this.workers.delete(chatId)
  }

  private kick(chatId: string) {
    if (this.stopping) return
    const worker = this.worker(chatId)
    if (worker.running || !this.hasWork(chatId)) { this.cleanWorker(chatId, worker); return }
    worker.sleep.activity()
    worker.running = new Promise<void>(resolve => setImmediate(resolve)).then(() => this.run(chatId, worker))
      .catch(error => {
        console.error('Queue storage or worker error:', error instanceof Error ? error.name : 'unknown')
        // The persisted dispatch record is recovered on the next startup.
      }).finally(() => {
        worker.running = undefined
        this.watch(chatId, worker)
      })
  }

  private currentSegment(chatId: string) {
    return this.db.prepare(`SELECT * FROM session_segments WHERE chat_id=? AND writable=1 ORDER BY id DESC LIMIT 1`)
      .get(chatId) as Segment | undefined
  }

  private createSegment(chatId: string, profileId: string, driver: DriverName, model: string | null, carry: string | null) {
    const id = this.db.prepare(`INSERT INTO session_segments(chat_id,profile_id,driver,selected_model,carry_text,created_at)
      VALUES (?,?,?,?,?,?)`).run(chatId, profileId, driver, model, carry, Date.now()).lastInsertRowid
    return { id: Number(id), profile_id: profileId, native_id: null, driver, selected_model: model, carry_text: carry, carry_sent: 0 }
  }

  private segment(chatId: string) {
    const chat = chatById(this.db, chatId)!
    const profile = this.config.profiles[chat.profile_id]
    const current = this.currentSegment(chatId)
    const model = chat.selected_model ?? profile?.model ?? null
    if (current && current.profile_id === profile?.id && current.driver === profile.driver &&
      (current.selected_model === model || current.selected_model === null)) {
      if (current.selected_model !== model) this.db.prepare('UPDATE session_segments SET selected_model=? WHERE id=?').run(model, current.id)
      return current
    }
    return transaction(this.db, () => {
      if (current) this.db.prepare('UPDATE session_segments SET writable=0 WHERE id=?').run(current.id)
      return this.createSegment(chatId, chat.profile_id, profile?.driver ?? 'agy', model, null)
    })
  }

  private async openSession(chatId: string, worker: ChatWorker) {
    await worker.closing
    if (worker.session) return worker.session
    if (worker.opening) return worker.opening
    const chat = chatById(this.db, chatId)!
    const profile = this.config.profiles[chat.profile_id]
    if (!profile || this.stopping) throw new Error('Configured profile is unavailable')
    const segment = worker.segment = this.segment(chatId)
    worker.sleep.transition('starting')
    const generation = ++worker.generation
    worker.opening = this.drivers[profile.driver].open({ chatId, cwd: profile.cwd, profile, model: chat.selected_model ?? profile.model,
      effort: chat.effort ?? profile.effort, generation, segmentId: segment.id },
    segment.native_id ? { id: segment.native_id, profileId: profile.id } : undefined).then(session => {
      worker.session = session
      worker.stream = this.consume(chatId, worker, session, generation)
      return session
    }).catch(error => {
      worker.sleep.transition('asleep')
      throw error
    }).finally(() => { worker.opening = undefined })
    return worker.opening
  }

  private claim(chatId: string) {
    return transaction(this.db, () => {
      const row = this.db.prepare(`SELECT ticket FROM queue_items WHERE chat_id=? AND status='queued'
        ORDER BY position LIMIT 1`).get(chatId)
      if (!row) return
      const ticket = String(row.ticket)
      this.db.prepare(`UPDATE queue_items SET status='dispatching',attempt=attempt+1,started_at=?
        WHERE ticket=?`).run(Date.now(), ticket)
      const active = this.get(ticket)
      this.publish(active)
      return active
    })
  }

  private async run(chatId: string, worker: ChatWorker) {
    await worker.closing
    while (!this.stopping) {
      await worker.control?.catch(() => {})
      await worker.session?.waitUntilIdle?.(this.shutdown.signal).catch(() => {})
      if (this.stopping) break
      const row = this.claim(chatId)
      if (!row) break
      const progress = { ticket: row.ticket, startedAt: row.started_at!, action: 'Запускаем агент',
        stepCount: 0, activeToolCount: 0 }
      const segment = this.segment(chatId)
      this.db.prepare('UPDATE messages SET segment_id=? WHERE id=?').run(segment.id, row.message_id)
      let done!: Active['done']
      const completed = new Promise<End>(resolve => { done = resolve })
      const active: Active = { row, segment, stopped: false, wait: new AbortController(), done, progress }
      worker.active = active
      this.hub.append(chatId, 'progress', progress)
      this.hub.notify()
      let sent = false
      try {
        const session = await this.openSession(chatId, worker)
        await session.waitUntilIdle?.(active.wait.signal).catch(() => {})
        if (active.stopped || this.stopping) done({ outcome: 'interrupted', text: '', safeToRetry: true })
        else {
          const input = messageById(this.db, row.message_id)!
          const goal = this.goalSnapshot(chatId)
          const context = segment.driver === 'openai-compat' || !segment.carry_sent ? segment.carry_text : null
          sent = true
          await session.send({ id: this.turnId(row), messageId: row.message_id, text: input.text, quote: input.quote,
            attachments: attachmentIds(this.db, row.message_id).map(id => ({ id, path: this.files.path(id) })),
            context: context ?? undefined, goal: segment.driver !== 'codex' && goal?.status === 'active' ? goal.text : undefined })
        }
      } catch {
        done({ outcome: 'failed', text: '', safeToRetry: !sent })
        await this.closeSession(chatId, worker)
      }
      const end = await completed
      clearTimeout(worker.flush)
      worker.flush = undefined
      worker.delta = ''
      worker.active = undefined
      transaction(this.db, () => {
        const item = this.get(row.ticket)
        const status = item.status === 'delivered' ? 'delivered' : 'uncertain'
        this.db.prepare('UPDATE queue_items SET status=?,outcome=?,finished_at=?,retry_safe=? WHERE ticket=?')
          .run(status, end.outcome, Date.now(), Number(end.safeToRetry), row.ticket)
        if (end.text) this.saveAnswer(chatId, segment.id, end.text)
        this.publish(this.get(row.ticket))
        this.hub.append(chatId, 'progress', null)
      })
      this.hub.notify()
      if (segment.driver === 'claude') await this.closeSession(chatId, worker)
      if (!this.hasWork(chatId)) break
    }
  }

  private turnId(row: QueueRow) { return `${row.ticket}:${row.attempt}` }

  private async consume(chatId: string, worker: ChatWorker, session: DriverSession, generation: number) {
    try {
      for await (const event of session.events) {
        if (event.generation !== generation || worker.session !== session) continue
        this.onEvent(chatId, worker, event)
      }
    } catch {
      // A broken event pipe cannot confirm delivery.
    } finally {
      if (worker.session === session) {
        worker.active?.done({ outcome: worker.active?.stopped ? 'interrupted' : 'failed', text: '', safeToRetry: false })
        void this.closeSession(chatId, worker)
      }
    }
  }

  private onEvent(chatId: string, worker: ChatWorker, event: DriverEvent) {
    const active = worker.active
    const segment = worker.segment!
    if (event.type === 'ready') {
      this.db.prepare(`UPDATE session_segments SET native_id=coalesce(?,native_id),model=coalesce(?,model) WHERE id=?`)
        .run(event.nativeId ?? null, event.model ?? null, segment.id)
      worker.sleep.transition('warm')
      this.ephemera(chatId, 'ready', { model: event.model ?? null })
      return
    }
    if (event.type === 'account') {
      this.accounts.set(segment.profile_id, event.account)
      this.ephemera(chatId, 'account', {})
      return
    }
    if (event.type === 'background') {
      worker.background = event.busy
      this.watch(chatId, worker)
      return
    }
    if (event.type === 'backgroundEnd') {
      if (event.text) this.saveAnswer(chatId, segment.id, event.text)
      this.hub.notify()
      return
    }
    if (event.type === 'approvalRequired' || event.type === 'approvalResolved') {
      if (event.type === 'approvalRequired') worker.approvals.set(event.requestId, { requestId: event.requestId, action: event.action })
      else worker.approvals.delete(event.requestId)
      this.ephemera(chatId, 'approval', this.approvals(chatId))
      this.watch(chatId, worker)
      return
    }
    if (event.type === 'goal') {
      this.storeGoal(chatId, event.goal)
      return
    }
    if (event.type === 'delegate') {
      const d = event.delegate
      if (d.status !== 'running') worker.dependent.delete(d.id)
      else if (event.dependent) worker.dependent.add(d.id)
      this.db.prepare(`INSERT INTO delegates VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(chat_id,id) DO UPDATE SET
        title=excluded.title,status=excluded.status,finished_at=excluded.finished_at,detail=excluded.detail
        WHERE delegates.status='running'`)
        .run(chatId, d.id, d.title, d.status, d.messageId ?? active?.row.message_id ?? null, d.startedAt, d.finishedAt, d.detail)
      this.ephemera(chatId, 'delegate', { id: d.id })
      this.watch(chatId, worker)
      return
    }
    if (event.type === 'usage') {
      const now = Date.now()
      this.db.prepare(`INSERT INTO chat_usage VALUES (?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET
        used=excluded.used,context_limit=excluded.context_limit,updated_at=excluded.updated_at`)
        .run(chatId, event.used, event.limit, now)
      this.ephemera(chatId, 'usage', { used: event.used, limit: event.limit, updatedAt: now })
      return
    }
    if (!active || event.turnId !== this.turnId(active.row)) return
    if (event.type === 'accepted') {
      transaction(this.db, () => {
        this.db.prepare("UPDATE queue_items SET status='delivered',native_id=? WHERE ticket=? AND attempt=?")
          .run(event.nativeId ?? null, active.row.ticket, active.row.attempt)
        this.db.prepare('UPDATE session_segments SET carry_sent=1 WHERE id=?').run(segment.id)
        this.publish(this.get(active.row.ticket))
      })
    } else if (event.type === 'textDelta') {
      worker.delta += event.text
      worker.flush ??= setTimeout(() => {
        worker.flush = undefined
        if (!worker.active || !worker.delta) return
        this.hub.append(chatId, 'delta', { ticket: active.row.ticket, text: worker.delta })
        worker.delta = ''
        this.hub.notify()
      }, 45)
    } else if (event.type === 'toolStep') {
      Object.assign(active.progress, { action: event.action, stepCount: event.stepCount, activeToolCount: event.activeToolCount })
      this.hub.append(chatId, 'progress', active.progress)
    } else if (event.type === 'turnEnd') active.done(event)
    this.hub.notify()
  }

  private saveAnswer(chatId: string, segmentId: number, text: string) {
    const id = randomUUID()
    const now = Date.now()
    this.db.prepare(`INSERT INTO messages(id,chat_id,segment_id,role,text,created_at)
      VALUES (?,?,?,'assistant',?,?)`).run(id, chatId, segmentId, text, now)
    this.db.prepare('UPDATE chats SET updated_at=? WHERE id=?').run(now, chatId)
    this.hub.append(chatId, 'message', messageById(this.db, id))
  }

  private closeSession(chatId: string, worker: ChatWorker) {
    if (worker.closing) return worker.closing
    const session = worker.session
    if (!session) return Promise.resolve()
    worker.sleep.activity()
    worker.sleep.transition('closing')
    worker.session = undefined
    const stream = worker.stream
    worker.closing = Promise.resolve().then(() => session.close()).catch(() => {}).then(() => stream).finally(() => {
      worker.closing = undefined
      worker.stream = undefined
      worker.segment = undefined
      worker.background = false
      worker.dependent.clear()
      if (worker.approvals.size) {
        worker.approvals.clear()
        this.ephemera(chatId, 'approval', [])
      }
      worker.sleep.transition('asleep')
      this.cleanWorker(chatId, worker)
    })
    return worker.closing
  }

  async close() {
    this.stopping = true
    this.shutdown.abort()
    await Promise.all([...this.workers.entries()].map(async ([chatId, worker]) => {
      worker.sleep.activity()
      if (worker.active) {
        const active = worker.active
        active.stopped = true
        active.wait.abort()
        await worker.session?.interrupt(this.turnId(active.row)).catch(() => {})
        active.done({ outcome: 'interrupted', text: '', safeToRetry: false })
      }
      await worker.control?.catch(() => {})
      await worker.running
      await this.closeSession(chatId, worker)
    }))
  }
}

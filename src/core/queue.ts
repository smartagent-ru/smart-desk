import { createHash, randomUUID } from 'node:crypto'
import type { Driver, DriverEvent, DriverSession } from '../drivers/types.js'
import type { Goal, Progress, Quote, Receipt, TurnOutcome } from '../shared/protocol.js'
import type { Attachments } from '../storage/attachments.js'
import { transaction, type Db } from '../storage/db.js'
import { attachmentIds, chatById, messageById, readDraft, receipt, storeDraft, type QueueRow } from '../storage/history.js'
import type { Config } from './config.js'
import { HttpError } from './errors.js'
import type { Hub } from './hub.js'

export type Enqueue = {
  text: string; clientMessageId: string; attachments: string[]; quote: Quote | null; draftRevision?: number
  metadata?: { sender?: string; replyAddress?: string }
}
type Segment = { id: number; native_id: string | null; profile_id: string }
type Active = { row: QueueRow; segment: Segment; stopped: boolean; done: (end: End) => void; progress: Progress }
type End = { outcome: Exclude<TurnOutcome, 'pending'>; text: string; safeToRetry: boolean }
type ChatWorker = { running?: Promise<void>; session?: DriverSession; active?: Active; generation: number;
  idle?: NodeJS.Timeout; closing?: Promise<void>; stream?: Promise<void>; delta: string; flush?: NodeJS.Timeout }

export class Queue {
  private readonly workers = new Map<string, ChatWorker>()
  private stopping = false
  constructor(private readonly db: Db, private readonly hub: Hub, private readonly files: Attachments,
    private readonly driver: Driver, private readonly config: Config) {}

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

  async changeProfile(chatId: string, profileId: string, effort: string | null) {
    const chat = chatById(this.db, chatId)!
    if (chat.profile_id === profileId && chat.effort === effort) return
    transaction(this.db, () => {
      const queued = this.db.prepare(`SELECT 1 FROM queue_items WHERE chat_id=? AND
        (status='queued' OR (started_at IS NOT NULL AND finished_at IS NULL)) LIMIT 1`).get(chatId)
      if (queued) throw new HttpError(409, 'Wait for the current queue to finish')
      if (chat.profile_id !== profileId) {
        this.db.prepare('UPDATE session_segments SET writable=0 WHERE chat_id=? AND writable=1').run(chatId)
        this.db.prepare('DELETE FROM chat_usage WHERE chat_id=?').run(chatId)
      }
      this.db.prepare('UPDATE chats SET profile_id=?,effort=? WHERE id=?').run(profileId, effort, chatId)
      this.hub.append(chatId, 'chat', {})
    })
    const worker = this.workers.get(chatId)
    if (worker) await this.closeSession(worker)
    this.hub.notify()
  }

  isWarm(chatId: string) {
    return Boolean(this.workers.get(chatId)?.session)
  }

  progress(chatId: string) {
    return this.workers.get(chatId)?.active?.progress ?? null
  }

  async stop(chatId: string, ticket: string) {
    const worker = this.workers.get(chatId)
    const active = worker?.active
    if (!active || active.row.ticket !== ticket) return false
    active.stopped = true
    if (worker.session) await worker.session.interrupt(this.turnId(active.row))
    return true
  }

  private kick(chatId: string) {
    if (this.stopping) return
    let worker = this.workers.get(chatId)
    if (!worker) {
      worker = { generation: 0, delta: '' }
      this.workers.set(chatId, worker)
    }
    clearTimeout(worker.idle)
    if (worker.running) return
    const current = worker
    current.running = new Promise<void>(resolve => setImmediate(resolve)).then(() => this.run(chatId, current))
      .catch(error => {
        console.error('Queue storage or worker error:', error instanceof Error ? error.name : 'unknown')
        // The persisted dispatch record is recovered on the next startup.
      }).finally(() => {
        current.running = undefined
        if (!this.stopping) current.idle = setTimeout(() => {
          void this.closeSession(current).finally(() => {
            if (!current.running && !current.session) this.workers.delete(chatId)
          })
        }, this.config.idleMs)
      })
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
    const chat = chatById(this.db, chatId)!
    const profile = this.config.profiles[chat.profile_id]
    while (!this.stopping) {
      const row = this.claim(chatId)
      if (!row) break
      const progress = { ticket: row.ticket, startedAt: row.started_at!, action: 'Запускаем агент',
        stepCount: 0, activeToolCount: 0 }
      let segment = this.db.prepare(`SELECT id,native_id,profile_id FROM session_segments
        WHERE chat_id=? AND writable=1 AND profile_id=? ORDER BY id DESC LIMIT 1`)
        .get(chatId, chat.profile_id) as Segment | undefined
      if (!segment) {
        const id = this.db.prepare('INSERT INTO session_segments(chat_id,profile_id,created_at) VALUES (?,?,?)')
          .run(chatId, chat.profile_id, Date.now()).lastInsertRowid
        segment = { id: Number(id), native_id: null, profile_id: chat.profile_id }
      }
      this.db.prepare('UPDATE messages SET segment_id=? WHERE id=?').run(segment.id, row.message_id)
      let done!: Active['done']
      const completed = new Promise<End>(resolve => { done = resolve })
      const active: Active = { row, segment, stopped: false, done, progress }
      worker.active = active
      this.hub.append(chatId, 'progress', progress)
      this.hub.notify()
      let sent = false
      try {
        if (!profile) throw new Error('Configured profile is unavailable')
        if (!worker.session) {
          const generation = ++worker.generation
          worker.session = await this.driver.open({ chatId, cwd: profile.cwd, profile, model: profile.model,
            effort: chat.effort ?? profile.effort, generation }, segment.native_id ? { id: segment.native_id, profileId: profile.id } : undefined)
          worker.stream = this.consume(chatId, worker, worker.session, generation)
        }
        if (active.stopped || this.stopping) done({ outcome: 'interrupted', text: '', safeToRetry: true })
        else {
          const input = messageById(this.db, row.message_id)!
          const goal = this.db.prepare("SELECT text FROM goals WHERE chat_id=? AND status='active'").get(chatId)
          sent = true
          await worker.session.send({ id: this.turnId(row), text: input.text, quote: input.quote,
            attachments: attachmentIds(this.db, row.message_id).map(id => ({ id, path: this.files.path(id) })),
            goal: goal ? String(goal.text) : undefined })
        }
      } catch {
        done({ outcome: 'failed', text: '', safeToRetry: !sent })
        await this.closeSession(worker)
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
        if (end.text) {
          const id = randomUUID()
          const now = Date.now()
          this.db.prepare(`INSERT INTO messages(id,chat_id,segment_id,role,text,created_at)
            VALUES (?,?,?,'assistant',?,?)`).run(id, chatId, segment.id, end.text, now)
          this.db.prepare('UPDATE chats SET updated_at=? WHERE id=?').run(now, chatId)
          this.hub.append(chatId, 'message', messageById(this.db, id))
        }
        this.publish(this.get(row.ticket))
        this.hub.append(chatId, 'progress', null)
      })
      this.hub.notify()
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
        worker.session = undefined
        worker.active?.done({ outcome: 'failed', text: '', safeToRetry: false })
        await session.close()
      }
    }
  }

  private onEvent(chatId: string, worker: ChatWorker, event: DriverEvent) {
    const active = worker.active
    if (!active || (event.type !== 'ready' && event.turnId !== this.turnId(active.row))) return
    if (event.type === 'ready') {
      if (event.nativeId) this.db.prepare('UPDATE session_segments SET native_id=?,model=? WHERE id=?')
        .run(event.nativeId, event.model ?? null, active.segment.id)
      this.hub.append(chatId, 'ready', { model: event.model ?? null })
    } else if (event.type === 'accepted') {
      transaction(this.db, () => {
        this.db.prepare("UPDATE queue_items SET status='delivered',native_id=? WHERE ticket=? AND attempt=?")
          .run(event.nativeId ?? null, active.row.ticket, active.row.attempt)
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
    } else if (event.type === 'usage') {
      const now = Date.now()
      this.db.prepare(`INSERT INTO chat_usage VALUES (?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET
        used=excluded.used,context_limit=excluded.context_limit,updated_at=excluded.updated_at`)
        .run(chatId, event.used, event.limit, now)
      this.hub.append(chatId, 'usage', { used: event.used, limit: event.limit, updatedAt: now })
    } else if (event.type === 'delegate') {
      const d = event.delegate
      this.db.prepare(`INSERT INTO delegates VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(chat_id,id) DO UPDATE SET
        title=excluded.title,status=excluded.status,finished_at=excluded.finished_at,detail=excluded.detail
        WHERE delegates.status='running'`)
        .run(chatId, d.id, d.title, d.status, d.messageId ?? active.row.message_id, d.startedAt, d.finishedAt, d.detail)
      this.hub.append(chatId, 'delegate', { id: d.id })
    } else if (event.type === 'goal') {
      const goal: Goal | null = event.goal
      this.hub.append(chatId, 'goal', goal)
    } else if (event.type === 'turnEnd') active.done(event)
    this.hub.notify()
  }

  private closeSession(worker: ChatWorker) {
    const session = worker.session
    if (!session) return worker.closing ?? Promise.resolve()
    worker.session = undefined
    worker.closing = session.close().then(() => worker.stream).catch(() => {}).then(() => {
      worker.closing = undefined
    })
    return worker.closing
  }

  async close() {
    this.stopping = true
    await Promise.all([...this.workers.values()].map(async worker => {
      clearTimeout(worker.idle)
      if (worker.active) {
        worker.active.stopped = true
        await worker.session?.interrupt(this.turnId(worker.active.row))
      }
      await worker.running
      await this.closeSession(worker)
    }))
  }
}

import { bridgeRoute, sendLegacy } from '../adapters/legacy-bridge.js'
import { createHash, randomUUID } from 'node:crypto'
import type { ApprovalDecision, Driver, DriverEvent, DriverSession, GoalAction, TurnInput } from '../drivers/types.js'
import { isMissingSessionMessage } from '../drivers/agy.js'
import type { Account, Approval, Goal, ProcessProbe, Progress, Quote, Receipt, QueueView, Sender, ToolStep } from '../shared/protocol.js'
import type { Attachments } from '../storage/attachments.js'
import { bridgeStage, transaction, type Db } from '../storage/db.js'
import { attachmentIds, canAccessChat, chatById, messageById, readDraft, receipt, storeChatUsage, storeDraft, type QueueRow } from '../storage/history.js'
import { allowed, type Config, type DriverName } from './config.js'
import { userById } from '../storage/users.js'
import { classifySender } from '../storage/senders.js'
import { buildCarryText, refreshChatSummary, storeChatSummary } from '../storage/context.js'
import { AgyFailover, agyChatLoad, agySnapshotAccount, evaluateAgyAccountQuota, isAgyFailoverError,
  profileSupportsModel, selectAlternativeAgyProfile } from './agy-failover.js'
import { Sleep } from './sleep.js'
import { HttpError } from './errors.js'
import type { Hub } from './hub.js'
import { probeProcessAsync, type ProbeTarget } from './process-probe.js'

export type QueueWatchdogOptions = {
  silentCommandTimeoutMs?: number
  probe?: (target: ProbeTarget) => Promise<ProcessProbe>
  intervalMs?: number
  autoRetryDelayMs?: number
}

export type Enqueue = {
  text: string; clientMessageId: string; attachments: string[]; quote: Quote | null; draftRevision?: number
  urgent?: boolean
  preempt?: boolean
  attribution?: Sender
  metadata?: { sender?: string; replyAddress?: string }
}
type Segment = { id: number; native_id: string | null; driver: DriverName; profile_id: string; model: string | null
  selected_model: string | null; carry_text: string | null; carry_sent: number }
type Active = { row: QueueRow; segment: Segment; isCompact: boolean; nativeCompact: boolean; nativeId?: string;
  stopped: boolean; preemptedByUrgent?: boolean; accumulatedText: string; wait: AbortController;
  done: (end: End) => void; progress: Progress; steps: Map<string, ToolStep>; toolStarted: boolean }
type End = Pick<Extract<DriverEvent, { type: 'turnEnd' }>, 'outcome' | 'text' | 'safeToRetry' | 'quotaExhausted' | 'failureKind' | 'toolSteps'>
type ChatWorker = { running?: Promise<void>; session?: DriverSession; active?: Active; generation: number;
  sleep: Sleep; closing?: Promise<void>; opening?: Promise<DriverSession>; stream?: Promise<void>
  control?: Promise<unknown>; restarting?: Promise<void>; controls: number; segment?: Segment; background: boolean; dependent: Set<string>
  approvals: Map<string, Approval>; delegates: Map<string, string>; delta: string; flush?: NodeJS.Timeout }

const maxAgyFailoverAttempts = 5
const defaultAutoRetryDelayMs = 3000

function parseAutoRetryDelayMs(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

export class Queue {
  private readonly workers = new Map<string, ChatWorker>()
  private stopping = false
  private restartRecovery = false
  private readonly shutdown = new AbortController()
  private readonly freshProcesses = new Set<string>()
  private readonly accounts = new Map<string, Account | null>()
  private readonly silentCommandTimeoutMs: number
  private readonly autoRetryDelayMs: number
  private readonly probe: (target: ProbeTarget) => Promise<ProcessProbe>
  private readonly consecutiveWatchdogStops = new Map<string, number>()
  private watchdogTimer?: NodeJS.Timeout
  private watchdogRunning = false
  constructor(private readonly db: Db, private readonly hub: Hub, private readonly files: Attachments,
    private readonly drivers: Record<DriverName, Driver>, private readonly config: Config,
    private readonly legacy?: { beforeSend: (sourceId: string) => Promise<void>;
      afterSend: (sourceId: string, accepted: boolean) => void },
    watchdog?: QueueWatchdogOptions, private readonly agyFailover = new AgyFailover(config)) {
    this.silentCommandTimeoutMs = watchdog?.silentCommandTimeoutMs ?? config.silentCommandTimeoutMs ?? 0
    this.autoRetryDelayMs = watchdog?.autoRetryDelayMs ?? parseAutoRetryDelayMs(process.env.COCKPIT_AUTO_RETRY_DELAY_MS) ?? defaultAutoRetryDelayMs
    this.probe = watchdog?.probe ?? probeProcessAsync
    if (this.silentCommandTimeoutMs > 0) {
      const intervalMs = watchdog?.intervalMs ?? 60_000
      this.watchdogTimer = setInterval(() => { void this.checkSilentTurns() }, intervalMs)
      this.watchdogTimer.unref()
    }
  }

  private bridgeRoute(chatId: string) {
    for (const source of this.config.sources) {
      if (source.chatId !== chatId) continue
      const route = bridgeRoute(this.db, source)
      if (route) return route
    }
  }

  bridgePrefs(chat: NonNullable<ReturnType<typeof chatById>>) {
    const nativeId = this.bridgeRoute(chat.id)?.nativeId
    const bridgeAvailable = nativeId !== undefined
    const bridgeEnabled = bridgeAvailable && chat.bridge_enabled !== 0
    return { bridgeAvailable, bridgeEnabled, bridgeNativeId: nativeId }
  }

  prepareRestartRecovery() {
    this.restartRecovery = true
  }

  private get(ticket: string) {
    return this.db.prepare('SELECT * FROM queue_items WHERE ticket=?').get(ticket) as QueueRow
  }
  private publish(row: QueueRow) {
    this.hub.append(row.chat_id, 'receipt', receipt(row))
  }

  enqueue(chatId: string, user: string, input: Enqueue, scheduledId?: string): Receipt {
    const { clientMessageId, text, quote, attachments, draftRevision, metadata, urgent = false } = input
    // Keep idempotency keys issued before priority was added valid.
    const senderLabel = userById(this.db, user)?.displayName ?? this.config.displayNames[user] ?? user
    const attribution = input.attribution ?? (scheduledId ? { senderKind: 'human', senderLabel } : classifySender('user', text, senderLabel))
    const shouldPreempt = urgent && (input.preempt ?? (user !== 'system' && attribution.senderKind !== 'script'))
    const fields = [text, quote, attachments, metadata]
    const hashed = input.attribution && input.attribution.senderKind !== 'human' ? [...fields, input.attribution] : fields
    const hash = createHash('sha256').update(JSON.stringify(urgent ? [...hashed, true] : hashed)).digest('hex')
    const result = transaction(this.db, () => {
      if (scheduledId) {
        const pending = this.db.prepare(`SELECT 1 FROM scheduled_messages
          WHERE id=? AND chat_id=? AND owner=? AND status='pending' AND run_at<=?`).get(scheduledId, chatId, user, Date.now())
        const chat = chatById(this.db, chatId)
        if (!pending) throw new HttpError(409, 'Scheduled message is no longer pending')
        const account = userById(this.db, user)
        if (!chat || chat.deleted_at !== null || (account
          ? account.role === 'viewer' || !canAccessChat(account, chat) : !allowed(this.config, user, chat))) {
          throw new HttpError(404, 'Scheduled message is no longer available')
        }
      }
      const markSent = (ticket: string) => {
        if (!scheduledId) return
        this.db.prepare("UPDATE scheduled_messages SET status='sent',ticket=? WHERE id=?").run(ticket, scheduledId)
        this.hub.append(chatId, 'scheduled', {}, user)
      }
      const known = this.db.prepare('SELECT * FROM queue_items WHERE chat_id=? AND author=? AND client_id=?')
        .get(chatId, user, clientMessageId) as QueueRow | undefined
      if (known) {
        if (known.input_hash !== hash) throw new HttpError(409, 'clientMessageId already has different content')
        markSent(known.ticket)
        return { receipt: receipt(known), inserted: false, row: known }
      }
      if (!text.trim() && !attachments.length) throw new HttpError(400, 'Message or attachment required')
      for (const id of attachments) {
        if (!this.files.owns(user, id)) throw new HttpError(404, 'Attachment not found')
      }
      const chat = chatById(this.db, chatId)
      const route = chat && chat.bridge_enabled !== 0 ? this.bridgeRoute(chatId) : undefined
      const ticket = randomUUID()
      const messageId = randomUUID()
      const now = Date.now()
      this.db.prepare(`INSERT INTO messages(id,chat_id,author,role,text,quote_id,quote_text,created_at,sender_kind,sender_label,sender_source,bridge_staging)
        VALUES (?,?,?,'user',?,?,?,?,?,?,?,?)`).run(messageId, chatId, user, text, quote?.messageId ?? null, quote?.text ?? null, now,
          attribution.senderKind, attribution.senderLabel ?? null, attribution.senderSource ?? null, route ? bridgeStage.visible : 0)
      const link = this.db.prepare('INSERT INTO message_attachments VALUES (?,?,?)')
      attachments.forEach((id, index) => link.run(messageId, id, index))
      this.db.prepare(`INSERT INTO queue_items(ticket,chat_id,author,client_id,message_id,input_hash,metadata,status,urgent,bridge_source)
        VALUES (?,?,?,?,?,?,?,'queued',?,?)`).run(ticket, chatId, user, clientMessageId, messageId, hash,
          metadata ? JSON.stringify(metadata) : null, Number(urgent), route?.source.id ?? null)
      this.db.prepare('UPDATE chats SET updated_at=? WHERE id=?').run(now, chatId)
      this.hub.append(chatId, 'message', messageById(this.db, messageId))
      if (route) this.publish(this.get(ticket))
      if (draftRevision !== undefined && readDraft(this.db, user, chatId).revision === draftRevision) {
        const draft = storeDraft(this.db, user, chatId, { revision: draftRevision, text: '', quote: null, attachments: [] })
        this.hub.append(chatId, 'draft', draft, user)
      }
      markSent(ticket)
      const created = this.get(ticket)
      return { receipt: receipt(created), inserted: true, row: created }
    })
    this.hub.notify()
    if (result.inserted && shouldPreempt && !result.row.bridge_source) {
      this.deliverUrgent(chatId, result.row)
    }
    this.kick(chatId)
    return result.receipt
  }

  snapshot(chatId: string, user: string, admin = false): QueueView {
    return { paused: Boolean(chatById(this.db, chatId)?.queue_paused), items: this.db.prepare(`
      SELECT q.ticket,m.text,q.urgent,(q.author=? OR ?) AS editable,
        EXISTS(SELECT 1 FROM message_attachments WHERE message_id=m.id) AS hasAttachments
      FROM queue_items q JOIN messages m ON m.id=q.message_id
      WHERE q.chat_id=? AND q.status='queued' ORDER BY q.urgent DESC,q.position`).all(user, Number(admin), chatId)
      .map(row => ({ ticket: String(row.ticket), text: String(row.text), urgent: Boolean(row.urgent),
        editable: Boolean(row.editable), hasAttachments: Boolean(row.hasAttachments) })) }
  }

  pause(chatId: string, paused: boolean) {
    transaction(this.db, () => {
      this.db.prepare('UPDATE chats SET queue_paused=? WHERE id=?').run(Number(paused), chatId)
      this.hub.append(chatId, 'queue', {})
    })
    this.hub.notify()
    if (!paused) this.kick(chatId)
  }

  updateWaiting(chatId: string, user: string, ticket: string, text?: string, admin = false) {
    const result = transaction(this.db, () => {
      const row = this.get(ticket)
      if (!row || row.chat_id !== chatId || (row.author !== user && !admin)) throw new HttpError(404, 'Ticket not found')
      if (text === undefined && row.status === 'cancelled') return receipt(row)
      if (row.status !== 'queued') throw new HttpError(409, 'Ticket is no longer waiting')
      if (text === undefined) {
        this.db.prepare("UPDATE queue_items SET status='cancelled',outcome='interrupted',finished_at=? WHERE ticket=?")
          .run(Date.now(), ticket)
        this.publish(this.get(ticket))
      } else {
        if (!text.trim() && !attachmentIds(this.db, row.message_id).length) throw new HttpError(400, 'Message or attachment required')
        this.db.prepare('UPDATE messages SET text=? WHERE id=?').run(text, row.message_id)
        const message = messageById(this.db, row.message_id)
        if (message) this.hub.append(chatId, 'message_updated', message)
        else this.hub.append(chatId, 'queue', {})
      }
      return receipt(this.get(ticket))
    })
    this.hub.notify()
    return result
  }

  deleteChat(chatId: string) {
    transaction(this.db, () => {
      const now = Date.now()
      this.db.prepare("UPDATE queue_items SET status='cancelled',outcome='interrupted',finished_at=? WHERE chat_id=? AND status='queued'")
        .run(now, chatId)
      this.db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE chat_id=? AND status='pending'").run(chatId)
      this.db.prepare('UPDATE chats SET deleted_at=?,folder=NULL WHERE id=?').run(now, chatId)
      this.hub.append(chatId, 'chat_deleted', {})
    })
    this.freshProcesses.delete(chatId)
    this.consecutiveWatchdogStops.delete(chatId)
    this.hub.notify()
  }

  recover() {
    transaction(this.db, () => {
      const now = Date.now()
      const interrupted = this.db.prepare(`SELECT * FROM queue_items
        WHERE started_at IS NOT NULL AND finished_at IS NULL`).all() as QueueRow[]
      for (const item of interrupted) {
        this.db.prepare(`UPDATE queue_items SET status=?,outcome='interrupted',finished_at=?
          WHERE ticket=?`).run(item.status === 'delivered' ? 'delivered' : 'uncertain', now, item.ticket)
        this.publish(this.get(item.ticket))
        this.hub.append(item.chat_id, 'progress', null)
      }
      const runningDelegates = this.db.prepare(`SELECT chat_id, id FROM delegates WHERE status='running'`)
        .all() as { chat_id: string; id: string }[]
      if (runningDelegates.length) {
        this.db.prepare(`UPDATE delegates SET status='interrupted', finished_at=? WHERE status='running'`).run(now)
        for (const row of runningDelegates) this.hub.append(row.chat_id, 'delegate', { id: row.id })
      }
    })
    this.hub.notify()
    for (const row of this.db.prepare("SELECT DISTINCT chat_id FROM queue_items WHERE status='queued'").all()) {
      this.kick(String(row.chat_id))
    }
  }

  retry(chatId: string, user: string, ticket: string, confirm: boolean, admin = false) {
    const result = transaction(this.db, () => {
      const row = this.get(ticket)
      if (!row || row.chat_id !== chatId || (row.author !== user && !admin)) throw new HttpError(404, 'Ticket not found')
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

  async changeProfile(chatId: string, profileId: string, effort: string | null | undefined, model: string | null,
    carry: boolean, routerLocked?: boolean) {
    await this.changeProfiles([chatId], profileId, effort, model, carry, false, routerLocked)
  }

  async changeProfiles(ids: string[], profileId: string, effort: string | null | undefined, model: string | null,
    carry: boolean, respectLocks: boolean, routerLocked?: boolean) {
    await Promise.all(ids.map(async id => {
      const worker = this.workers.get(id)
      await worker?.control?.catch(() => {})
      await worker?.restarting
    }))
    const profile = this.config.profiles[profileId]
    const result = transaction(this.db, () => {
      const changedIds: string[] = []
      let skippedLocked = 0
      for (const id of ids) {
        const chat = chatById(this.db, id)
        if (!chat || chat.deleted_at !== null) throw new HttpError(404, 'Chat not found')
        if (respectLocks && chat.router_locked) {
          skippedLocked++
          continue
        }
        const routeChanged = chat.profile_id !== profileId ||
          (chat.selected_model ?? this.config.profiles[chat.profile_id]?.model ?? null) !== (model ?? profile.model ?? null)
        const nextEffort = effort === undefined ? (routeChanged ? null : chat.effort) : effort
        const nextLock = routerLocked === undefined ? chat.router_locked : Number(routerLocked)
        if (!routeChanged && chat.effort === nextEffort) {
          if (nextLock !== chat.router_locked) {
            this.db.prepare('UPDATE chats SET router_locked=? WHERE id=?').run(nextLock, id)
            this.hub.append(id, 'chat', {})
          }
          continue
        }
        const worker = this.workers.get(id)
        if (this.hasWork(id) || worker?.controls || worker?.restarting || worker?.background ||
          worker?.dependent.size || worker?.approvals.size) {
          throw new HttpError(409, 'Wait for the current queue to finish', { chatId: id })
        }
        if (routeChanged) {
          const context = carry ? buildCarryText(this.db, id) : ''
          this.db.prepare('UPDATE session_segments SET writable=0 WHERE chat_id=? AND writable=1').run(id)
          this.db.prepare('DELETE FROM chat_usage WHERE chat_id=?').run(id)
          this.createSegment(id, profileId, profile.driver, model ?? profile.model ?? null, context || null)
        }
        this.db.prepare('UPDATE chats SET profile_id=?,effort=?,selected_model=?,router_locked=? WHERE id=?')
          .run(profileId, nextEffort, model, nextLock, id)
        this.hub.append(id, 'chat', {})
        changedIds.push(id)
      }
      return { switched: changedIds.length, skippedLocked, ids: changedIds }
    })
    await Promise.all(result.ids.map(id => {
      const worker = this.workers.get(id)
      return worker && this.closeSession(id, worker)
    }))
    this.hub.notify()
    return result
  }

  async restart(chatId: string) {
    const worker = this.workers.get(chatId)
    if (!worker) {
      if (this.currentSegment(chatId)?.native_id) this.freshProcesses.add(chatId)
      return
    }
    if (worker.restarting) return worker.restarting
    worker.sleep.activity()
    const control = worker.control
    const active = worker.active
    if (active) {
      active.stopped = true
      active.wait.abort()
    }
    worker.restarting = (async () => {
      await control?.catch(() => {})
      await worker.opening?.catch(() => {})
      this.freshProcesses.add(chatId)
      if (active) {
        await worker.session?.interrupt(this.turnId(active.row)).catch(() => {})
        active.done({ outcome: 'interrupted', text: '', safeToRetry: false })
      }
      await this.closeSession(chatId, worker)
    })().finally(() => {
      worker.restarting = undefined
      this.kick(chatId)
      this.watch(chatId, worker)
    })
    return worker.restarting
  }

  state(chatId: string) { return this.workers.get(chatId)?.sleep.state ?? 'asleep' }
  liveDelegates(chatId: string) { return this.workers.get(chatId)?.delegates }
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
    const previous = worker.control ?? worker.restarting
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

  processInfo(chatId: string) {
    const worker = this.workers.get(chatId)
    const active = worker?.active
    if (!active) return null
    const info = worker.session?.processInfo?.()
    return {
      key: `${chatId}:${active.row.ticket}`,
      pid: info?.pid ?? null,
      nativeId: info?.nativeId ?? active.segment.native_id ?? undefined,
      home: info?.home,
      startedAt: active.progress.startedAt
    }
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

  async checkSilentTurns() {
    if (this.stopping || this.silentCommandTimeoutMs <= 0 || this.watchdogRunning) return
    this.watchdogRunning = true
    try {
      for (const [chatId, worker] of [...this.workers.entries()]) {
        if (this.stopping) break
        const active = worker.active
        if (!active || active.stopped) continue
        if (Date.now() - active.progress.startedAt < this.silentCommandTimeoutMs) continue
        const info = this.processInfo(chatId)
        if (!info) continue
        let probe: ProcessProbe
        try { probe = await this.probe(info) } catch { continue }
        if (this.stopping || worker.active !== active || active.stopped) continue
        if (probe.state === 'active') continue
        const lastActivityAt = Math.max(probe.lastChangeAt ?? active.progress.startedAt, probe.outputUpdatedAt ?? 0)
        const quietMs = Date.now() - lastActivityAt
        if (quietMs < this.silentCommandTimeoutMs) continue
        const quietMin = Math.round(quietMs / 60_000)
        console.warn('[watchdog] interrupting silent hung turn', {
          chatId,
          ticket: active.row.ticket,
          quietMin,
          leafCommand: probe.leafCommand
        })
        let stopped = false
        try { stopped = await this.stop(chatId, active.row.ticket) } catch { continue }
        if (!stopped) continue
        const stops = (this.consecutiveWatchdogStops.get(chatId) ?? 0) + 1
        this.consecutiveWatchdogStops.set(chatId, stops)
        if (stops === 1) {
          const chat = chatById(this.db, chatId)
          if (chat && chat.deleted_at === null) {
            const author = chat.owner || 'system'
            this.enqueue(chatId, author, {
              clientMessageId: 'watchdog-' + active.row.ticket,
              text: 'Команда прервана автоматически после ' + quietMin + ' мин без активности. Проверь причину зависания и продолжи задачу с timeout или в фоне.',
              attachments: [],
              quote: null,
              attribution: { senderKind: 'script', senderLabel: 'watchdog', senderSource: 'cockpit-lite' }
            })
          }
        }
      }
    } finally {
      this.watchdogRunning = false
    }
  }

  private ephemera(chatId: string, kind: string, value: unknown) {
    this.hub.append(chatId, kind, value)
    this.hub.notify()
  }

  private worker(chatId: string) {
    let worker = this.workers.get(chatId)
    if (!worker) {
      worker = { generation: 0, delta: '', controls: 0, background: false, dependent: new Set(), approvals: new Map(), delegates: new Map(),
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
    worker.sleep.watch(() => !this.stopping && !worker.running && !worker.restarting && !worker.controls && !worker.active &&
      !worker.approvals.size && !worker.background && !worker.dependent.size && (!this.canDispatch(chatId) || !this.hasWork(chatId)),
    () => { void this.closeSession(chatId, worker) })
    this.cleanWorker(chatId, worker)
  }

  private cleanWorker(chatId: string, worker: ChatWorker) {
    if (!worker.running && !worker.restarting && !worker.controls && !worker.closing && !worker.opening && !worker.session &&
      this.workers.get(chatId) === worker) this.workers.delete(chatId)
  }

  private deliverUrgent(chatId: string, urgentRow: QueueRow) {
    if (this.stopping || !this.canDispatch(chatId)) return
    const worker = this.workers.get(chatId)
    const active = worker?.active
    if (!worker?.running || !active) return
    if (active.stopped || active.preemptedByUrgent || active.isCompact || active.row.urgent) return

    void (async () => {
      const session = worker.session
      const nativeId = active.nativeId
      if (session?.steer && nativeId) {
        const input = messageById(this.db, urgentRow.message_id)
        if (input) {
          const attachments = attachmentIds(this.db, urgentRow.message_id).map(id => ({ id, path: this.files.path(id) }))
          const turnInput: TurnInput = {
            id: this.turnId(urgentRow),
            messageId: urgentRow.message_id,
            text: input.text,
            quote: input.quote,
            attachments
          }
          try {
            await session.steer(nativeId, turnInput)
            transaction(this.db, () => {
              const current = this.get(urgentRow.ticket)
              if (!current || current.status !== 'queued') return
              const now = Date.now()
              this.db.prepare(`UPDATE queue_items SET status='delivered',outcome='completed',started_at=?,finished_at=?,native_id=?
                WHERE ticket=?`).run(now, now, nativeId, urgentRow.ticket)
              this.db.prepare('UPDATE messages SET segment_id=? WHERE id=?').run(active.segment.id, urgentRow.message_id)
              this.publish(this.get(urgentRow.ticket))
              this.hub.append(chatId, 'queue', {})
            })
            this.hub.notify()
            return
          } catch {
            // Fall through to preemption when native steer is rejected or fails.
          }
        }
      }

      if (this.stopping || worker.active !== active || active.stopped || active.preemptedByUrgent) return
      if (this.get(urgentRow.ticket)?.status !== 'queued') return
      active.preemptedByUrgent = true
      active.stopped = true
      active.wait.abort()
      active.progress.action = 'Прерываю ход для срочного сообщения…'
      active.progress.activeToolCount = 0
      this.hub.append(chatId, 'progress', active.progress)
      this.hub.notify()
      await worker.session?.interrupt(this.turnId(active.row)).catch(() => {})
    })()
  }

  private kick(chatId: string) {
    if (this.stopping || !this.canDispatch(chatId)) return
    const worker = this.worker(chatId)
    if (worker.running || worker.restarting || !this.hasWork(chatId)) { this.cleanWorker(chatId, worker); return }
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

  private createSegment(chatId: string, profileId: string, driver: DriverName, model: string | null, carry: string | null, nativeId: string | null = null) {
    const id = this.db.prepare(`INSERT INTO session_segments(chat_id,profile_id,driver,selected_model,carry_text,created_at,native_id)
      VALUES (?,?,?,?,?,?,?)`).run(chatId, profileId, driver, model, carry, Date.now(), nativeId).lastInsertRowid
    return { id: Number(id), profile_id: profileId, native_id: nativeId, driver, model: null,
      selected_model: model, carry_text: carry, carry_sent: 0 }
  }

  private segment(chatId: string, excludeMessageId?: string) {
    const chat = chatById(this.db, chatId)!
    const profile = this.config.profiles[chat.profile_id]
    const current = this.currentSegment(chatId)
    const model = chat.selected_model ?? profile?.model ?? null
    if (current && current.profile_id === profile?.id && current.driver === profile.driver &&
      (current.selected_model === model || (current.selected_model === null && (!current.model || current.model === model)))) {
      if (current.selected_model !== model) this.db.prepare('UPDATE session_segments SET selected_model=? WHERE id=?').run(model, current.id)
      return current
    }
    return transaction(this.db, () => {
      if (current) this.db.prepare('UPDATE session_segments SET writable=0 WHERE id=?').run(current.id)
      const imported = current || this.bridgeRoute(chatId) ? undefined : this.db.prepare(`SELECT native_id FROM session_segments
        WHERE chat_id=? AND source_resume=1 AND profile_id=? AND driver=? AND (selected_model IS NULL OR selected_model=?)
        AND NOT EXISTS (SELECT 1 FROM session_segments WHERE chat_id=? AND source_id IS NULL)
        ORDER BY id DESC LIMIT 1`).get(chatId, chat.profile_id, profile?.driver ?? 'agy', model, chatId)
      const nativeId = typeof imported?.native_id === 'string' ? imported.native_id : null
      const carry = nativeId ? null : buildCarryText(this.db, chatId, { excludeMessageId }) || null
      return this.createSegment(chatId, chat.profile_id, profile?.driver ?? 'agy', model, carry, nativeId)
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
    worker.opening = this.drivers[profile.driver].open({ chatId, cwd: chat.cwd ?? profile.cwd, profile, freshProcess: this.freshProcesses.has(chatId), model: chat.selected_model ?? profile.model,
      effort: chat.effort ?? profile.effort, generation, segmentId: segment.id, goal: segment.native_id ? undefined : this.goalSnapshot(chatId) },
    segment.native_id ? { id: segment.native_id, profileId: profile.id } : undefined).then(session => {
      this.freshProcesses.delete(chatId)
      worker.session = session
      worker.stream = this.consume(chatId, worker, session, generation)
      return session
    }).catch(error => {
      worker.sleep.transition('asleep')
      throw error
    }).finally(() => { worker.opening = undefined })
    return worker.opening
  }

  private canDispatch(chatId: string) {
    const chat = chatById(this.db, chatId)
    return chat && !chat.queue_paused && chat.deleted_at === null
  }

  private claim(chatId: string) {
    return transaction(this.db, () => {
      if (!this.canDispatch(chatId)) return
      const row = this.db.prepare(`SELECT ticket FROM queue_items WHERE chat_id=? AND status='queued'
        ORDER BY urgent DESC,position LIMIT 1`).get(chatId)
      if (!row) return
      const ticket = String(row.ticket)
      this.db.prepare(`UPDATE queue_items SET status='dispatching',attempt=attempt+1,started_at=?
        WHERE ticket=?`).run(Date.now(), ticket)
      const active = this.get(ticket)
      this.publish(active)
      return active
    })
  }

  private async dispatchBridge(row: QueueRow) {
    const source = this.config.sources.find(source => source.id === row.bridge_source && source.chatId === row.chat_id)
    const route = source && bridgeRoute(this.db, source)
    let accepted = false
    let retrySafe = !route
    this.hub.notify()
    if (route) {
      const input = this.db.prepare('SELECT text,sender_label FROM messages WHERE id=?').get(row.message_id)!
      try {
        await this.legacy?.beforeSend(route.source.id)
        await sendLegacy(route, { text: String(input.text), messageId: row.message_id,
          senderLabel: String(input.sender_label ?? row.author) }, this.shutdown.signal)
        accepted = true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        retrySafe = code === 'ENOENT' || code === 'EACCES'
      }
    }
    transaction(this.db, () => {
      this.db.prepare('UPDATE queue_items SET status=?,native_id=?,outcome=?,finished_at=?,retry_safe=? WHERE ticket=?')
        .run(accepted ? 'delivered' : 'uncertain', accepted ? route!.nativeId : null,
          accepted ? 'pending' : 'failed', Date.now(), Number(retrySafe), row.ticket)
      this.publish(this.get(row.ticket))
    })
    this.hub.notify()
    if (route) this.legacy?.afterSend(route.source.id, accepted)
  }

  private async run(chatId: string, worker: ChatWorker) {
    await worker.closing
    while (!this.stopping) {
      await worker.control?.catch(() => {})
      await worker.session?.waitUntilIdle?.(this.shutdown.signal).catch(() => {})
      await worker.restarting
      if (this.stopping) break
      const row = this.claim(chatId)
      if (!row) break
      if (row.bridge_source) {
        await this.dispatchBridge(row)
        continue
      }
      const inputMessage = messageById(this.db, row.message_id)
      const isCompact = inputMessage?.text.trim() === '/compact'
      await this.switchChatProfileForFailover(chatId, worker, undefined, row.message_id)
      let { active, end } = await this.runItem(chatId, worker, row, isCompact)
      let missingSessionRetried = false
      if (end.outcome === 'failed' && end.failureKind === 'missing_session' && !active.stopped && !this.stopping &&
        !active.toolStarted && this.get(row.ticket).status !== 'delivered') {
        const retry = await this.rotateMissingSession(chatId, worker, active, row)
        if (retry && !active.stopped && !this.stopping) {
          missingSessionRetried = true
          this.takeDelta(worker)
          this.hub.append(chatId, 'progress', null)
          const retried = await this.runItem(chatId, worker, retry, isCompact)
          active = retried.active
          end = retried.end
        }
      }
      const triedProfiles = new Set<string>()
      let failoverAttempts = 0
      while (failoverAttempts < maxAgyFailoverAttempts && active.segment.driver === 'agy' && end.outcome === 'failed' &&
        !active.stopped && !this.stopping && !active.toolStarted &&
        (end.toolSteps === undefined || end.toolSteps === 0) && (end.safeToRetry || end.toolSteps === 0) &&
        (end.quotaExhausted ?? isAgyFailoverError(end.text))) {
        triedProfiles.add(active.segment.profile_id)
        const retry = await this.switchChatProfileForFailover(chatId, worker, row.ticket, row.message_id, triedProfiles)
        if (!retry || active.stopped || this.stopping) break
        failoverAttempts++
        this.takeDelta(worker)
        this.hub.append(chatId, 'progress', null)
        const retried = await this.runItem(chatId, worker, retry, isCompact)
        active = retried.active
        end = retried.end
      }
      const isAgyFailoverCase = active.segment.driver === 'agy' && Boolean(end.quotaExhausted ?? isAgyFailoverError(end.text))
      const retrySafe = end.safeToRetry
        && !active.toolStarted
        && (end.toolSteps === undefined || end.toolSteps === 0)
        && !end.text.trim()
        && !worker.delta.trim()
      if (end.outcome === 'failed' && !active.stopped && !this.stopping &&
        retrySafe && !missingSessionRetried && failoverAttempts === 0 && !isAgyFailoverCase &&
        chatById(this.db, chatId)?.deleted_at === null) {
        this.takeDelta(worker)
        active.progress.action = 'Повтор после сбоя…'
        active.progress.activeToolCount = 0
        this.hub.append(chatId, 'progress', active.progress)
        this.hub.notify()
        await this.closeSession(chatId, worker)
        if (!active.stopped && !this.stopping && this.autoRetryDelayMs > 0) {
          await this.waitForRetry(this.autoRetryDelayMs, active.wait.signal)
        }
        if (active.stopped || this.stopping || chatById(this.db, chatId)?.deleted_at !== null) {
          end = { outcome: 'interrupted', text: '', safeToRetry: true }
        } else {
          const retry = transaction(this.db, () => {
            this.db.prepare('UPDATE queue_items SET attempt=attempt+1 WHERE ticket=?').run(row.ticket)
            const next = this.get(row.ticket)
            this.publish(next)
            return next
          })
          this.hub.notify()
          console.info(`[auto-retry] chat=${chatId} ticket=${row.ticket} attempt=${retry.attempt}`)
          const retried = await this.runItem(chatId, worker, retry, isCompact)
          active = retried.active
          end = retried.end
        }
      }
      const { segment } = active
      const effectiveOutcome = active.preemptedByUrgent ? 'interrupted' : end.outcome
      if (effectiveOutcome === 'completed') this.consecutiveWatchdogStops.delete(chatId)
      const trailingDelta = this.takeDelta(worker)
      worker.active = undefined
      transaction(this.db, () => {
        if (trailingDelta) this.hub.append(chatId, 'delta', { ticket: row.ticket, text: trailingDelta })
        const item = this.get(row.ticket)
        if (this.restartRecovery && !active.preemptedByUrgent && effectiveOutcome === 'interrupted' && item.status !== 'delivered') {
          this.db.prepare("UPDATE queue_items SET status='queued',outcome='pending',started_at=NULL,finished_at=NULL,retry_safe=1 WHERE ticket=?")
            .run(row.ticket)
          this.publish(this.get(row.ticket))
          this.hub.append(chatId, 'progress', null)
          return
        }
        const status = item.status === 'delivered' ? 'delivered' : 'uncertain'
        this.db.prepare('UPDATE queue_items SET status=?,outcome=?,finished_at=?,retry_safe=? WHERE ticket=?')
          .run(status, effectiveOutcome, Date.now(), Number(!active.preemptedByUrgent && end.safeToRetry), row.ticket)
        const answerText = end.text || (active.preemptedByUrgent ? active.accumulatedText : '') || (isCompact && effectiveOutcome === 'completed' ? '✓ Контекст сжат' : '')
        if (answerText || active.steps.size) this.saveAnswer(chatId, segment.id, answerText, [...active.steps.values()])
        if (isCompact && effectiveOutcome === 'completed') this.saveCompactSummary(chatId, row.message_id, end.text)
        if (this.restartRecovery && !active.preemptedByUrgent && status === 'delivered' && effectiveOutcome === 'interrupted' && !end.text.trim()) {
          const resumeClientId = `restart-resume:${row.ticket}`
          const already = this.db.prepare('SELECT 1 FROM queue_items WHERE chat_id=? AND client_id=?').get(chatId, resumeClientId)
          if (!already) {
            const resumeText = 'Сервер перезапустился во время ответа. Проверь, что успел сделать по последнему запросу, и заверши ответ.'
            const resumeMsgId = randomUUID()
            const resumeTicket = randomUUID()
            const now = Date.now()
            this.db.prepare(`INSERT INTO messages(id,chat_id,author,role,text,created_at,sender_kind,sender_label)
              VALUES (?,?,?,'user',?,?,'script','Восстановление после рестарта')`).run(resumeMsgId, chatId, row.author, resumeText, now)
            this.db.prepare(`INSERT INTO queue_items(ticket,chat_id,author,client_id,message_id,input_hash,status,outcome,urgent)
              VALUES (?,?,?,?,?,?,'queued','pending',1)`).run(resumeTicket, chatId, row.author, resumeClientId, resumeMsgId,
              createHash('sha256').update(resumeClientId).digest('hex'))
          }
        }
        this.publish(this.get(row.ticket))
        this.hub.append(chatId, 'progress', null)
      })
      this.hub.notify()
      if (segment.driver === 'claude') await this.closeSession(chatId, worker)
      if (!this.hasWork(chatId)) break
    }
  }

  private async runItem(chatId: string, worker: ChatWorker, row: QueueRow, isCompact: boolean) {
    const progress = { ticket: row.ticket, startedAt: row.started_at!, action: isCompact ? 'Сжимаем контекст…' : 'Думает…',
      stepCount: 0, activeToolCount: 0 }
    const segment = this.segment(chatId, row.message_id)
    this.db.prepare('UPDATE messages SET segment_id=? WHERE id=?').run(segment.id, row.message_id)
    let done!: Active['done']
    const completed = new Promise<End>(resolve => { done = resolve })
    const active: Active = { row, segment, isCompact, nativeCompact: false, stopped: false, accumulatedText: '',
      wait: new AbortController(), done, progress, steps: new Map(), toolStarted: false }
    worker.active = active
    this.hub.append(chatId, 'progress', progress)
    this.hub.notify()
    let sent = false
    try {
      if (worker.session && worker.segment?.id !== segment.id) await this.closeSession(chatId, worker)
      const session = await this.openSession(chatId, worker)
      await session.waitUntilIdle?.(active.wait.signal).catch(() => {})
      if (active.stopped || this.stopping || chatById(this.db, chatId)?.deleted_at !== null) done({ outcome: 'interrupted', text: '', safeToRetry: true })
      else {
        const input = messageById(this.db, row.message_id)!
        const goal = this.goalSnapshot(chatId)
        const attachments = attachmentIds(this.db, row.message_id).map(id => ({ id, path: this.files.path(id) }))
        active.nativeCompact = isCompact && segment.driver !== 'openai-compat' &&
          (segment.driver !== 'codex' || (!input.quote && !attachments.length))
        let context: string | null = null
        if (!active.nativeCompact && segment.carry_text) {
          if (segment.driver === 'openai-compat') context = segment.carry_text
          else if (!segment.carry_sent) {
            context = buildCarryText(this.db, chatId, { excludeMessageId: row.message_id }) || segment.carry_text
            if (context !== segment.carry_text) {
              this.db.prepare('UPDATE session_segments SET carry_text=? WHERE id=?').run(context, segment.id)
            }
          }
        }
        sent = true
        await session.send({ id: this.turnId(row), messageId: row.message_id, text: input.text, quote: input.quote, attachments,
          context: context ?? undefined, goal: segment.driver !== 'codex' && goal?.status === 'active' ? goal.text : undefined })
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error ?? '')
      const missingSession = segment.driver === 'agy' && Boolean(segment.native_id) &&
        isMissingSessionMessage(errorMessage)
      const quotaExhausted = segment.driver === 'agy' && !missingSession &&
        isAgyFailoverError(errorMessage)
      done({ outcome: 'failed', text: '', safeToRetry: !sent || missingSession, quotaExhausted,
        failureKind: missingSession ? 'missing_session' : undefined, toolSteps: 0 })
      await this.closeSession(chatId, worker)
    }
    return { active, end: await completed }
  }

  private waitForRetry(ms: number, signal: AbortSignal) {
    if (ms <= 0 || signal.aborted || this.shutdown.signal.aborted) return Promise.resolve()
    return new Promise<void>(resolve => {
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort)
        this.shutdown.signal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        clearTimeout(timer)
        cleanup()
        resolve()
      }
      const timer = setTimeout(() => {
        cleanup()
        resolve()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
      this.shutdown.signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private takeDelta(worker: ChatWorker) {
    clearTimeout(worker.flush)
    worker.flush = undefined
    const text = worker.delta
    worker.delta = ''
    return text
  }

  private async rotateMissingSession(chatId: string, worker: ChatWorker, active: Active, row: QueueRow) {
    await this.closeSession(chatId, worker)
    const rotated = transaction(this.db, () => {
      const chat = chatById(this.db, chatId)
      if (!chat || chat.deleted_at !== null || this.stopping || active.stopped) return
      if (this.get(row.ticket).status === 'delivered') return
      const context = buildCarryText(this.db, chatId, { excludeMessageId: row.message_id }) || null
      this.db.prepare('UPDATE session_segments SET writable=0 WHERE chat_id=? AND writable=1').run(chatId)
      this.db.prepare('DELETE FROM chat_usage WHERE chat_id=?').run(chatId)
      const nextSegment = this.createSegment(chatId, active.segment.profile_id, active.segment.driver,
        active.segment.selected_model, context, null)
      this.db.prepare('UPDATE queue_items SET attempt=attempt+1 WHERE ticket=?').run(row.ticket)
      return { nextSegment, retry: this.get(row.ticket), hasCarry: Boolean(context) }
    })
    if (!rotated) return
    console.info(`[agy-session] missing native session chat=${chatId} seg=${active.segment.id} -> seg=${rotated.nextSegment.id} ` +
      `rotated${rotated.hasCarry ? ' with carry_text' : ''}`)
    return rotated.retry
  }

  private canSwitchAgyProfile(chatId: string, worker: ChatWorker, profileId?: string, allowLocked = false) {
    const chat = chatById(this.db, chatId)
    if (!chat || chat.deleted_at !== null || (!allowLocked && chat.router_locked) || (profileId && chat.profile_id !== profileId) ||
      this.config.profiles[chat.profile_id]?.driver !== 'agy' || this.stopping || worker.active?.stopped ||
      worker.restarting || worker.controls || worker.background || worker.dependent.size || worker.approvals.size) return
    return chat
  }

  private async switchChatProfileForFailover(chatId: string, worker: ChatWorker, retryTicket?: string,
    excludeMessageId?: string, excludedProfileIds?: ReadonlySet<string>) {
    const reactive = Boolean(retryTicket)
    const chat = this.canSwitchAgyProfile(chatId, worker, undefined, reactive)
    if (!chat) return
    const snapshot = await this.agyFailover.snapshot()
    if (!snapshot) return
    const currentProfile = this.config.profiles[chat.profile_id]
    const latest = this.canSwitchAgyProfile(chatId, worker, currentProfile.id, reactive)
    if (!latest || !this.agyFailover.isEnabled()) return
    const model = latest.selected_model ?? currentProfile.model
    const limits = this.agyFailover.limits
    const current = evaluateAgyAccountQuota(agySnapshotAccount(snapshot.snapshotAccounts, currentProfile), model, limits)
    if (!retryTicket && !current.shouldSwitch) return
    const username = userById(this.db, latest.owner)?.username ?? latest.owner
    const profiles = Object.values(this.config.profiles).filter(profile => !profile.users || profile.users.includes(username))
    const next = selectAlternativeAgyProfile({ ...snapshot, currentProfileId: currentProfile.id,
      model: latest.router_locked ? model : latest.selected_model,
      requireModel: Boolean(latest.router_locked),
      profiles, chatLoadByProfile: agyChatLoad(this.db), limits, excludedProfileIds })
    if (!next) return
    await this.closeSession(chatId, worker)
    const result = transaction(this.db, () => {
      const currentChat = this.canSwitchAgyProfile(chatId, worker, currentProfile.id, reactive)
      if (!currentChat || !this.agyFailover.isEnabled()) return
      const target = this.config.profiles[next.profileId]
      const currentModel = currentChat.selected_model ?? currentProfile.model ?? null
      if (currentChat.router_locked && !profileSupportsModel(target, currentModel)) return
      const context = buildCarryText(this.db, chatId, { excludeMessageId })
      const preservedModel = currentChat.router_locked
        ? currentModel
        : (currentChat.selected_model ?? target.model ?? null)
      this.db.prepare('UPDATE session_segments SET writable=0 WHERE chat_id=? AND writable=1').run(chatId)
      this.db.prepare('DELETE FROM chat_usage WHERE chat_id=?').run(chatId)
      this.createSegment(chatId, target.id, target.driver, preservedModel, context || null)
      if (currentChat.router_locked && preservedModel !== null && currentChat.selected_model !== preservedModel) {
        this.db.prepare('UPDATE chats SET profile_id=?,selected_model=? WHERE id=?').run(target.id, preservedModel, chatId)
      } else {
        this.db.prepare('UPDATE chats SET profile_id=? WHERE id=?').run(target.id, chatId)
      }
      let retry: QueueRow | undefined
      if (retryTicket) {
        this.db.prepare('UPDATE queue_items SET attempt=attempt+1 WHERE ticket=?').run(retryTicket)
        retry = this.get(retryTicket)
      }
      this.hub.append(chatId, 'chat', {})
      return { retry }
    })
    if (!result) return
    const pct = (value: number | null) => value === null ? '?' : `${value}%`
    console.info(`[agy-failover] ${retryTicket ? 'reactive' : 'proactive'} switch chat=${chatId} ${currentProfile.id} -> ${next.profileId} ` +
      `(weekly=${pct(current.weeklyPct)}, 5h=${pct(current.h5Pct)} -> weekly=${pct(next.weeklyPct)}, 5h=${pct(next.h5Pct)})`)
    this.hub.notify()
    return result.retry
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
      const saved = this.db.prepare(`INSERT INTO delegates VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(chat_id,id) DO UPDATE SET
        title=excluded.title,status=excluded.status,finished_at=excluded.finished_at,detail=excluded.detail
        WHERE delegates.status='running'`)
        .run(chatId, d.id, d.title, d.status, d.messageId ?? active?.row.message_id ?? null, d.startedAt, d.finishedAt, d.detail)
      if (saved.changes && d.status === 'running') worker.delegates.set(d.id, d.title)
      else worker.delegates.delete(d.id)
      this.ephemera(chatId, 'delegate', { id: d.id })
      this.watch(chatId, worker)
      return
    }
    if (event.type === 'usage') {
      const now = Date.now()
      const model = segment.selected_model ?? this.config.profiles[segment.profile_id]?.model
      const limit = storeChatUsage(this.db, chatId, event.used, event.limit, now, model)
      this.ephemera(chatId, 'usage', { used: event.used, limit, updatedAt: now })
      return
    }
    if (!active || event.turnId !== this.turnId(active.row)) return
    if (event.type === 'accepted') {
      if (event.nativeId) active.nativeId = event.nativeId
      transaction(this.db, () => {
        this.db.prepare("UPDATE queue_items SET status='delivered',native_id=? WHERE ticket=? AND attempt=?")
          .run(event.nativeId ?? null, active.row.ticket, active.row.attempt)
        if (!active.nativeCompact) {
          this.db.prepare('UPDATE session_segments SET carry_sent=1 WHERE id=?').run(segment.id)
          segment.carry_sent = 1
        }
        this.publish(this.get(active.row.ticket))
      })
    } else if (event.type === 'textDelta') {
      if (active.progress.action !== 'Пишет ответ…') {
        active.progress.action = 'Пишет ответ…'
        this.hub.append(chatId, 'progress', active.progress)
      }
      active.accumulatedText += event.text
      worker.delta += event.text
      worker.flush ??= setTimeout(() => {
        worker.flush = undefined
        if (!worker.active || !worker.delta) return
        this.hub.append(chatId, 'delta', { ticket: active.row.ticket, text: worker.delta })
        worker.delta = ''
        this.hub.notify()
      }, 45)
    } else if (event.type === 'toolStep') {
      if (event.activeToolCount || event.step?.kind === 'tool_use') active.toolStarted = true
      if (event.step) {
        const { id, kind, label } = event.step
        active.steps.set(id, { kind, label: label ?? active.steps.get(id)?.label ?? event.action })
      }
      Object.assign(active.progress, { action: event.action, stepCount: event.stepCount, activeToolCount: event.activeToolCount })
      this.hub.append(chatId, 'progress', active.progress)
    } else if (event.type === 'turnEnd') active.done(event)
    this.hub.notify()
  }

  private saveAnswer(chatId: string, segmentId: number, text: string, steps: ToolStep[] = []) {
    const id = randomUUID()
    const now = Date.now()
    this.db.prepare(`INSERT INTO messages(id,chat_id,segment_id,role,text,created_at,tool_steps,sender_kind,sender_label)
      VALUES (?,?,?,'assistant',?,?,?,'agent','Агент')`).run(id, chatId, segmentId, text, now, JSON.stringify(steps))
    this.db.prepare('UPDATE chats SET updated_at=? WHERE id=?').run(now, chatId)
    this.hub.append(chatId, 'message', messageById(this.db, id))
  }

  private saveCompactSummary(chatId: string, compactMessageId: string, summaryText: string) {
    const compactRow = this.db.prepare('SELECT row_id FROM messages WHERE id=?').get(compactMessageId)
    if (!compactRow) return
    const upToRowId = Number(compactRow.row_id)
    const trimmed = summaryText.trim()
    if (trimmed && trimmed !== '✓ Контекст сжат' && trimmed !== 'Контекст сжат') {
      storeChatSummary(this.db, chatId, trimmed, upToRowId)
    } else {
      refreshChatSummary(this.db, chatId, upToRowId)
    }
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
      worker.delegates.clear()
      const runningDelegates = this.db.prepare(`SELECT id FROM delegates WHERE chat_id=? AND status='running'`)
        .all(chatId) as { id: string }[]
      if (runningDelegates.length) {
        const now = Date.now()
        transaction(this.db, () => {
          this.db.prepare(`UPDATE delegates SET status='interrupted', finished_at=? WHERE chat_id=? AND status='running'`)
            .run(now, chatId)
          for (const row of runningDelegates) this.hub.append(chatId, 'delegate', { id: row.id })
        })
        this.hub.notify()
      }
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
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = undefined
    }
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
      await worker.restarting
      await worker.running
      await this.closeSession(chatId, worker)
    }))
  }
}

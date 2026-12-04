import { randomUUID } from 'node:crypto'
import type { Db } from '../storage/db.js'
import { transaction } from '../storage/db.js'
import { quoteFor, readDraft, storeDraft } from '../storage/history.js'
import type { Attachments } from '../storage/attachments.js'
import type { ScheduledMessage } from '../shared/protocol.js'
import { HttpError } from './errors.js'
import type { Hub } from './hub.js'
import type { Queue } from './queue.js'

type Row = Omit<ScheduledMessage, 'attachments'> & {
  chatId: string; owner: string; attachmentsJson: string; quoteId: string | null; quoteText: string | null
}
const columns = `id,chat_id AS chatId,owner,text,attachments_json AS attachmentsJson,run_at AS runAt,
  status,ticket,created_at AS createdAt,quote_id AS quoteId,quote_text AS quoteText`

function view(row: Row): ScheduledMessage {
  const { id, text, runAt, createdAt, status, ticket } = row
  return { id, text, runAt, createdAt, status, ticket, attachments: JSON.parse(row.attachmentsJson) }
}

export class Scheduler {
  private timer?: NodeJS.Timeout
  constructor(private readonly db: Db, private readonly queue: Queue, private readonly hub: Hub,
    private readonly files: Attachments) {}

  list(chatId: string, owner: string) {
    const pending = this.db.prepare(`SELECT ${columns} FROM scheduled_messages WHERE chat_id=? AND owner=?
      AND status='pending' ORDER BY run_at,id`).all(chatId, owner) as Row[]
    const recent = this.db.prepare(`SELECT ${columns} FROM scheduled_messages WHERE chat_id=? AND owner=?
      AND status<>'pending' ORDER BY run_at DESC,id LIMIT 50`).all(chatId, owner) as Row[]
    return [...pending, ...recent].map(view)
  }

  add(chatId: string, owner: string, input: { text: string; attachments: string[]; runAt: number;
    quoteId?: string; draftRevision?: number }) {
    const now = Date.now()
    if (!Number.isSafeInteger(input.runAt) || input.runAt <= now || input.runAt > 8.64e15) {
      throw new HttpError(400, 'Choose a future send time')
    }
    if (!input.text.trim() && !input.attachments.length) throw new HttpError(400, 'Message or attachment required')
    for (const id of input.attachments) {
      if (!this.files.owns(owner, id)) throw new HttpError(404, 'Attachment not found')
    }
    const quote = input.quoteId ? quoteFor(this.db, chatId, input.quoteId) : null
    const id = randomUUID()
    const row = transaction(this.db, () => {
      const row = this.db.prepare(`INSERT INTO scheduled_messages
        (id,chat_id,owner,text,attachments_json,run_at,created_at,quote_id,quote_text)
        VALUES (?,?,?,?,?,?,?,?,?) RETURNING ${columns}`)
        .get(id, chatId, owner, input.text, JSON.stringify(input.attachments), input.runAt, now,
          quote?.messageId ?? null, quote?.text ?? null) as Row
      if (input.draftRevision !== undefined && readDraft(this.db, owner, chatId).revision === input.draftRevision) {
        const draft = storeDraft(this.db, owner, chatId, { revision: input.draftRevision, text: '', quote: null, attachments: [] })
        this.hub.append(chatId, 'draft', draft, owner)
      }
      this.hub.append(chatId, 'scheduled', {}, owner)
      return row
    })
    this.hub.notify()
    return view(row)
  }

  cancel(chatId: string, owner: string, id: string) {
    const row = transaction(this.db, () => {
      const known = this.db.prepare(`SELECT ${columns} FROM scheduled_messages WHERE id=? AND chat_id=? AND owner=?`)
        .get(id, chatId, owner) as Row | undefined
      if (!known) throw new HttpError(404, 'Scheduled message not found')
      if (known.status === 'sent') throw new HttpError(409, 'Message is already in the queue')
      this.db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE id=?").run(id)
      this.hub.append(chatId, 'scheduled', {}, owner)
      return { ...known, status: 'cancelled' as const }
    })
    this.hub.notify()
    return view(row)
  }

  tick() {
    const now = Date.now()
    let cursor = -1
    let id = ''
    while (true) {
      const due = this.db.prepare(`SELECT ${columns} FROM scheduled_messages
        WHERE status='pending' AND run_at<=? AND (run_at,id)>(?,?) ORDER BY run_at,id LIMIT 100`)
        .all(now, cursor, id) as Row[]
      for (const row of due) {
        try {
          this.queue.enqueue(row.chatId, row.owner, { clientMessageId: `scheduled:${row.id}`, text: row.text,
            attachments: JSON.parse(row.attachmentsJson),
            quote: row.quoteId && row.quoteText !== null ? { messageId: row.quoteId, text: row.quoteText } : null }, row.id)
        } catch (error) {
          if (error instanceof HttpError && error.statusCode === 404) {
            this.db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE id=? AND status='pending'").run(row.id)
          } else if (!(error instanceof HttpError && error.statusCode === 409)) {
            console.error('Scheduled enqueue failed:', error instanceof Error ? error.name : 'unknown')
          }
        }
        cursor = row.runAt
        id = row.id
      }
      if (due.length < 100) break
    }
  }

  start() {
    const tick = () => {
      try { this.tick() }
      catch (error) { console.error('Scheduler tick failed:', error instanceof Error ? error.name : 'unknown') }
    }
    tick()
    this.timer = setInterval(tick, 15_000).unref()
  }

  close() { clearInterval(this.timer) }
}

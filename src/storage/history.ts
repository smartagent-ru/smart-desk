import { randomUUID } from 'node:crypto'
import type { Db } from './db.js'
import type { AttachmentInfo, Draft, HistoryMessage, Quote, QueueStatus, Receipt, TurnOutcome } from '../shared/protocol.js'
import { HttpError } from '../core/errors.js'

export type Chat = { id: string; title: string; owner: string; profile_id: string; updated_at: number; effort: string | null; selected_model: string | null; folder: string | null; sort_order: number; pinned_at: number | null; archived: number; deleted_at: number | null; queue_paused: number; router_locked: number; cwd: string | null }
export type QueueRow = {
  ticket: string; chat_id: string; author: string; client_id: string; message_id: string; input_hash: string
  status: QueueStatus; outcome: TurnOutcome; native_id: string | null; attempt: number; started_at: number | null
  finished_at: number | null; retry_safe: number; urgent: number
}
export type MessageRow = {
  row_id: number; id: string; role: 'user' | 'assistant'; text: string; created_at: number
  quote_id: string | null; quote_text: string | null; tool_steps: string
}
export function receipt(row: QueueRow): Receipt {
  const kinds = { queued: 'sqlite', dispatching: 'dispatch', delivered: 'native', uncertain: 'uncertain', cancelled: 'cancelled' } as const
  return { outcome: row.outcome, status: row.status, ticket: row.ticket, nativeId: row.native_id,
    sessionId: row.chat_id, clientMessageId: row.client_id, receiptKind: kinds[row.status],
    messageId: row.message_id, retryRequiresConfirmation: row.status === 'uncertain' && !row.retry_safe }
}
export function chatById(db: Db, id: string) {
  return db.prepare('SELECT * FROM chats WHERE id=?').get(id) as Chat | undefined
}
export function createChat(db: Db, chat: { id?: string; title: string; owner: string; profileId: string }) {
  const id = chat.id ?? randomUUID()
  const at = Date.now()
  db.prepare('INSERT INTO chats(id,title,owner,profile_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, chat.title, chat.owner, chat.profileId, at, at)
  return chatById(db, id)!
}
export function updateChatFromHistory(db: Db, chatId: string) {
  db.prepare(`UPDATE chats SET updated_at=coalesce((
    SELECT max(created_at) FROM messages WHERE chat_id=?
  ), updated_at) WHERE id=?`).run(chatId, chatId)
}

export function markImportedArchiveRead(db: Db, user: string, chatId: string, previous: number, last: number) {
  db.prepare(`INSERT INTO user_chats(user_id,chat_id,last_read_seq) VALUES (?,?,?)
    ON CONFLICT(user_id,chat_id) DO UPDATE SET last_read_seq=excluded.last_read_seq
    WHERE last_read_seq=0 OR last_read_seq=?`).run(user, chatId, last, previous)
}

export function storeChatUsage(db: Db, chatId: string, used: number, limit: number | null, at: number) {
  db.prepare(`INSERT INTO chat_usage VALUES (?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET
    used=excluded.used,context_limit=excluded.context_limit,updated_at=excluded.updated_at`).run(chatId, used, limit, at)
}
export function attachmentIds(db: Db, messageId: string) {
  return db.prepare('SELECT id FROM message_attachments WHERE message_id=? ORDER BY position')
    .all(messageId).map(row => String(row.id))
}
export function message(db: Db, row: MessageRow): HistoryMessage {
  const item = db.prepare('SELECT * FROM queue_items WHERE message_id=?').get(row.id) as QueueRow | undefined
  const attachmentInfo = db.prepare(`SELECT a.id,a.mime,a.size,a.name FROM message_attachments ma
    JOIN attachments a ON a.id=ma.id WHERE ma.message_id=? ORDER BY ma.position`).all(row.id) as AttachmentInfo[]
  return { id: row.id, role: row.role, text: row.text, createdAt: row.created_at,
    quote: row.quote_id ? { messageId: row.quote_id, text: row.quote_text ?? '' } : null,
    attachments: attachmentInfo.map(file => file.id), attachmentInfo, toolSteps: JSON.parse(row.tool_steps), ...(item && { receipt: receipt(item) }) }
}
export function messageById(db: Db, id: string) {
  const row = db.prepare('SELECT * FROM messages WHERE id=?').get(id) as MessageRow | undefined
  return row && message(db, row)
}

export function history(db: Db, chatId: string, limit: number, before?: string, anchor?: string, after?: string) {
  if ([before, anchor, after].filter(Boolean).length > 1) throw new HttpError(400, 'Choose one history cursor')
  const locate = (id: string) => {
    const key = db.prepare('SELECT created_at,row_id FROM messages WHERE chat_id=? AND id=?').get(chatId, id)
    if (!key) throw new HttpError(404, 'Message not found')
    return [Number(key.created_at), Number(key.row_id)] as const
  }
  const older = (count: number, id?: string) => (id
    ? db.prepare(`SELECT * FROM messages WHERE chat_id=? AND (created_at,row_id)<(?,?)
      ORDER BY created_at DESC,row_id DESC LIMIT ?`).all(chatId, ...locate(id), count)
    : db.prepare('SELECT * FROM messages WHERE chat_id=? ORDER BY created_at DESC,row_id DESC LIMIT ?').all(chatId, count)
  ) as MessageRow[]
  const newer = (count: number, id: string, include = false) => db.prepare(`
    SELECT * FROM messages WHERE chat_id=? AND (created_at,row_id) ${include ? '>=' : '>'} (?,?)
    ORDER BY created_at,row_id LIMIT ?
  `).all(chatId, ...locate(id), count) as MessageRow[]
  const half = Math.floor(limit / 2)
  const rows = anchor ? [...older(half, anchor).reverse(), ...newer(limit - half, anchor, true)] :
    after ? newer(limit, after) : older(limit, before).reverse()
  return { messages: rows.map(row => message(db, row)),
    cursor: rows.length && older(1, rows[0].id).length ? rows[0].id : null,
    nextCursor: rows.length && newer(1, rows.at(-1)!.id).length ? rows.at(-1)!.id : null }
}

export function quoteFor(db: Db, chatId: string, id: string): Quote {
  const row = db.prepare('SELECT text,role FROM messages WHERE id=? AND chat_id=?').get(id, chatId)
  if (!row) throw new HttpError(404, 'Quoted message not found')
  return { messageId: id, text: String(row.text).slice(0, 320) || 'Вложение' }
}

export function readDraft(db: Db, user: string, chatId: string): Draft {
  const row = db.prepare('SELECT * FROM drafts WHERE user_id=? AND chat_id=?').get(user, chatId)
  if (!row) return { text: '', quote: null, attachments: [], revision: 0 }
  return { text: String(row.text), quote: row.quote_id ? { messageId: String(row.quote_id), text: String(row.quote_text) } : null,
    attachments: JSON.parse(String(row.attachments)), revision: Number(row.revision) }
}
export function storeDraft(db: Db, user: string, chatId: string, draft: Draft) {
  const stored = { ...draft, revision: draft.revision + 1 }
  db.prepare(`INSERT INTO drafts VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET
    revision=excluded.revision,text=excluded.text,quote_id=excluded.quote_id,quote_text=excluded.quote_text,attachments=excluded.attachments`)
    .run(user, chatId, stored.revision, stored.text, stored.quote?.messageId ?? null, stored.quote?.text ?? null,
      JSON.stringify(stored.attachments))
  return stored
}

export function messageCounts(db: Db, chatId: string, lastReadSeq: number) {
  return db.prepare(`SELECT
    (SELECT count(*) FROM messages WHERE chat_id=? AND role='assistant' AND row_id>?) AS unread_count,
    (SELECT count(*) FROM messages WHERE chat_id=? AND needs_answer=1) AS question_count`)
    .get(chatId, lastReadSeq, chatId) as { unread_count: number; question_count: number }
}

export function nextQuestion(db: Db, chatId: string, direction: 'up' | 'down', from?: string) {
  const anchor = from && db.prepare('SELECT created_at,row_id FROM messages WHERE chat_id=? AND id=?').get(chatId, from)
  if (from && !anchor) throw new HttpError(404, 'Message not found')
  const order = direction === 'up' ? 'DESC' : 'ASC'
  const comparison = direction === 'up' ? '<' : '>'
  const row = db.prepare(`SELECT id FROM messages WHERE chat_id=? AND needs_answer=1 ${anchor ? `AND (created_at,row_id)${comparison}(?,?)` : ''}
    ORDER BY created_at ${order},row_id ${order} LIMIT 1`)
    .get(chatId, ...(anchor ? [anchor.created_at, anchor.row_id] : []))
  return { messageId: row?.id ?? null }
}

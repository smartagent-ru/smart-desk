import { randomUUID } from 'node:crypto'
import type { Sender } from '../shared/protocol.js'
import { HttpError } from '../core/errors.js'
import type { Queue } from '../core/queue.js'
import type { Db } from '../storage/db.js'
import { chatById } from '../storage/history.js'

export function resolveSession(db: Db, id: string) {
  const exact = chatById(db, id)
  if (exact) return exact
  const matches = db.prepare(`
    SELECT DISTINCT chat_id FROM (
      SELECT chat_id FROM chat_aliases WHERE alias=?
      UNION ALL SELECT chat_id FROM session_segments WHERE native_id=?
    ) LIMIT 2
  `).all(id, id)
  if (matches.length !== 1) return
  return chatById(db, String(matches[0].chat_id))
}

export function enqueueMail(queue: Queue, chatId: string, user: string, body: Record<string, unknown>,
  headerId: string | undefined, readText: (value: unknown) => string, attribution?: Sender) {
  const id = body.clientMessageId ?? body.client_message_id ?? headerId ?? randomUUID()
  if (typeof id !== 'string' || !id.trim() || id.length > 200) throw new HttpError(400, 'Invalid clientMessageId')
  const field = (value: unknown) => typeof value === 'string' ? value.slice(0, 512) : undefined
  const sender = field(body.sender ?? body.from)
  const replyAddress = field(body.replyAddress ?? body.replyTo ?? body.reply_to)
  return queue.enqueue(chatId, user, { text: readText(body.text ?? body.message), clientMessageId: id,
    quote: null, attachments: [], attribution, metadata: sender || replyAddress ? { sender, replyAddress } : undefined })
}

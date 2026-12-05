import type { Db } from './db.js'

type ContextMessage = { role: 'user' | 'assistant'; content: string }

// UTF-8 bytes plus framing give a conservative text estimate without a provider tokenizer.
export const textCost = (text: string) => Buffer.byteLength(text) + 8
export function confirmedContext(db: Db, chatId: string, budget: number, segmentId?: number) {
  const result: ContextMessage[] = []
  if (budget <= 0) return result
  const rows = db.prepare(`SELECT m.role,m.text AS content FROM messages m
    LEFT JOIN queue_items q ON q.message_id=m.id
    WHERE m.chat_id=? AND m.bridge_staging=0 AND (? IS NULL OR m.segment_id=?) AND m.text<>''
      AND (q.ticket IS NULL OR (q.status='delivered' AND q.finished_at IS NOT NULL))
    ORDER BY m.created_at DESC,m.row_id DESC`).iterate(chatId, segmentId ?? null, segmentId ?? null)
  for (const row of rows) {
    const cost = textCost(String(row.content))
    if (cost > budget) break
    budget -= cost
    result.push(row as ContextMessage)
  }
  return result.reverse()
}

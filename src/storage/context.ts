import { bridgeStage, type Db } from './db.js'

type ContextMessage = { role: 'user' | 'assistant'; content: string }
type CarryRow = { role: 'user' | 'assistant'; text: string; created_at: number; sender_kind: string | null }

export const CARRY_TEXT_BUDGET = 60_000
const CARRY_NORMAL_MESSAGE_LIMIT = 5_000
const CARRY_SERVICE_MESSAGE_LIMIT = 700
const CARRY_SERVICE_BUDGET_SHARE = 0.2

const CARRY_FRAMING = [
  'Ниже — сохранённая история этого же чата до переключения движка, профиля или модели (время МСК).',
  'Продолжай разговор, опираясь на неё как на свою память. Не говори, что не помнишь разговор. Уже обсуждённые факты перепроверяй только при необходимости.',
].join(' ')
const SHORT_CARRY_FRAMING = 'Продолжай чат по этой памяти, без лишних перепроверок.'
const MINIMAL_CARRY_FRAMING = 'Память чата'

// Europe/Moscow has used UTC+03:00 since the October 2014 transition.
const MSK_STANDARD_SINCE = Date.UTC(2014, 9, 25, 22)
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000
let historicalMoscowTime: Intl.DateTimeFormat | undefined

function formatMoscowTimestamp(timestampMs: number) {
  if (timestampMs >= MSK_STANDARD_SINCE) {
    return new Date(timestampMs + MSK_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ')
  }
  // Load historical time zone rules only for older imported messages.
  historicalMoscowTime ??= new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  })
  const parts = Object.fromEntries(historicalMoscowTime.formatToParts(timestampMs).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}

function isServiceCarryMessage(row: Pick<CarryRow, 'sender_kind' | 'text'>) {
  return row.sender_kind === 'service' || row.sender_kind === 'script' || row.text.trimStart().startsWith('🤖 Служба')
}

function truncateCarryText(text: string, limit: number) {
  if (text.length <= limit) return text
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
}

type CarryTextOptions = {
  budget?: number
  byteBudget?: number
  beforeSegmentId?: number
  excludeMessageId?: string
}

export function buildCarryText(db: Db, chatId: string, options: CarryTextOptions = {}) {
  const measure = options.byteBudget === undefined ? (text: string) => text.length : Buffer.byteLength
  const totalBudget = Math.min(options.budget ?? CARRY_TEXT_BUDGET, options.byteBudget ?? Infinity)
  const framing = [CARRY_FRAMING, SHORT_CARRY_FRAMING, MINIMAL_CARRY_FRAMING]
    .find(text => measure(text) + 64 <= totalBudget)
  if (!framing) return ''
  const availableBudget = totalBudget - measure(framing) - 2
  if (availableBudget <= 0) return ''
  const serviceBudget = Math.floor(totalBudget * CARRY_SERVICE_BUDGET_SHARE)
  const rows = db.prepare(`SELECT m.role,m.text,m.created_at,m.sender_kind FROM messages m
    LEFT JOIN queue_items q ON q.message_id=m.id
    WHERE m.chat_id=$chatId AND m.bridge_staging<>${bridgeStage.hidden} AND m.text<>''
      AND m.id IS NOT $excludeId
      AND ($beforeSegmentId IS NULL OR m.segment_id IS NULL OR m.segment_id < $beforeSegmentId)
      AND (q.ticket IS NULL OR (q.finished_at IS NOT NULL AND q.status IN ('delivered','uncertain')))
    ORDER BY m.created_at DESC,m.row_id DESC`).iterate({ $chatId: chatId, $excludeId: options.excludeMessageId ?? null,
    $beforeSegmentId: options.beforeSegmentId ?? null }) as IterableIterator<CarryRow>

  const selected: string[] = []
  let totalUsed = 0
  let serviceUsed = 0
  for (const row of rows) {
    const service = isServiceCarryMessage(row)
    const body = truncateCarryText(row.text, service ? CARRY_SERVICE_MESSAGE_LIMIT : CARRY_NORMAL_MESSAGE_LIMIT)
    if (!body.trim()) continue
    const label = `${formatMoscowTimestamp(row.created_at)} (МСК) ${row.role}: `
    const separator = selected.length ? 2 : 0
    const remaining = availableBudget - totalUsed - separator - measure(label)
    if (remaining <= 0) break
    let entry = label + body
    if (service && (measure(body) > remaining || serviceUsed + measure(entry) + separator > serviceBudget)) continue
    if (measure(body) > remaining) {
      if (options.byteBudget === undefined || totalUsed > serviceUsed || remaining <= 3) break
      const head = new TextDecoder().decode(Buffer.from(body).subarray(0, remaining - 3), { stream: true }).trimEnd()
      entry = label + head + '…'
    }
    const cost = measure(entry) + separator
    if (service) serviceUsed += cost
    totalUsed += cost
    selected.push(entry)
  }
  if (!selected.length) return ''
  return `${framing}\n\n${selected.reverse().join('\n\n')}`
}

// UTF-8 bytes plus framing give a conservative text estimate without a provider tokenizer.
export const textCost = (text: string) => Buffer.byteLength(text) + 8
export function confirmedContext(db: Db, chatId: string, budget: number, segmentId?: number, excludeMessageId?: string) {
  const result: ContextMessage[] = []
  if (budget <= 0) return result
  const rows = db.prepare(`SELECT m.role,m.text AS content FROM messages m
    LEFT JOIN queue_items q ON q.message_id=m.id
    WHERE m.chat_id=? AND m.bridge_staging=0 AND (? IS NULL OR m.segment_id=?) AND m.text<>'' AND m.id IS NOT ?
      AND (q.ticket IS NULL OR (q.status='delivered' AND q.finished_at IS NOT NULL))
    ORDER BY m.created_at DESC,m.row_id DESC`).iterate(chatId, segmentId ?? null, segmentId ?? null, excludeMessageId ?? null)
  for (const row of rows) {
    const cost = textCost(String(row.content))
    if (cost > budget) break
    budget -= cost
    result.push(row as ContextMessage)
  }
  return result.reverse()
}

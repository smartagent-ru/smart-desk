import { bridgeStage, type Db } from './db.js'

type ContextMessage = { role: 'user' | 'assistant'; content: string }
type CarryRow = { row_id: number; role: 'user' | 'assistant'; text: string; created_at: number; sender_kind: string | null }
type SelectedCarryItem = { rowId: number; createdAt: number; entry: string; size: number }
type DigestEntry = { text: string; highSignal: boolean }

export type ChatSummaryRecord = {
  chatId: string
  summaryText: string
  upToRowId: number
  updatedAt: number
}

export const CARRY_TEXT_BUDGET = 60_000
export const CARRY_SUMMARY_BUDGET = 15_000
export const CARRY_EARLY_SECTION_HEADER = '## Сжатый контекст ранней истории'
export const CARRY_RECENT_SECTION_HEADER = '## Последняя переписка'

const CARRY_SUMMARY_BUDGET_SHARE = 0.25
const CARRY_STORED_SUMMARY_SHARE = 0.6
const CARRY_NORMAL_MESSAGE_LIMIT = 5_000
const CARRY_SERVICE_MESSAGE_LIMIT = 700
const CARRY_SERVICE_BUDGET_SHARE = 0.2
const EARLY_ITEM_MAX_CHARS = 320

const CARRY_FRAMING = [
  'Ниже — сохранённая история этого же чата до переключения движка, профиля или модели (время МСК).',
  'Продолжай разговор, опираясь на неё как на свою память. Не говори, что не помнишь разговор. Уже обсуждённые факты перепроверяй только при необходимости.',
].join(' ')
const SHORT_CARRY_FRAMING = 'Продолжай чат по этой памяти, без лишних перепроверок.'
const MINIMAL_CARRY_FRAMING = 'Память чата'

const RAW_LOG_LINE = /^(?:at\s+\S+\s+\(|(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+)?\[?(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\]?[:\s]|\{"(?:level|time|timestamp|ts|msg|pid)":)/i
const HEADING_LINE = /^#{1,4}\s+\S/
const DECISION_LINE = /(?:^|[\s(«"'—–-])(?:итог|решени|договорил|вывод|сделано|задач|план|согласован|зафиксир|утвержд|требован|контракт|архитектур|ограничен|правил|статус|выбран|decision|conclusion|summary|agreed|fixed|resolved|done|todo|milestone)/i
const REFERENCE_LINE = /(?:(?:^|[\s(`"'])(?:\/?[\w.-]+\/[\w./-]+|\b[\w-]+\.(?:ts|tsx|js|mjs|cjs|json|toml|md|py|sh|sql|yml|yaml|env|service)\b)|#\d+\b|\b[A-Z]{2,10}-\d+\b)/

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
  if (limit <= 1) return '…'
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
}

function truncateMeasured(text: string, limit: number, byteMode: boolean) {
  if (limit <= 0) return ''
  if (!byteMode) return truncateCarryText(text, limit)
  if (Buffer.byteLength(text) <= limit) return text
  if (limit <= 3) return ''
  const head = new TextDecoder().decode(Buffer.from(text).subarray(0, limit - 3), { stream: true }).trimEnd()
  return head ? `${head}…` : ''
}

function stripLongCodeBlocks(text: string) {
  return text.replace(/```[^\n]*\n([\s\S]*?)```/g, (block, inner: string) =>
    inner.length > 120 || inner.split('\n').length > 3 ? '' : block)
}

function isNoiseLine(line: string) {
  if (!line) return true
  if (RAW_LOG_LINE.test(line)) return true
  if (line.length > 160 && !/\s/.test(line.slice(0, 160))) return true
  if (/^[-=_*~`#]{4,}$/.test(line)) return true
  return false
}

function isTrivialCompactMessage(text: string) {
  const trimmed = text.trim()
  return trimmed === '/compact' || trimmed === '✓ Контекст сжат' || trimmed === 'Контекст сжат'
}

function distillEarlyMessage(row: CarryRow): DigestEntry | null {
  if (isServiceCarryMessage(row) || isTrivialCompactMessage(row.text)) return null
  const cleaned = stripLongCodeBlocks(row.text)
  const lines = cleaned
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(line => !isNoiseLine(line))
  if (!lines.length) return null

  const pickedIndexes = new Set<number>([0])
  let highSignal = false
  let signalCount = 0
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const isSignal = HEADING_LINE.test(line) || DECISION_LINE.test(line) || REFERENCE_LINE.test(line)
    if (isSignal) {
      highSignal = true
      if (signalCount < 4) {
        pickedIndexes.add(index)
        signalCount++
      }
    }
  }
  if (row.role === 'assistant' && lines.length > 1) {
    pickedIndexes.add(lines.length - 1)
  }

  const ordered: string[] = []
  const seen = new Set<string>()
  for (const index of [...pickedIndexes].sort((a, b) => a - b)) {
    const line = lines[index]
    if (!seen.has(line)) {
      seen.add(line)
      ordered.push(line)
    }
  }
  const summary = truncateCarryText(ordered.join(' | '), EARLY_ITEM_MAX_CHARS)
  if (!summary) return null
  return {
    text: `- [${formatMoscowTimestamp(row.created_at)}] ${row.role}: ${summary}`,
    highSignal
  }
}

function fitDigestEntries(entries: DigestEntry[], budget: number, measure: (text: string) => number, byteMode: boolean) {
  if (!entries.length || budget <= 0) return ''
  let total = 0
  for (let i = 0; i < entries.length; i++) {
    total += measure(entries[i].text) + (i > 0 ? 1 : 0)
  }
  if (total <= budget) return entries.map(entry => entry.text).join('\n')

  const headBudget = Math.floor(budget * 0.4)
  const tailBudget = Math.floor(budget * 0.4)
  const selected = new Set<number>()
  let used = 0

  let headEnd = 0
  for (let i = 0; i < entries.length; i++) {
    const cost = measure(entries[i].text) + (selected.size ? 1 : 0)
    if (used + cost > headBudget && selected.size > 0) break
    if (used + cost > budget) break
    selected.add(i)
    used += cost
    headEnd = i + 1
  }

  let tailStart = entries.length
  let tailUsed = 0
  for (let i = entries.length - 1; i >= headEnd; i--) {
    const cost = measure(entries[i].text) + (selected.size ? 1 : 0)
    if (tailUsed + cost > tailBudget && tailUsed > 0) break
    if (used + cost > budget) break
    selected.add(i)
    used += cost
    tailUsed += cost
    tailStart = i
  }

  // Reserve a small allowance for gap markers when sampling middle entries.
  const gapAllowance = 80
  const middleLimit = Math.max(used, budget - gapAllowance)
  const middleHigh: number[] = []
  const middleOther: number[] = []
  for (let i = headEnd; i < tailStart; i++) {
    if (entries[i].highSignal) middleHigh.push(i)
    else middleOther.push(i)
  }
  const pickEvenly = (indices: number[]) => {
    if (!indices.length) return
    const step = Math.max(1, Math.floor(indices.length / 20))
    for (let pass = 0; pass < 2; pass++) {
      for (let pos = pass === 0 ? 0 : 1; pos < indices.length; pos += step) {
        const index = indices[pos]
        if (selected.has(index)) continue
        const cost = measure(entries[index].text) + (selected.size ? 1 : 0)
        if (used + cost > middleLimit) return
        selected.add(index)
        used += cost
      }
      if (step === 1) break
    }
  }
  pickEvenly(middleHigh)
  pickEvenly(middleOther)

  if (!selected.size) return truncateMeasured(entries[0].text, budget, byteMode)

  const ordered = [...selected].sort((a, b) => a - b)
  const lines: string[] = []
  let outputSize = 0
  for (let i = 0; i < ordered.length; i++) {
    const idx = ordered[i]
    if (i > 0 && idx > ordered[i - 1] + 1) {
      const skipped = idx - ordered[i - 1] - 1
      const marker = `… (пропущено ${skipped} ранних реплик)`
      const markerCost = measure(marker) + 1
      if (outputSize + markerCost <= budget) {
        lines.push(marker)
        outputSize += markerCost
      }
    }
    const line = entries[idx].text
    const lineCost = measure(line) + (lines.length ? 1 : 0)
    if (outputSize + lineCost > budget) break
    lines.push(line)
    outputSize += lineCost
  }
  return truncateMeasured(lines.join('\n'), budget, byteMode)
}

export function readChatSummary(db: Db, chatId: string): ChatSummaryRecord | null {
  const row = db.prepare('SELECT chat_id, summary_text, up_to_row_id, updated_at FROM chat_summaries WHERE chat_id=?').get(chatId)
  if (!row) return null
  return {
    chatId: String(row.chat_id),
    summaryText: String(row.summary_text),
    upToRowId: Number(row.up_to_row_id),
    updatedAt: Number(row.updated_at)
  }
}

export function storeChatSummary(db: Db, chatId: string, summaryText: string, upToRowId: number, updatedAt = Date.now()) {
  const trimmed = summaryText.trim()
  if (!trimmed) return
  db.prepare(`INSERT INTO chat_summaries(chat_id, summary_text, up_to_row_id, updated_at)
    VALUES (?,?,?,?)
    ON CONFLICT(chat_id) DO UPDATE SET
      summary_text=excluded.summary_text,
      up_to_row_id=excluded.up_to_row_id,
      updated_at=excluded.updated_at`).run(chatId, truncateCarryText(trimmed, CARRY_SUMMARY_BUDGET), upToRowId, updatedAt)
}

function buildEarlySummaryBlock(
  db: Db,
  chatId: string,
  budget: number,
  measure: (text: string) => number,
  byteMode: boolean,
  options: {
    beforeSegmentId?: number
    excludeMessageId?: string
    cutoffCreatedAt?: number
    cutoffRowId?: number
    maxRowId?: number
  }
) {
  if (budget <= 0) return ''
  const stored = readChatSummary(db, chatId)
  const afterRowId = stored?.upToRowId ?? 0

  const rows = db.prepare(`SELECT m.row_id,m.role,m.text,m.created_at,m.sender_kind FROM messages m
    LEFT JOIN queue_items q ON q.message_id=m.id
    WHERE m.chat_id=$chatId AND m.bridge_staging<>${bridgeStage.hidden} AND m.text<>''
      AND m.id IS NOT $excludeId
      AND ($beforeSegmentId IS NULL OR m.segment_id IS NULL OR m.segment_id < $beforeSegmentId)
      AND (q.ticket IS NULL OR (q.finished_at IS NOT NULL AND q.status IN ('delivered','uncertain')))
      AND m.row_id > $afterRowId
      AND ($maxRowId IS NULL OR m.row_id <= $maxRowId)
      AND ($cutoffRowId IS NULL OR m.created_at < $cutoffCreatedAt OR (m.created_at = $cutoffCreatedAt AND m.row_id < $cutoffRowId))
    ORDER BY m.created_at ASC,m.row_id ASC`).iterate({
    $chatId: chatId,
    $excludeId: options.excludeMessageId ?? null,
    $beforeSegmentId: options.beforeSegmentId ?? null,
    $afterRowId: afterRowId,
    $maxRowId: options.maxRowId ?? null,
    $cutoffCreatedAt: options.cutoffCreatedAt ?? null,
    $cutoffRowId: options.cutoffRowId ?? null
  }) as IterableIterator<CarryRow>

  const digestEntries: DigestEntry[] = []
  for (const row of rows) {
    const entry = distillEarlyMessage(row)
    if (entry) digestEntries.push(entry)
  }

  const parts: string[] = []
  let remaining = budget
  if (stored?.summaryText.trim()) {
    const storedLimit = digestEntries.length ? Math.floor(budget * CARRY_STORED_SUMMARY_SHARE) : budget
    const storedText = truncateMeasured(stored.summaryText.trim(), storedLimit, byteMode)
    if (storedText) {
      parts.push(storedText)
      remaining -= measure(storedText)
    }
  }
  if (digestEntries.length && remaining > 32) {
    const separator = parts.length ? 2 : 0
    const digest = fitDigestEntries(digestEntries, remaining - separator, measure, byteMode)
    if (digest) parts.push(digest)
  }
  return parts.join('\n\n')
}

export function refreshChatSummary(db: Db, chatId: string, upToRowId: number, updatedAt = Date.now()): ChatSummaryRecord | null {
  const summaryText = buildEarlySummaryBlock(db, chatId, CARRY_SUMMARY_BUDGET, text => text.length, false, { maxRowId: upToRowId })
  if (!summaryText) return readChatSummary(db, chatId)
  storeChatSummary(db, chatId, summaryText, upToRowId, updatedAt)
  return readChatSummary(db, chatId)
}

type CarryTextOptions = {
  budget?: number
  byteBudget?: number
  beforeSegmentId?: number
  excludeMessageId?: string
}

export function buildCarryText(db: Db, chatId: string, options: CarryTextOptions = {}) {
  const byteMode = options.byteBudget !== undefined
  const measure = byteMode ? Buffer.byteLength : (text: string) => text.length
  const totalBudget = Math.min(options.budget ?? CARRY_TEXT_BUDGET, options.byteBudget ?? Infinity)
  const framing = [CARRY_FRAMING, SHORT_CARRY_FRAMING, MINIMAL_CARRY_FRAMING]
    .find(text => measure(text) + 64 <= totalBudget)
  if (!framing) return ''
  const availableBudget = totalBudget - measure(framing) - 2
  if (availableBudget <= 0) return ''
  const serviceBudget = Math.floor(totalBudget * CARRY_SERVICE_BUDGET_SHARE)
  const rows = db.prepare(`SELECT m.row_id,m.role,m.text,m.created_at,m.sender_kind FROM messages m
    LEFT JOIN queue_items q ON q.message_id=m.id
    WHERE m.chat_id=$chatId AND m.bridge_staging<>${bridgeStage.hidden} AND m.text<>''
      AND m.id IS NOT $excludeId
      AND ($beforeSegmentId IS NULL OR m.segment_id IS NULL OR m.segment_id < $beforeSegmentId)
      AND (q.ticket IS NULL OR (q.finished_at IS NOT NULL AND q.status IN ('delivered','uncertain')))
    ORDER BY m.created_at DESC,m.row_id DESC`).iterate({ $chatId: chatId, $excludeId: options.excludeMessageId ?? null,
    $beforeSegmentId: options.beforeSegmentId ?? null }) as IterableIterator<CarryRow>

  const selected: SelectedCarryItem[] = []
  let totalUsed = 0
  let serviceUsed = 0
  let overflowed = false
  for (const row of rows) {
    const service = isServiceCarryMessage(row)
    const body = truncateCarryText(row.text, service ? CARRY_SERVICE_MESSAGE_LIMIT : CARRY_NORMAL_MESSAGE_LIMIT)
    if (!body.trim()) continue
    const label = `${formatMoscowTimestamp(row.created_at)} (МСК) ${row.role}: `
    const separator = selected.length ? 2 : 0
    const remaining = availableBudget - totalUsed - separator - measure(label)
    if (service && (remaining <= 0 || measure(body) > remaining || serviceUsed + measure(label + body) + separator > serviceBudget)) continue
    if (remaining <= 0) {
      overflowed = true
      break
    }
    let entry = label + body
    if (measure(body) > remaining) {
      if (!byteMode || totalUsed > serviceUsed || remaining <= 3) {
        overflowed = true
        break
      }
      const head = new TextDecoder().decode(Buffer.from(body).subarray(0, remaining - 3), { stream: true }).trimEnd()
      entry = label + head + '…'
      overflowed = true
    }
    const size = measure(entry)
    const cost = size + separator
    if (service) serviceUsed += cost
    totalUsed += cost
    selected.push({ rowId: Number(row.row_id), createdAt: Number(row.created_at), entry, size })
  }
  if (!selected.length) return ''

  if (overflowed) {
    const summaryBudget = Math.min(CARRY_SUMMARY_BUDGET, Math.floor(availableBudget * CARRY_SUMMARY_BUDGET_SHARE))
    const headersOverhead = measure(CARRY_EARLY_SECTION_HEADER) + 2 + 2 + measure(CARRY_RECENT_SECTION_HEADER) + 2
    const recentBudget = availableBudget - summaryBudget - headersOverhead
    if (summaryBudget >= 300 && recentBudget >= 300) {
      const recentItems: SelectedCarryItem[] = []
      let recentUsed = 0
      for (const item of selected) {
        const cost = item.size + (recentItems.length ? 2 : 0)
        if (recentUsed + cost > recentBudget) {
          if (recentItems.length === 0) {
            const fitted = truncateMeasured(item.entry, recentBudget, byteMode)
            if (fitted) {
              const fittedSize = measure(fitted)
              recentItems.push({ ...item, entry: fitted, size: fittedSize })
              recentUsed = fittedSize
            }
          }
          break
        }
        recentItems.push(item)
        recentUsed += cost
      }
      if (!recentItems.length) {
        return `${framing}\n\n${selected.reverse().map(item => item.entry).join('\n\n')}`
      }
      const cutoff = recentItems[recentItems.length - 1]
      const earlySummary = buildEarlySummaryBlock(db, chatId, summaryBudget, measure, byteMode, {
        beforeSegmentId: options.beforeSegmentId,
        excludeMessageId: options.excludeMessageId,
        cutoffCreatedAt: cutoff.createdAt,
        cutoffRowId: cutoff.rowId
      })
      if (earlySummary) {
        const recentTranscript = recentItems.reverse().map(item => item.entry).join('\n\n')
        return `${framing}\n\n${CARRY_EARLY_SECTION_HEADER}\n\n${earlySummary}\n\n${CARRY_RECENT_SECTION_HEADER}\n\n${recentTranscript}`
      }
    }
  }

  return `${framing}\n\n${selected.reverse().map(item => item.entry).join('\n\n')}`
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

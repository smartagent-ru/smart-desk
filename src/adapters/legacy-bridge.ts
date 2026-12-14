import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { ImportSource } from '../core/config.js'
import type { DelegateItem, LiveStatus } from '../shared/protocol.js'
import type { Db } from '../storage/db.js'

const exec = promisify(execFile)
const readCount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

function readDelegateItems(rows: unknown): DelegateItem[] | undefined {
  if (!Array.isArray(rows)) return
  const items = new Map<string, DelegateItem>()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const { id, title, status, summary, kind, engine, logPath } = row
    const startedAt = readCount(row.startedAt)
    if (typeof id !== 'string' || !id || typeof title !== 'string' ||
      (status !== 'running' && status !== 'completed' && status !== 'failed')) continue
    items.set(id, { id, title, status,
      ...(typeof summary === 'string' && { summary }),
      ...(typeof kind === 'string' && { kind }),
      ...(typeof engine === 'string' && { engine }),
      ...(startedAt && { startedAt }),
      ...(typeof logPath === 'string' && { logPath })
    })
  }
  return [...items.values()]
}

function readQueuedItems(rows: unknown): LiveStatus['queuedItems'] {
  if (!Array.isArray(rows)) return
  const items: NonNullable<LiveStatus['queuedItems']> = []
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || typeof row.text !== 'string') continue
    const createdAt = readCount(row.createdAt)
    items.push({ id: row.id, text: row.text, ...(createdAt !== undefined && { createdAt }) })
  }
  return items
}

export async function readLegacyStatuses([command, ...args]: string[], signal: AbortSignal) {
  const { stdout } = await exec(command, args, { timeout: 4000, signal, shell: false })
  const trimmed = stdout.trim()
  if (!trimmed) {
    console.warn(`Legacy status command returned empty stdout (len=${stdout.length})`)
    throw new Error(`Empty legacy status stdout (len=${stdout.length})`)
  }
  let snapshot: unknown
  try {
    snapshot = JSON.parse(trimmed)
  } catch (error) {
    const preview = trimmed.slice(0, 120).replace(/\s+/g, ' ')
    const detail = error instanceof Error ? error.message : String(error)
    console.warn(`Legacy status JSON parse failed (len=${trimmed.length}, preview=${JSON.stringify(preview)}): ${detail}`)
    throw new Error(`Invalid legacy status JSON (len=${trimmed.length})`)
  }
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Expected legacy status snapshot')
  const statuses = new Map<string, LiveStatus>()
  for (const [id, value] of Object.entries(snapshot)) {
    if (!value || typeof value !== 'object') continue
    const { state, label, action, startedAt, queuePaused, ...counts } = value as Record<string, unknown>
    if ((state !== 'running' && state !== 'delegate' && state !== 'idle' && state !== 'stopped') || typeof label !== 'string') continue
    const delegateItems = readDelegateItems(counts.delegateItems)
    const delegates = delegateItems?.filter(item => item.status === 'running').length ?? readCount(counts.delegates)
    const stepCount = readCount(counts.stepCount)
    const activeToolCount = readCount(counts.activeToolCount)
    const queuedItems = readQueuedItems(counts.queuedItems)
    statuses.set(id, {
      state: state === 'delegate' ? 'idle' : state,
      label,
      ...(typeof action === 'string' && { action }),
      ...(typeof startedAt === 'number' && Number.isSafeInteger(startedAt) && startedAt > 0 && { startedAt }),
      ...(stepCount !== undefined && { stepCount }),
      ...(activeToolCount !== undefined && { activeToolCount }),
      ...(queuedItems && { queuedItems }),
      ...(typeof queuePaused === 'boolean' && { queuePaused }),
      ...(delegateItems && { delegateItems }),
      ...(state === 'delegate' && !delegateItems ? { delegates: Math.max(1, delegates ?? 0) } : delegates !== undefined && { delegates })
    })
  }
  return statuses
}

export function bridgeRoute(db: Db, source: ImportSource) {
  if (!source.bridgeSendCommand) return
  const segment = db.prepare('SELECT native_id FROM session_segments WHERE source_id=? AND chat_id=?')
    .get(source.id, source.chatId)
  const nativeId = source.nativeId ?? segment?.native_id
  if (typeof nativeId === 'string') return { source, nativeId, command: source.bridgeSendCommand }
}

export function sendLegacy(route: NonNullable<ReturnType<typeof bridgeRoute>>, input: {
  text: string; messageId: string; senderLabel: string
}, signal: AbortSignal) {
  const { text, messageId, senderLabel } = input
  const values = { native_id: route.nativeId, message_id: messageId, text, sender_label: senderLabel }
  const hasText = route.command.some(arg => arg.includes('{text}'))
  const [command, ...args] = route.command.map(arg =>
    arg.replace(/\{(native_id|message_id|text|sender_label)\}/g, (_match, field: keyof typeof values) => values[field]))
  if (!hasText) args.push(text)
  return exec(command, args, { timeout: 15_000, signal, shell: false })
}

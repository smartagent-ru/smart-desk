import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { ImportSource } from '../core/config.js'
import type { LiveStatus } from '../shared/protocol.js'
import type { Db } from '../storage/db.js'

const exec = promisify(execFile)
const readCount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

export async function readLegacyStatuses([command, ...args]: string[], signal: AbortSignal) {
  const { stdout } = await exec(command, args, { timeout: 4000, signal, shell: false })
  const snapshot = JSON.parse(stdout)
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Expected legacy status snapshot')
  const statuses = new Map<string, LiveStatus>()
  for (const [id, value] of Object.entries(snapshot)) {
    if (!value || typeof value !== 'object') continue
    const { state, label, action, startedAt, ...counts } = value as Record<string, unknown>
    if ((state !== 'running' && state !== 'delegate' && state !== 'idle' && state !== 'stopped') || typeof label !== 'string') continue
    const delegates = readCount(counts.delegates)
    const stepCount = readCount(counts.stepCount)
    const activeToolCount = readCount(counts.activeToolCount)
    statuses.set(id, {
      state: state === 'delegate' ? 'idle' : state,
      label,
      ...(typeof action === 'string' && { action }),
      ...(typeof startedAt === 'number' && Number.isSafeInteger(startedAt) && startedAt > 0 && { startedAt }),
      ...(stepCount !== undefined && { stepCount }),
      ...(activeToolCount !== undefined && { activeToolCount }),
      ...(state === 'delegate' ? { delegates: Math.max(1, delegates ?? 0) } : delegates !== undefined && { delegates })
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

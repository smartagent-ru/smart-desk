import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { ImportSource } from '../core/config.js'
import type { Db } from '../storage/db.js'

const exec = promisify(execFile)

export function bridgeRoute(db: Db, source: ImportSource) {
  if (!source.bridgeSendCommand) return
  const segment = db.prepare('SELECT native_id FROM session_segments WHERE source_id=? AND chat_id=?')
    .get(source.id, source.chatId)
  const nativeId = source.nativeId ?? segment?.native_id
  if (typeof nativeId === 'string') return { source, nativeId, command: source.bridgeSendCommand }
}

export function sendLegacy(route: NonNullable<ReturnType<typeof bridgeRoute>>, text: string, messageId: string, signal: AbortSignal) {
  const hasText = route.command.some(arg => arg.includes('{text}'))
  const [command, ...args] = route.command.map(arg =>
    arg.replace(/\{(native_id|message_id|text)\}/g, (_match, field) => field === 'native_id' ? route.nativeId : field === 'message_id' ? messageId : text))
  if (!hasText) args.push(text)
  return exec(command, args, { timeout: 15_000, signal, shell: false })
}

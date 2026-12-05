import type { Sender } from '../shared/protocol.js'

const liveMarkers = /\u2063\u200c\u200b\u200c\u2063|\u200c\u200c/g
const startsWithLiveMarker = new RegExp(`^(?:${liveMarkers.source})`)
const chatPrefix = /^(?:✉️?\s*)?От чата\s+/
const scriptPrefixes: [RegExp, string][] = [
  [/^🤖 Служба/, 'Служба'],
  [/^(?:⛔ Делегат|✓ Делегат|⚠️ Падение делегата|Делегат:|\[delegate:)/, 'Делегат'],
  [/^От фонового воркера/, 'Фоновый воркер'],
  [/^Сторож /, 'Сторож'],
  [/^Сводка полосы/, 'Сводка полосы'],
  [/^Суточный итог/, 'Суточный итог'],
  [/^\[AUTOFIX\]/, 'AUTOFIX'],
  [/^Переоткрыта https/, 'Служба']
]
const scriptPath = /(?:^|[\s«"'\x60(=])((?:\/[\p{L}\p{N}_.@+-]+)+\.(?:py|sh|bash|js|mjs|cjs|ts|rb|pl|php))(?=$|[\s»"'\x60):,;])/imu

export function visibleMessageText(text: string) { return text.replace(liveMarkers, '') }

export function classifySender(role: 'user' | 'assistant', text: string, author?: string | null): Sender {
  if (role === 'assistant') return { senderKind: 'agent', senderLabel: 'Агент' }
  if (!startsWithLiveMarker.test(text)) {
    const input = text.trimStart()
    const chat = chatPrefix.exec(input)
    if (chat) {
      const firstLine = input.slice(chat[0].length).split('\n', 1)[0].trim()
      const name = /^(?:«([^»]+)»|"([^"]+)")/.exec(firstLine)
      const title = name?.[1] ?? name?.[2] ?? firstLine.replace(/[:：].*$/, '').trim()
      return { senderKind: 'chat', senderLabel: title ? `Чат «${title}»` : 'Другой чат' }
    }
    const script = scriptPrefixes.find(([prefix]) => prefix.test(input))
    if (script || /Код письма:|Лог: \//.test(input)) {
      const senderSource = scriptPath.exec(input)?.[1]
      const service = /^🤖 Служба\s+(?:«([^»]+)»|"([^"]+)"|([\w.-]+)(?=\s|:|$))/.exec(input)
      const name = service?.[1] ?? service?.[2] ?? service?.[3]
      return { senderKind: 'script', senderLabel: name ? `Служба «${name}»` : script?.[1] ?? 'Служба', senderSource }
    }
  }
  return { senderKind: 'human', senderLabel: author ?? 'Вы' }
}

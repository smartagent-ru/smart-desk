export const ttsKinds = ['elevenlabs', 'openai-compat', 'gemini', 'silero', 'browser'] as const
export type TtsKind = typeof ttsKinds[number]
export type TtsProviderInput = {
  name: string
  kind: TtsKind
  baseUrl?: string | null
  apiKey?: string | null
  model?: string | null
  voice?: string | null
  speed?: number
  default?: boolean
}
export type TtsProviderInfo = Omit<TtsProviderInput, 'apiKey'> & {
  id: string
  speed: number
  default: boolean
  hasKey: boolean
  fromConfig: boolean
  builtIn?: boolean
}
export type TtsSpeech = { text: string; providerId?: string; voice?: string; speed?: number }

export function splitTtsText(text: string, limit = 2500): string[] {
  const chunks: string[] = []
  let rest = text.trim()
  while (rest.length > limit) {
    const space = rest.lastIndexOf(' ', limit)
    const end = space >= limit / 2 ? space : limit - Number(/[\uD800-\uDBFF]/.test(rest[limit - 1]))
    chunks.push(rest.slice(0, end))
    rest = rest.slice(end).trimStart()
  }
  if (rest) chunks.push(rest)
  return chunks
}

const KNOWN_SERVERS: Record<string, string> = {
  '188.40.237.159': 'основной сервер',
  '65.21.89.23': 'сервер граберов',
  '65.21.20.147': 'боевой сервер СмартАгент',
  '91.132.224.139': 'сервер ИИ-поиска',
  '5.35.97.131': 'сервер телефонии',
  '157.180.94.36': 'сервер вебчата',
  '147.45.98.242': 'сервер вебчата',
  '46.62.239.183': 'сервер скрапера',
  '147.45.237.210': 'сервер Таймвеб',
  '192.168.2.121': 'сервер хранения'
}

export function formatSpeechTime(timestamp?: number): string {
  if (!timestamp) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date)
  const hour = Number(parts.find(x => x.type === 'hour')?.value)
  const minute = Number(parts.find(x => x.type === 'minute')?.value)
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return ''
  const units = ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять',
    'десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать',
    'семнадцать', 'восемнадцать', 'девятнадцать']
  const words = (n: number, female: boolean): string => {
    if (n < 20) return female && n === 1 ? 'одна' : female && n === 2 ? 'две' : units[n]
    return ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят'][Math.floor(n / 10)] + (n % 10 ? ' ' + words(n % 10, female) : '')
  }
  const form = (n: number, one: string, few: string, many: string) =>
    n % 100 >= 11 && n % 100 <= 14 ? many : n % 10 === 1 ? one : n % 10 >= 2 && n % 10 <= 4 ? few : many
  return `Сообщение в ${words(hour, false)} ${form(hour, 'час', 'часа', 'часов')} ${words(minute, true)} ${form(minute, 'минута', 'минуты', 'минут')}.`
}

export function prepareTtsText(text: string): string {
  return text
    .replace(/^[\t ]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[\t ]{0,3}\1[`~]*[\t ]*(?=\r?$)|(?![\s\S]))/gm, 'блок кода. ')
    .replace(/(`{3,})[\s\S]*?\1/g, 'блок кода')
    // Strip automated reply instructions & service footers
    .replace(/^.*↩️?\s*Ответ отправляйте ровно в чат-отправитель:.*$/gm, '')
    .replace(/^\s*Заказчик:.*$/gm, '')
    .replace(/^\s*🤖\s*Служба\s*«[^»]+»\s*$/gm, '')
    .replace(/^\s*✉️?\s*От чата\s*«([^»]+)»/gm, 'От чата $1.')
    // Strip markdown table divider rows
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, '')
    .replace(/!?\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>`]+/gi, url => 'ссылка' + (url.match(/[.,!?;:]+$/)?.[0] ?? ''))
    // Known hostnames & server IPs -> friendly Russian names
    .replace(/\bds-web\b/gi, 'боевой сервер сайта')
    .replace(/\bgrabbers-prod(?:read)?\b/gi, 'сервер граберов')
    .replace(/\b(\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?\b/g, (_m, ip: string) => KNOWN_SERVERS[ip] ?? 'сервер')
    // Strip technical IDs, UUIDs, PIDs, tickets, commit hashes
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\blegacy-[0-9a-f]{8,}\b/gi, '')
    .replace(/\b(?:GH\d+-C\d+|comment_id[:=]\s*\d+|ticket[:=]\s*[a-z0-9-]+|PID\s*\d+|rc=\d+|invocation\s+ID[:=]\s*[a-z0-9-]+)\b/gi, '')
    .replace(/\bchat-send\s+\S+/gi, '')
    .replace(/\bкоммит\s+[0-9a-f]{7,40}\b/gi, 'коммит')
    .replace(/\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi, '')
    .replace(/(?:[\w]:)?(?:[\\/][^\s\\/`<>()]+){2,}/g, path =>
      path.length > 32 ? path.split(/[\\/]/).at(-1)! : path)
    .replace(/^\s*(?:>\s*)+/gm, '')
    .replace(/^\s*(?:[-*+•▪]\s+|#{1,6}\s+)/gm, '')
    .replace(/^\s*[-—–_=]{3,}\s*$/gm, '')
    .replace(/\*\*|__|`+|~~/g, '')
    .replace(/(?<!\w)([*_])([^\n*_]+)\1(?!\w)/g, '$2')
    .replace(/\(\s*[,·;:\s-]*\)/g, '')
    .replace(/[|]/g, ', ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

export const ttsKinds = ['elevenlabs', 'openai-compat', 'gemini', 'browser'] as const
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

export function prepareTtsText(text: string): string {
  return text
    .replace(/^[\t ]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[\t ]{0,3}\1[`~]*[\t ]*(?=\r?$)|(?![\s\S]))/gm, 'блок кода. ')
    .replace(/(`{3,})[\s\S]*?\1/g, 'блок кода')
    .replace(/!?\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>`]+/gi, url => 'ссылка' + (url.match(/[.,!?;:]+$/)?.[0] ?? ''))
    .replace(/(?:[\w]:)?(?:[\\/][^\s\\/`<>()]+){2,}/g, path =>
      path.length > 32 ? path.split(/[\\/]/).at(-1)! : path)
    .replace(/^\s*(?:>\s*)+/gm, '')
    .replace(/^\s*(?:[-*+]\s+|#{1,6}\s+)/gm, '')
    .replace(/\*\*|__|`+|~~/g, '')
    .replace(/(?<!\w)([*_])([^\n*_]+)\1(?!\w)/g, '$2')
    .replace(/\s+/g, ' ')
    .trim()
}

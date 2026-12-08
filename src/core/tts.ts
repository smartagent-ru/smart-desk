import { readFile } from 'node:fs/promises'
import type { Config, TtsProviderConfig } from './config.js'
import { HttpError } from './errors.js'
import type { StoredTtsProvider, TtsStorage } from '../storage/tts.js'
import { prepareTtsText, splitTtsText, type TtsProviderInfo, type TtsSpeech } from '../shared/tts.js'

export { prepareTtsText }

type Provider = StoredTtsProvider | TtsProviderConfig
type AvailableProvider = Provider & { builtIn?: boolean }

function pcmToWav(pcm: Buffer, sampleRate = 24000, channels = 1, bitsPerSample = 16): Buffer {
  const header = Buffer.alloc(44)
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

export class Tts {
  private readonly configured: Map<string, TtsProviderConfig>

  constructor(private readonly storage: TtsStorage, private readonly config: Pick<Config, 'ttsProviders' | 'ttsEnv'>) {
    this.configured = new Map(config.ttsProviders.map(provider => [provider.id, provider]))
  }

  private providers() {
    const providers: AvailableProvider[] = [
      ...this.storage.list().filter(provider => !this.configured.has(provider.id)),
      ...this.configured.values()
    ]
    if (!providers.some(provider => provider.kind === 'browser')) {
      let id = 'browser'
      while (providers.some(provider => provider.id === id)) id += '-builtin'
      providers.push({ id, name: 'Браузер (встроенный)', kind: 'browser', builtIn: true })
    }
    return providers
  }

  isConfigured(id: string) { return this.configured.has(id) }

  private async keys(provider: Provider) {
    if (provider.kind === 'browser') return []
    if (!('apiKeyFiles' in provider)) return provider.apiKey ? [provider.apiKey] : []
    const { apiKeyFiles, apiKeyEnv } = provider
    const keys = await Promise.all(apiKeyFiles.map(file => readFile(file, 'utf8').then(key => key.trim(), () => '')))
    if (apiKeyEnv) keys.push(this.config.ttsEnv(apiKeyEnv)?.trim() ?? '')
    return [...new Set(keys.filter(Boolean))]
  }

  async info(provider: AvailableProvider): Promise<TtsProviderInfo> {
    const { id, name, kind, baseUrl, model, voice, speed = 1, default: isDefault = false, builtIn } = provider
    return { id, name, kind, baseUrl, model, voice, speed, default: isDefault,
      hasKey: (await this.keys(provider)).length > 0, fromConfig: 'apiKeyFiles' in provider, builtIn }
  }

  list() { return Promise.all(this.providers().map(provider => this.info(provider))) }

  async speak(input: TtsSpeech, signal?: AbortSignal) {
    const providers = this.providers()
    const provider = input.providerId === undefined
      ? providers.find(provider => provider.default) ?? providers.find(provider => provider.kind === 'browser')
      : providers.find(provider => provider.id === input.providerId)
    if (!provider) throw new HttpError(404, 'Сервис озвучки не найден')
    const text = splitTtsText(prepareTtsText(input.text))[0]
    if (!text) throw new HttpError(400, 'Нет текста для озвучки')
    const voice = input.voice ?? provider.voice ?? (provider.kind === 'openai-compat' ? 'alloy' : undefined)
    const speed = input.speed ?? provider.speed ?? 1
    if (provider.kind === 'browser') return { kind: 'browser' as const, text, voice, speed }

    const eleven = provider.kind === 'elevenlabs'
    const gemini = provider.kind === 'gemini'
    const silero = provider.kind === 'silero'
    if (eleven && !voice) throw new HttpError(400, 'Укажите ID голоса ElevenLabs')
    const base = (provider.baseUrl ?? (
      eleven ? 'https://api.elevenlabs.io/v1'
        : gemini ? 'https://generativelanguage.googleapis.com/v1beta'
          : silero ? 'http://127.0.0.1:3031'
            : 'https://api.openai.com/v1'
    )).replace(/\/+$/, '')
    const url = eleven
      ? `${base}/text-to-speech/${encodeURIComponent(voice!)}?output_format=mp3_44100_128`
      : gemini
        ? `${base}/models/${encodeURIComponent(provider.model || 'gemini-3.1-flash-tts-preview')}:generateContent`
        : silero
          ? `${base}/tts`
          : `${base}/audio/speech`
    const payload = eleven
      ? { text, model_id: provider.model || 'eleven_flash_v2_5', ...(speed !== 1 && { voice_settings: { speed } }) }
      : gemini
        ? {
            contents: [{ parts: [{ text }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice || 'Orus' } } }
            }
          }
        : silero
          ? { text, speaker: voice || 'xenia', speed }
          : { model: provider.model || 'tts-1', voice, input: text, speed, response_format: 'mp3' }
    const keys = await this.keys(provider)
    const attempts = keys.length ? keys : [undefined]
    let status: number | undefined
    for (const key of attempts) {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      if (key) headers.set(eleven ? 'xi-api-key' : gemini ? 'x-goog-api-key' : 'Authorization', eleven || gemini ? key : `Bearer ${key}`)
      try {
        const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal, redirect: 'manual' })
        if (response.ok) {
          if (gemini) {
            const data = await response.json() as {
              candidates?: { content?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] } }[]
            }
            const inline = data.candidates?.[0]?.content?.parts?.find(p => p.inlineData?.data)?.inlineData
            if (!inline?.data) throw new HttpError(502, 'Google TTS вернул пустой аудиоответ')
            const raw = Buffer.from(inline.data, 'base64')
            const mime = (inline.mimeType ?? '').toLowerCase()
            if (mime.includes('l16') || mime.includes('pcm')) {
              const rateMatch = mime.match(/rate=(\d+)/)
              const rate = rateMatch ? Number(rateMatch[1]) : 24000
              return { kind: 'audio' as const, audio: pcmToWav(raw, Number.isFinite(rate) ? rate : 24000), contentType: 'audio/wav' }
            }
            return { kind: 'audio' as const, audio: raw, contentType: inline.mimeType || 'audio/wav' }
          }
          if (silero) {
            return {
              kind: 'audio' as const,
              audio: Buffer.from(await response.arrayBuffer()),
              contentType: response.headers.get('content-type') || 'audio/wav'
            }
          }
          return { kind: 'audio' as const, audio: Buffer.from(await response.arrayBuffer()), contentType: 'audio/mpeg' }
        }
        status = response.status
        await response.body?.cancel()
        if (!(eleven || gemini) || ![401, 402, 403, 429].includes(status)) break
      } catch (error) {
        if (error instanceof HttpError) throw error
        const cause = error instanceof Error ? error.cause as { code?: string } | undefined : undefined
        console.warn('[tts]', 'Ошибка запроса озвучки', error instanceof Error ? error.name : 'UnknownError', cause?.code)
        status = undefined
        if (signal?.aborted) break
      }
    }
    throw new HttpError(502, status === undefined ? 'Сервис озвучки недоступен' : `Сервис озвучки вернул HTTP ${status}`)
  }
}

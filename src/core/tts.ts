import { readFile } from 'node:fs/promises'
import type { Config, TtsProviderConfig } from './config.js'
import { HttpError } from './errors.js'
import type { StoredTtsProvider, TtsStorage } from '../storage/tts.js'
import { prepareTtsText, splitTtsText, type TtsProviderInfo, type TtsSpeech } from '../shared/tts.js'

export { prepareTtsText }

type Provider = StoredTtsProvider | TtsProviderConfig
type AvailableProvider = Provider & { builtIn?: boolean }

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
    if (eleven && !voice) throw new HttpError(400, 'Укажите ID голоса ElevenLabs')
    const base = (provider.baseUrl ?? (eleven ? 'https://api.elevenlabs.io/v1' : 'https://api.openai.com/v1')).replace(/\/+$/, '')
    const url = eleven ? `${base}/text-to-speech/${encodeURIComponent(voice!)}?output_format=mp3_44100_128` : `${base}/audio/speech`
    const payload = eleven
      ? { text, model_id: provider.model || 'eleven_flash_v2_5', ...(speed !== 1 && { voice_settings: { speed } }) }
      : { model: provider.model || 'tts-1', voice, input: text, speed, response_format: 'mp3' }
    const keys = await this.keys(provider)
    const attempts = keys.length ? keys : [undefined]
    let status: number | undefined
    for (const key of attempts) {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      if (key) headers.set(eleven ? 'xi-api-key' : 'Authorization', eleven ? key : `Bearer ${key}`)
      try {
        const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal, redirect: 'manual' })
        if (response.ok) return { kind: 'audio' as const, audio: Buffer.from(await response.arrayBuffer()) }
        status = response.status
        await response.body?.cancel()
        if (!eleven || ![401, 402, 429].includes(status)) break
      } catch (error) {
        const cause = error instanceof Error ? error.cause as { code?: string } | undefined : undefined
        console.warn('[tts]', 'Ошибка запроса озвучки', error instanceof Error ? error.name : 'UnknownError', cause?.code)
        status = undefined
        if (signal?.aborted) break
      }
    }
    throw new HttpError(502, status === undefined ? 'Сервис озвучки недоступен' : `Сервис озвучки вернул HTTP ${status}`)
  }
}

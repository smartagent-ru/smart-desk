import { useEffect, useRef, useState } from 'preact/hooks'
import { formatSpeechTime, prepareTtsText, splitTtsText, type TtsKind, type TtsProviderInfo, type TtsProviderInput } from '../shared/tts'
import { api } from './api'
import { Modal } from './wave-controls'

const speeds = [0.8, 1, 1.25, 1.5, 1.75, 2]
const speedLabel = (speed: number) => `${speed === 1 ? '1.0' : speed}×`
const kinds: Record<TtsKind, string> = { elevenlabs: 'ElevenLabs', 'openai-compat': 'OpenAI API', gemini: 'Google Gemini', silero: 'Silero (локально)', browser: 'Браузер' }
const testText = 'Здравствуйте! Так звучит голос в Smart Desk.'
type Status = 'loading' | 'playing' | 'paused'
type Preferences = { providerId?: string; speed?: number; autoplay?: boolean; defaultSeen?: string }
type Reading = { id: string; text: string; createdAt?: number; automatic?: boolean }
type Playback = Reading & {
  abort: AbortController
  status: Status
  provider?: TtsProviderInfo
  chunks: string[]
  speed: number
  audio?: HTMLAudioElement
  url?: string
  utterance?: SpeechSynthesisUtterance
  remaining: string
  boundary: number
}

export function useTts(user: string, report: (error: unknown) => void) {
  const key = `cockpit.tts:${user}`
  const [preferences, setPreferences] = useState<Preferences>(() => {
    try { return JSON.parse(localStorage.getItem(key) ?? '{}') ?? {} }
    catch { return {} }
  })
  const prefs = useRef(preferences)
  const [providers, setProviders] = useState<TtsProviderInfo[]>()
  const catalog = useRef<TtsProviderInfo[]>()
  const loading = useRef<Promise<TtsProviderInfo[]>>()
  const [player, setPlayer] = useState<{ id: string; status: Status }>()
  const [listening, setListening] = useState(false)
  const listeningRef = useRef(false)
  const audioCtx = useRef<AudioContext | null>(null)
  const waitTimer = useRef<number | null>(null)
  const [testError, setTestError] = useState('')
  const current = useRef<Playback>()
  const pending = useRef<Reading[]>([])

  function ensureAudioCtx() {
    if (typeof window === 'undefined') return null
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) return null
    if (!audioCtx.current || audioCtx.current.state === 'closed') audioCtx.current = new Ctor()
    if (audioCtx.current.state === 'suspended') void audioCtx.current.resume().catch(() => {})
    return audioCtx.current
  }

  function playTone(wait: boolean) {
    const ctx = ensureAudioCtx()
    if (!ctx || ctx.state !== 'running') return
    try {
      const t = ctx.currentTime
      const o = ctx.createOscillator()
      const g = ctx.createGain()
      o.onended = () => { o.disconnect(); g.disconnect() }
      o.type = 'sine'
      o.frequency.value = wait ? 440 : 660
      g.gain.setValueAtTime(0, t)
      g.gain.linearRampToValueAtTime(wait ? 0.014 : 0.018, t + 0.025)
      g.gain.linearRampToValueAtTime(0, t + 0.12)
      o.connect(g)
      g.connect(ctx.destination)
      o.start(t)
      o.stop(t + 0.13)
    } catch {}
  }

  function stopWaitTimer() {
    if (waitTimer.current !== null) {
      window.clearInterval(waitTimer.current)
      waitTimer.current = null
    }
  }

  function startWaitTimer() {
    stopWaitTimer()
    waitTimer.current = window.setInterval(() => {
      if (!listeningRef.current) { stopWaitTimer(); return }
      const st = current.current?.status
      if (st !== 'playing' && st !== 'paused') playTone(true)
    }, 2500)
  }

  function reload() {
    return loading.current ??= api.ttsProviders().then(items => {
      const serverDefault = items.find(item => item.default)?.id
      if (serverDefault && prefs.current.defaultSeen !== serverDefault) {
        save({ providerId: undefined, defaultSeen: serverDefault })
      }
      catalog.current = items
      setProviders(items)
      return items
    }).finally(() => { loading.current = undefined })
  }

  function save(patch: Preferences) {
    prefs.current = { ...prefs.current, ...patch }
    setPreferences(prefs.current)
    localStorage.setItem(key, JSON.stringify(prefs.current))
  }

  function selected(items?: TtsProviderInfo[]) {
    return items?.find(item => item.id === prefs.current.providerId) ??
      items?.find(item => item.default) ?? items?.find(item => item.kind === 'browser')
  }

  function status(playback: Playback, value: Status) {
    playback.status = value
    setPlayer({ id: playback.id, status: value })
  }

  function releaseAudio(playback: Playback) {
    const { audio, url } = playback
    playback.audio = undefined
    playback.url = undefined
    if (audio) {
      audio.onended = audio.onerror = null
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
    if (url) URL.revokeObjectURL(url)
  }

  function stop() {
    listeningRef.current = false
    setListening(false)
    stopWaitTimer()
    pending.current = []
    dispose()
  }

  function dispose() {
    const playback = current.current
    if (!playback) return
    current.current = undefined
    playback.abort.abort()
    releaseAudio(playback)
    if (playback.utterance) window.speechSynthesis.cancel()
    setPlayer(undefined)
  }

  function finish(playback: Playback, error?: unknown) {
    if (current.current !== playback) return
    dispose()
    if (error) {
      if (playback.id === 'tts-test') setTestError(error instanceof Error ? error.message : String(error))
      else report(error)
    }
    const next = pending.current.shift()
    if (next) start(next)
  }

  function browserSpeech(playback: Playback) {
    const synth = window.speechSynthesis
    if (!synth || !window.SpeechSynthesisUtterance) throw new Error('В этом браузере озвучка недоступна')
    const utterance = new SpeechSynthesisUtterance(playback.remaining)
    const voice = synth.getVoices().find(voice =>
      voice.voiceURI === playback.provider?.voice || voice.name === playback.provider?.voice)
    utterance.lang = voice?.lang ?? (/[а-яё]/i.test(playback.remaining) ? 'ru-RU' : 'en-US')
    utterance.voice = voice ?? null
    utterance.rate = playback.speed
    playback.utterance = utterance
    playback.boundary = 0
    const active = () => current.current === playback && playback.utterance === utterance
    utterance.onstart = () => { if (active() && playback.status !== 'paused') status(playback, 'playing') }
    utterance.onboundary = event => { if (active()) playback.boundary = event.charIndex }
    utterance.onend = () => { if (active()) void advance(playback) }
    utterance.onerror = event => {
      if (!active()) return
      if (event.error === 'not-allowed') {
        playback.utterance = undefined
        status(playback, 'paused')
      } else finish(playback, new Error('Браузеру не удалось озвучить текст'))
    }
    synth.speak(utterance)
    if (synth.paused) synth.resume()
  }

  async function playAudio(playback: Playback) {
    const { audio } = playback
    if (!audio) return
    try {
      await audio.play()
      if (current.current === playback && playback.audio === audio && !audio.paused) status(playback, 'playing')
    } catch (error) {
      if (current.current !== playback || playback.audio !== audio) return
      if (error instanceof DOMException && error.name === 'NotAllowedError') status(playback, 'paused')
      else finish(playback, error)
    }
  }

  async function advance(playback: Playback) {
    if (current.current !== playback) return
    playback.utterance = undefined
    releaseAudio(playback)
    const text = playback.chunks.shift()
    if (!text) { finish(playback); return }
    status(playback, 'loading')
    try {
      if (playback.provider?.kind === 'browser') {
        playback.remaining = text
        browserSpeech(playback)
        return
      }
      const blob = await api.speak({ text, providerId: playback.provider?.id, speed: 1 }, playback.abort.signal)
      if (current.current !== playback) return
      playback.url = URL.createObjectURL(blob)
      const audio = new Audio(playback.url)
      playback.audio = audio
      audio.playbackRate = playback.speed
      audio.onended = () => { void advance(playback) }
      audio.onerror = () => finish(playback, new Error('Не удалось воспроизвести озвучку'))
      await playAudio(playback)
    } catch (error) { finish(playback, error) }
  }

  function start(reading: Reading) {
    const playback: Playback = { ...reading, abort: new AbortController(), status: 'loading', speed: 1,
      chunks: [], remaining: '', boundary: 0 }
    current.current = playback
    status(playback, 'loading')
    function begin(items: TtsProviderInfo[]) {
      if (current.current !== playback) return
      const provider = selected(items)
      if (!provider) { finish(playback, new Error('Выберите сервис озвучки')); return }
      playback.provider = provider
      playback.speed = prefs.current.speed ?? provider.speed
      const body = prepareTtsText(reading.text)
      const prefix = reading.id === 'tts-test' ? '' : formatSpeechTime(reading.createdAt)
      const spoken = [prefix, body].filter(Boolean).join(' ')
      playback.chunks = splitTtsText(spoken, provider.kind === 'browser' ? 230 : 2500)
      if (playback.chunks.length) void advance(playback)
      else finish(playback, new Error('Нет текста для озвучки'))
    }
    if (catalog.current) begin(catalog.current)
    else void reload().then(begin, error => finish(playback, error))
  }

  function toggle(id: string, text: string, createdAt?: number) {
    if (id === 'tts-test') setTestError('')
    const same = current.current?.id === id
    stop()
    if (!same) start({ id, text, createdAt })
  }

  function readSequence(readings: Reading[], options?: { follow?: boolean }) {
    stop()
    const follow = Boolean(options?.follow)
    if (follow) {
      ensureAudioCtx()
      listeningRef.current = true
      setListening(true)
      playTone(true)
      startWaitTimer()
    }
    const [first, ...rest] = readings
    if (!first) return
    pending.current = rest
    start(first)
  }

  function autoRead(id: string, text: string, createdAt?: number) {
    if ((!prefs.current.autoplay && !listeningRef.current) || current.current?.id === id || pending.current.some(item => item.id === id)) return
    const reading = { id, text, createdAt, automatic: true }
    if (current.current) pending.current.push(reading)
    else start(reading)
  }

  function pauseOrResume() {
    const playback = current.current
    if (!playback || playback.status === 'loading') return
    if (playback.status === 'playing') {
      if (playback.audio) playback.audio.pause()
      else window.speechSynthesis.pause()
      status(playback, 'paused')
    } else if (playback.audio) void playAudio(playback)
    else if (playback.utterance) {
      window.speechSynthesis.resume()
      status(playback, 'playing')
    } else {
      status(playback, 'loading')
      try { browserSpeech(playback) }
      catch (error) { finish(playback, error) }
    }
  }

  function setSpeed(speed: number) {
    save({ speed })
    const playback = current.current
    if (!playback) return
    playback.speed = speed
    if (playback.audio) playback.audio.playbackRate = speed
    if (playback.utterance) {
      playback.utterance = undefined
      playback.remaining = playback.remaining.slice(playback.boundary)
      window.speechSynthesis.cancel()
      if (playback.status !== 'paused') {
        status(playback, 'loading')
        try { browserSpeech(playback) }
        catch (error) { finish(playback, error) }
      }
    }
  }

  useEffect(() => {
    void reload().catch(() => {})
    return stop
  }, [])

  return { providers, reload, active: selected(providers), speed: preferences.speed ?? selected(providers)?.speed ?? 1,
    autoplay: Boolean(preferences.autoplay), player, listening, testError, toggle, readSequence, autoRead, stop, pauseOrResume, setSpeed,
    select: (providerId: string) => save({ providerId }),
    setAutoplay: (autoplay: boolean) => {
      if (!autoplay) pending.current = pending.current.filter(item => !item.automatic)
      save({ autoplay })
    } }
}

type Reader = ReturnType<typeof useTts>

export function TtsPlayer({ tts }: { tts: Reader }) {
  if (!tts.player) return null
  const { status } = tts.player
  return <div class="tts-player" aria-label="Мини-плеер озвучки">
    <span role="status"><span aria-hidden="true">🔊 </span>
      {{ loading: 'Загрузка озвучки…', playing: 'Читает…', paused: 'Пауза' }[status]}</span>
    <div class="tts-player__controls">
      <button class="text-btn" disabled={status === 'loading'} onClick={tts.pauseOrResume}>
        {status === 'paused' ? 'Продолжить' : 'Пауза'}</button>
      <select aria-label="Скорость мини-плеера" value={tts.speed} onChange={event => tts.setSpeed(Number(event.currentTarget.value))}>
        {!([1, 1.25, 1.5].includes(tts.speed)) && <option value={tts.speed}>{speedLabel(tts.speed)}</option>}
        {[1, 1.25, 1.5].map(speed => <option key={speed} value={speed}>{speed}×</option>)}
      </select>
      <button class="icon-btn" aria-label="Остановить озвучку" title="Остановить озвучку" onClick={tts.stop}>■</button>
    </div>
  </div>
}

function ProviderForm({ provider, saved, cancel }: {
  provider?: TtsProviderInfo; saved: () => Promise<unknown>; cancel: () => void
}) {
  const [kind, setKind] = useState<TtsKind>(provider?.kind ?? 'elevenlabs')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <form class="tts-form" onSubmit={async event => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const field = (name: string) => String(fields.get(name) ?? '').trim()
    const apiKey = fields.has('clearKey') ? null : field('apiKey') || undefined
    const input: TtsProviderInput = { name: field('name'), kind, apiKey, baseUrl: field('baseUrl') || null,
      model: field('model') || null, voice: field('voice') || null }
    setBusy(true)
    setError('')
    try {
      if (provider) await api.updateTtsProvider(provider.id, input)
      else await api.addTtsProvider(input)
      await saved()
      cancel()
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    } finally { setBusy(false) }
  }}>
    <label>Тип<select aria-label="Тип" value={kind} onChange={event => setKind(event.currentTarget.value as TtsKind)}>
      <option value="elevenlabs">ElevenLabs</option><option value="openai-compat">OpenAI-совместимый API</option>
      {provider?.kind === 'browser' && <option value="browser">Браузер</option>}
    </select></label>
    <label>Название<input name="name" required defaultValue={provider?.name} /></label>
    {kind !== 'browser' && <label>API-ключ<input name="apiKey" type="password" autoComplete="new-password"
      placeholder={provider?.hasKey ? 'Оставить текущий ключ' : undefined} /></label>}
    {provider?.hasKey && kind !== 'browser' && <label class="tts-check"><input name="clearKey" type="checkbox" /> Удалить текущий ключ</label>}
    {kind === 'openai-compat' && <label>URL API<input name="baseUrl" type="url" required
      placeholder="https://api.openai.com/v1" defaultValue={provider?.baseUrl ?? ''} /></label>}
    {kind !== 'browser' && <label>Модель<input name="model" defaultValue={provider?.model ?? ''}
      placeholder={kind === 'elevenlabs' ? 'eleven_flash_v2_5' : 'tts-1'} /></label>}
    <label>ID или имя голоса<input name="voice" required={kind === 'elevenlabs'} defaultValue={provider?.voice ?? ''}
      placeholder={kind === 'openai-compat' ? 'alloy' : undefined} /></label>
    {error && <span class="tts-error" role="alert">{error}</span>}
    <button class="btn-primary" type="submit" disabled={busy}>Сохранить</button>
  </form>
}

export function TtsSettings({ tts, isAdmin, close }: { tts: Reader; isAdmin: boolean; close: () => void }) {
  const [edit, setEdit] = useState<string>()
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<string>()
  const [error, setError] = useState('')
  function failed(error: unknown) { setError(error instanceof Error ? error.message : String(error)) }
  useEffect(() => { void tts.reload().catch(failed) }, [])

  return <Modal title="Озвучка (TTS)" close={close} className="tts-dialog">
    <div class="tts-settings">
      <fieldset class="tts-providers">
        <legend>Сервисы озвучки</legend>
        {!tts.providers && !error && <span role="status">Загрузка сервисов…</span>}
        {tts.providers?.map(provider => <div key={provider.id} class="tts-provider">
          <div class="tts-provider__row">
            <label>
              <input type="radio" name="tts-provider" checked={tts.active?.id === provider.id}
                onChange={() => { tts.stop(); tts.select(provider.id) }} />
              <span><strong>{provider.name}</strong>
                <small>{[kinds[provider.kind], provider.model, provider.voice, provider.hasKey ? 'Ключ настроен' : 'Без ключа'].filter(Boolean).join(' · ')}</small>
              </span>
            </label>
            {isAdmin && !provider.fromConfig && !provider.builtIn && <div class="tts-provider__actions">
              <button class="text-btn" aria-expanded={edit === provider.id} onClick={() => setEdit(edit === provider.id ? undefined : provider.id)}>Изменить</button>
              <button class="text-btn" disabled={removing === provider.id} onClick={async () => {
                setError('')
                setRemoving(provider.id)
                try {
                  await api.deleteTtsProvider(provider.id)
                  if (tts.active?.id === provider.id) tts.stop()
                  await tts.reload()
                } catch (error) { failed(error) }
                finally { setRemoving(undefined) }
              }}>Удалить</button>
            </div>}
          </div>
          {isAdmin && edit === provider.id && <ProviderForm provider={provider} saved={tts.reload} cancel={() => setEdit(undefined)} />}
        </div>)}
      </fieldset>
      <div class="tts-preferences">
        <label>Скорость <select aria-label="Скорость" value={tts.speed} onChange={event => tts.setSpeed(Number(event.currentTarget.value))}>
          {(!speeds.includes(tts.speed) ? [...speeds, tts.speed] : speeds)
            .map(speed => <option key={speed} value={speed}>{speedLabel(speed)}</option>)}
        </select></label>
        <label class="tts-check"><input type="checkbox" role="switch" checked={tts.autoplay}
          onChange={event => tts.setAutoplay(event.currentTarget.checked)} /> Автоозвучка новых ответов агента</label>
        {tts.player?.id === 'tts-test' ? <TtsPlayer tts={tts} /> :
          <button class="text-btn" onClick={() => tts.toggle('tts-test', testText)}>Проверить голос</button>}
        {tts.testError && <span class="tts-error" role="alert">{tts.testError}</span>}
      </div>
      {error && <span class="tts-error" role="alert">{error}</span>}
      {isAdmin && <details open={adding} onToggle={event => setAdding(event.currentTarget.open)}>
        <summary>Добавить сервис озвучки</summary>
        {adding && <ProviderForm saved={tts.reload} cancel={() => setAdding(false)} />}
      </details>}
    </div>
  </Modal>
}

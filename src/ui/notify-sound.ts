export type NotifySoundKind = 'question' | 'message'

export type NotifyChatLike = {
  id: string
  unread_count: number
  question_count: number
}

const DEBOUNCE_MS = 1500

let sharedContext: AudioContext | null = null
let lastPlayedAt = 0

export function detectNotificationSound(
  prevChats: readonly NotifyChatLike[],
  nextChats: readonly NotifyChatLike[],
  activeChatId: string | null | undefined,
  tabVisible: boolean
): NotifySoundKind | null {
  if (prevChats.length === 0) return null

  const prevById = new Map<string, NotifyChatLike>()
  for (const chat of prevChats) prevById.set(chat.id, chat)

  let hasMessage = false
  for (const next of nextChats) {
    if (next.id === activeChatId && tabVisible) continue
    const prev = prevById.get(next.id)
    const prevQuestions = prev?.question_count ?? 0
    const prevUnread = prev?.unread_count ?? 0

    if (next.question_count > prevQuestions) return 'question'
    if (next.unread_count > prevUnread) hasMessage = true
  }

  return hasMessage ? 'message' : null
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  if (sharedContext) return sharedContext
  try {
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return null
    sharedContext = new AudioCtx()
    return sharedContext
  } catch {
    return null
  }
}

export function unlockNotificationSound(): void {
  try {
    const ctx = getAudioContext()
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
    }
  } catch {
    // Ignore autoplay / environment errors
  }
}

function scheduleTone(
  ctx: AudioContext,
  type: OscillatorType,
  frequency: number,
  startAt: number,
  durationSec: number,
  peakGain: number
) {
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  osc.type = type
  osc.frequency.setValueAtTime(frequency, startAt)

  const attack = Math.min(0.012, durationSec * 0.25)
  gain.gain.setValueAtTime(0.0001, startAt)
  gain.gain.linearRampToValueAtTime(peakGain, startAt + attack)
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + durationSec)

  osc.connect(gain)
  gain.connect(ctx.destination)

  osc.start(startAt)
  osc.stop(startAt + durationSec + 0.01)
}

function renderSound(ctx: AudioContext, kind: NotifySoundKind) {
  const now = ctx.currentTime + 0.005
  if (kind === 'question') {
    // Expressive ascending 3-note chime (C5 -> E5 -> C6)
    const notes = [523.25, 659.25, 1046.5]
    const noteDur = 0.11
    const step = 0.135
    notes.forEach((freq, idx) => {
      scheduleTone(ctx, 'triangle', freq, now + idx * step, noteDur, 0.09)
    })
  } else {
    // Soft pleasant 2-note chime (D5 -> A5)
    const notes = [587.33, 880]
    const noteDur = 0.09
    const step = 0.1
    notes.forEach((freq, idx) => {
      scheduleTone(ctx, 'sine', freq, now + idx * step, noteDur, 0.07)
    })
  }
}

export function playNotificationSound(kind: NotifySoundKind, options?: { force?: boolean }): void {
  const now = Date.now()
  if (!options?.force && now - lastPlayedAt < DEBOUNCE_MS) return

  try {
    const ctx = getAudioContext()
    if (!ctx) return
    const play = () => {
      try {
        lastPlayedAt = Date.now()
        renderSound(ctx, kind)
      } catch {
        // Ignore playback errors
      }
    }
    if (ctx.state === 'suspended') {
      void ctx.resume().then(() => {
        if (ctx.state === 'running') play()
      }).catch(() => {})
      return
    }
    play()
  } catch {
    // Ignore Web Audio errors when user gesture is missing or API unavailable
  }
}

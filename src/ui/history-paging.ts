import type { HistoryMessage, HistoryPage } from '../shared/protocol.js'

export type OlderScrollAnchor = {
  id?: string
  top: number
  beforeHeight: number
  beforeTop: number
}

export type AutoLoadOlderState = {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  cursor: string | null
  opening: boolean
  loadingOlder: boolean
  landingPending: boolean
  threshold?: number
}

export function mergeHistoryMessages(first: HistoryMessage[], second: HistoryMessage[]) {
  return [...new Map([...first, ...second].map(message => [message.id, message])).values()]
    .sort((left, right) => left.createdAt - right.createdAt || left.seq - right.seq)
}

export function applyOlderPage(current: HistoryPage, older: HistoryPage): HistoryPage {
  const messages = mergeHistoryMessages(older.messages, current.messages)
  const progressed = messages.length > current.messages.length || older.cursor !== current.cursor
  return {
    ...current,
    messages,
    cursor: progressed ? older.cursor : null,
    total: older.total
  }
}

export function shouldAutoLoadOlder(state: AutoLoadOlderState) {
  const threshold = state.threshold ?? 80
  return Boolean(
    state.cursor &&
    !state.opening &&
    !state.loadingOlder &&
    !state.landingPending &&
    state.scrollHeight > state.clientHeight &&
    state.scrollTop <= threshold
  )
}

export function computeOlderScrollTop(
  saved: OlderScrollAnchor,
  current: { scrollTop: number; scrollHeight: number; anchorTop?: number }
): number | null {
  if (current.anchorTop !== undefined) {
    const delta = current.anchorTop - saved.top
    return Math.abs(delta) > 0.5 ? Math.max(0, current.scrollTop + delta) : null
  }
  const delta = current.scrollHeight - saved.beforeHeight
  return delta > 0 ? Math.max(0, saved.beforeTop + delta) : null
}

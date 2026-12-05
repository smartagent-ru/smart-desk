export function autoSeen(
  tab: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>,
  atLatest: () => boolean,
  mark: () => void
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const ready = () => tab.visibilityState === 'visible' && atLatest()
  const schedule = () => {
    clearTimeout(timer)
    if (ready()) timer = setTimeout(() => { if (ready()) mark() }, 300)
  }
  schedule()
  tab.addEventListener('visibilitychange', schedule)
  return () => {
    clearTimeout(timer)
    tab.removeEventListener('visibilitychange', schedule)
  }
}

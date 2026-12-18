export interface TouchPoint {
  x: number
  y: number
}

export const DRAWER_SWIPE_CLOSE_DX = -48
export const DRAWER_SWIPE_HORIZONTAL_RATIO = 1.3
export const MOBILE_DRAWER_BREAKPOINT = 720

export function shouldCloseDrawerOnSwipe(
  start: TouchPoint | null | undefined,
  end: TouchPoint | null | undefined,
  viewportWidth: number,
  drawerOpen: boolean,
): boolean {
  if (!drawerOpen || viewportWidth >= MOBILE_DRAWER_BREAKPOINT || !start || !end) return false
  const dx = end.x - start.x
  const dy = end.y - start.y
  return dx <= DRAWER_SWIPE_CLOSE_DX && Math.abs(dx) > Math.abs(dy) * DRAWER_SWIPE_HORIZONTAL_RATIO
}

export interface DrawerHistoryLike {
  readonly state: unknown
  pushState(data: unknown, unused: string, url?: string | URL | null): void
  replaceState(data: unknown, unused: string, url?: string | URL | null): void
  back(): void
}

export interface DrawerHistoryController {
  onDrawerOpen(viewportWidth: number): void
  onDrawerClose(): void
  onPopState(drawerOpen: boolean, closeDrawerFromBack: () => void): void
  replaceUrl(url: string): void
}

export function isDrawerHistoryState(state: unknown): boolean {
  return Boolean(state && typeof state === 'object' && (state as Record<string, unknown>).cockpitDrawer === true)
}

function cloneStateObject(state: unknown): Record<string, unknown> {
  return state && typeof state === 'object' ? { ...(state as Record<string, unknown>) } : {}
}

export function createDrawerHistoryController(
  historyObj: DrawerHistoryLike,
  getHref: () => string,
): DrawerHistoryController {
  let ignoringPopstate = false
  let closedByPopstate = false
  let pendingUrl: string | null = null

  return {
    onDrawerOpen(viewportWidth: number) {
      if (viewportWidth >= MOBILE_DRAWER_BREAKPOINT) return
      closedByPopstate = false
      if (isDrawerHistoryState(historyObj.state)) return
      historyObj.pushState({ ...cloneStateObject(historyObj.state), cockpitDrawer: true }, '')
    },

    replaceUrl(url: string) {
      if (isDrawerHistoryState(historyObj.state)) {
        pendingUrl = url
        historyObj.replaceState({ ...cloneStateObject(historyObj.state), cockpitDrawer: true }, '', url)
        return
      }
      if (ignoringPopstate) {
        pendingUrl = url
      }
      historyObj.replaceState(historyObj.state, '', url)
    },

    onDrawerClose() {
      if (closedByPopstate) {
        closedByPopstate = false
        return
      }
      if (isDrawerHistoryState(historyObj.state)) {
        ignoringPopstate = true
        historyObj.back()
      }
    },

    onPopState(drawerOpen: boolean, closeDrawerFromBack: () => void) {
      if (ignoringPopstate) {
        ignoringPopstate = false
        if (pendingUrl !== null) {
          const target = pendingUrl
          pendingUrl = null
          if (target !== getHref()) {
            historyObj.replaceState(historyObj.state, '', target)
          }
        }
        return
      }
      if (drawerOpen) {
        closedByPopstate = true
        pendingUrl = null
        closeDrawerFromBack()
      }
    },
  }
}

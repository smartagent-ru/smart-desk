import type { DrawerHistoryLike } from './mobile-drawer'

export interface LightboxImage {
  src: string
  alt: string
  downloadUrl?: string
}

export interface LightboxHistoryController {
  onOpen(): void
  onClose(): void
  onPopState(lightboxOpen: boolean, closeLightboxFromBack: () => void): boolean
}

export function isLightboxHistoryState(state: unknown): boolean {
  return Boolean(state && typeof state === 'object' && (state as Record<string, unknown>).cockpitLightbox === true)
}

function cloneStateObject(state: unknown): Record<string, unknown> {
  return state && typeof state === 'object' ? { ...(state as Record<string, unknown>) } : {}
}

export function createLightboxHistoryController(
  historyObj: Pick<DrawerHistoryLike, 'state' | 'pushState' | 'back'>,
): LightboxHistoryController {
  let ignoringPopstate = false
  let closedByPopstate = false

  return {
    onOpen() {
      closedByPopstate = false
      if (isLightboxHistoryState(historyObj.state)) return
      const base = cloneStateObject(historyObj.state)
      delete base.cockpitDrawer
      historyObj.pushState({ ...base, cockpitLightbox: true }, '')
    },

    onClose() {
      if (closedByPopstate) {
        closedByPopstate = false
        return
      }
      if (isLightboxHistoryState(historyObj.state)) {
        ignoringPopstate = true
        historyObj.back()
      }
    },

    onPopState(lightboxOpen: boolean, closeLightboxFromBack: () => void): boolean {
      if (ignoringPopstate) {
        ignoringPopstate = false
        return true
      }
      if (lightboxOpen) {
        closedByPopstate = true
        closeLightboxFromBack()
        return true
      }
      return false
    },
  }
}

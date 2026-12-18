import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createDrawerHistoryController,
  getFeedSwipeOpenAction,
  isDrawerHistoryState,
  isInsideHorizontalScrollable,
  shouldCloseDrawerOnSwipe,
  shouldCollapseSidebarOnSwipe,
  type DrawerHistoryLike,
} from '../src/ui/mobile-drawer.js'

interface HistoryEntry {
  state: unknown
  url: string
}

function createFakeHistory(initialUrl: string, initialState: unknown = null) {
  const entries: HistoryEntry[] = [{ state: initialState, url: initialUrl }]
  let index = 0
  let backCalls = 0
  const pendingBackTasks: Array<() => void> = []

  const history: DrawerHistoryLike = {
    get state() {
      return entries[index]?.state ?? null
    },
    pushState(data: unknown, _unused: string, url?: string | URL | null) {
      entries.splice(index + 1)
      const nextUrl = url ? String(url) : entries[index].url
      entries.push({ state: data, url: nextUrl })
      index = entries.length - 1
    },
    replaceState(data: unknown, _unused: string, url?: string | URL | null) {
      const nextUrl = url ? String(url) : entries[index].url
      entries[index] = { state: data, url: nextUrl }
    },
    back() {
      backCalls++
      pendingBackTasks.push(() => {
        if (index > 0) index--
      })
    },
  }

  return {
    history,
    getHref: () => entries[index].url,
    getLength: () => entries.length,
    getIndex: () => index,
    getBackCalls: () => backCalls,
    // Simulates browser completing queued history.back() and firing popstate
    flushBack(onPop: () => void) {
      const task = pendingBackTasks.shift()
      assert.ok(task, 'expected a queued history.back()')
      task()
      onPop()
    },
    // Simulates user pressing Android Back / browser Back
    simulateUserBack(onPop: () => void) {
      assert.ok(index > 0, 'cannot go back past initial entry')
      index--
      onPop()
    },
  }
}

test('shouldCloseDrawerOnSwipe closes on horizontal right-to-left swipe on narrow screen', () => {
  assert.equal(shouldCloseDrawerOnSwipe({ x: 240, y: 300 }, { x: 180, y: 310 }, 390, true), true)
  assert.equal(shouldCloseDrawerOnSwipe({ x: 100, y: 200 }, { x: 52, y: 200 }, 390, true), true)
})

test('shouldCloseDrawerOnSwipe ignores vertical scroll, short swipe, opposite swipe, wide screen, and closed drawer', () => {
  // Vertical scroll inside chat list
  assert.equal(shouldCloseDrawerOnSwipe({ x: 180, y: 400 }, { x: 165, y: 200 }, 390, true), false)
  // Diagonal that is too vertical (|dx| = 52 <= |dy| * 1.3 = 52)
  assert.equal(shouldCloseDrawerOnSwipe({ x: 180, y: 200 }, { x: 128, y: 240 }, 390, true), false)
  // Just past horizontal ratio threshold (|dx| = 53 > 40 * 1.3 = 52)
  assert.equal(shouldCloseDrawerOnSwipe({ x: 180, y: 200 }, { x: 127, y: 240 }, 390, true), true)
  // Short swipe (dx = -47 > -48)
  assert.equal(shouldCloseDrawerOnSwipe({ x: 180, y: 200 }, { x: 133, y: 200 }, 390, true), false)
  // Left-to-right swipe
  assert.equal(shouldCloseDrawerOnSwipe({ x: 100, y: 200 }, { x: 200, y: 200 }, 390, true), false)
  // Wide viewport (>= 720px)
  assert.equal(shouldCloseDrawerOnSwipe({ x: 240, y: 300 }, { x: 140, y: 300 }, 720, true), false)
  assert.equal(shouldCloseDrawerOnSwipe({ x: 240, y: 300 }, { x: 140, y: 300 }, 800, true), false)
  // Drawer already closed
  assert.equal(shouldCloseDrawerOnSwipe({ x: 240, y: 300 }, { x: 140, y: 300 }, 390, false), false)
})

test('getFeedSwipeOpenAction opens drawer on narrow screen from anywhere in feed', () => {
  // Middle-of-screen right-hand thumb swipe
  assert.equal(getFeedSwipeOpenAction({ x: 190, y: 400 }, { x: 250, y: 408 }, 390, false, false), 'open-drawer')
  // Exact dx = 48 threshold
  assert.equal(getFeedSwipeOpenAction({ x: 120, y: 300 }, { x: 168, y: 300 }, 390, false, false), 'open-drawer')
  // Too short (dx = 47)
  assert.equal(getFeedSwipeOpenAction({ x: 120, y: 300 }, { x: 167, y: 300 }, 390, false, false), null)
  // Diagonal too vertical (54 <= 40 * 1.35 = 54)
  assert.equal(getFeedSwipeOpenAction({ x: 120, y: 300 }, { x: 174, y: 340 }, 390, false, false), null)
  // Just past horizontal ratio (55 > 40 * 1.35 = 54)
  assert.equal(getFeedSwipeOpenAction({ x: 120, y: 300 }, { x: 175, y: 340 }, 390, false, false), 'open-drawer')
  // Vertical scroll
  assert.equal(getFeedSwipeOpenAction({ x: 180, y: 500 }, { x: 210, y: 250 }, 390, false, false), null)
  // Right-to-left swipe
  assert.equal(getFeedSwipeOpenAction({ x: 240, y: 300 }, { x: 140, y: 300 }, 390, false, false), null)
  // Drawer already open
  assert.equal(getFeedSwipeOpenAction({ x: 120, y: 300 }, { x: 220, y: 300 }, 390, true, false), null)
  // Started inside horizontally scrollable pre/code/table
  assert.equal(getFeedSwipeOpenAction({ x: 120, y: 300 }, { x: 220, y: 300 }, 390, false, false, true), null)
})

test('getFeedSwipeOpenAction expands collapsed sidebar on wide screen and ignores expanded sidebar', () => {
  assert.equal(getFeedSwipeOpenAction({ x: 260, y: 400 }, { x: 330, y: 405 }, 800, false, true), 'expand-sidebar')
  assert.equal(getFeedSwipeOpenAction({ x: 300, y: 400 }, { x: 380, y: 400 }, 1440, false, true), 'expand-sidebar')
  // Sidebar already visible on wide screen
  assert.equal(getFeedSwipeOpenAction({ x: 260, y: 400 }, { x: 330, y: 405 }, 800, false, false), null)
  assert.equal(getFeedSwipeOpenAction({ x: 300, y: 400 }, { x: 380, y: 400 }, 1440, false, false), null)
  // Started inside horizontal scroll
  assert.equal(getFeedSwipeOpenAction({ x: 260, y: 400 }, { x: 330, y: 405 }, 800, false, true, true), null)
  // Vertical scroll on wide screen with collapsed sidebar
  assert.equal(getFeedSwipeOpenAction({ x: 260, y: 500 }, { x: 320, y: 300 }, 800, false, true), null)
})

test('shouldCollapseSidebarOnSwipe collapses expanded sidebar on wide screen right-to-left swipe', () => {
  assert.equal(shouldCollapseSidebarOnSwipe({ x: 220, y: 300 }, { x: 160, y: 305 }, 800, false), true)
  assert.equal(shouldCollapseSidebarOnSwipe({ x: 220, y: 300 }, { x: 172, y: 300 }, 720, false), true)
  assert.equal(shouldCollapseSidebarOnSwipe({ x: 220, y: 300 }, { x: 140, y: 300 }, 1440, false), true)
  // Already collapsed
  assert.equal(shouldCollapseSidebarOnSwipe({ x: 220, y: 300 }, { x: 140, y: 300 }, 800, true), false)
  // Narrow screen (handled by shouldCloseDrawerOnSwipe)
  assert.equal(shouldCollapseSidebarOnSwipe({ x: 220, y: 300 }, { x: 140, y: 300 }, 390, false), false)
  // Vertical scroll inside sidebar
  assert.equal(shouldCollapseSidebarOnSwipe({ x: 180, y: 400 }, { x: 160, y: 200 }, 800, false), false)
  // Short swipe / opposite swipe
  assert.equal(shouldCollapseSidebarOnSwipe({ x: 220, y: 300 }, { x: 173, y: 300 }, 800, false), false)
  assert.equal(shouldCollapseSidebarOnSwipe({ x: 120, y: 300 }, { x: 220, y: 300 }, 800, false), false)
})

test('isInsideHorizontalScrollable detects scrollable pre/code/table ancestors only', () => {
  const scrollablePre = { tagName: 'PRE', scrollWidth: 640, clientWidth: 320, parentElement: null }
  const innerCode = { tagName: 'CODE', scrollWidth: 320, clientWidth: 320, parentElement: scrollablePre }
  const innerSpan = { tagName: 'SPAN', scrollWidth: 100, clientWidth: 100, parentElement: innerCode }
  assert.equal(isInsideHorizontalScrollable(innerSpan), true)
  assert.equal(isInsideHorizontalScrollable(scrollablePre), true)

  const scrollableTable = { tagName: 'TABLE', scrollWidth: 500, clientWidth: 300, parentElement: null }
  const cell = { tagName: 'TD', scrollWidth: 100, clientWidth: 100, parentElement: scrollableTable }
  assert.equal(isInsideHorizontalScrollable(cell), true)

  const fittingPre = { tagName: 'PRE', scrollWidth: 300, clientWidth: 300, parentElement: null }
  const fittingCode = { tagName: 'CODE', scrollWidth: 280, clientWidth: 280, parentElement: fittingPre }
  assert.equal(isInsideHorizontalScrollable(fittingCode), false)

  const paragraph = { tagName: 'P', scrollWidth: 360, clientWidth: 360, parentElement: null }
  assert.equal(isInsideHorizontalScrollable(paragraph), false)
  assert.equal(isInsideHorizontalScrollable(null), false)
})

test('drawer history pushes state on narrow open and closes drawer on Android Back popstate without extra back()', () => {
  const fake = createFakeHistory('https://desk.local/?chat=alpha#msg-42', { custom: 1 })
  const ctrl = createDrawerHistoryController(fake.history, fake.getHref)

  let drawerOpen = false
  const open = () => {
    drawerOpen = true
    ctrl.onDrawerOpen(390)
  }
  const closeFromBack = () => {
    drawerOpen = false
    ctrl.onDrawerClose()
  }

  open()
  assert.equal(fake.getLength(), 2)
  assert.equal(fake.getIndex(), 1)
  assert.equal(fake.getHref(), 'https://desk.local/?chat=alpha#msg-42')
  assert.equal(isDrawerHistoryState(fake.history.state), true)
  assert.equal((fake.history.state as Record<string, unknown>).custom, 1)

  // User triggers Android Back gesture
  fake.simulateUserBack(() => ctrl.onPopState(drawerOpen, closeFromBack))

  assert.equal(drawerOpen, false)
  assert.equal(fake.getIndex(), 0)
  assert.equal(fake.getBackCalls(), 0)
  assert.equal(fake.getHref(), 'https://desk.local/?chat=alpha#msg-42')
  assert.equal(isDrawerHistoryState(fake.history.state), false)
})

test('closing drawer normally pops history entry and ignores self-triggered popstate', () => {
  const fake = createFakeHistory('https://desk.local/?chat=alpha#msg-7')
  const ctrl = createDrawerHistoryController(fake.history, fake.getHref)

  let popCallbacks = 0
  ctrl.onDrawerOpen(390)
  assert.equal(fake.getIndex(), 1)

  ctrl.onDrawerClose()
  assert.equal(fake.getBackCalls(), 1)

  fake.flushBack(() => ctrl.onPopState(false, () => { popCallbacks++ }))
  assert.equal(popCallbacks, 0)
  assert.equal(fake.getIndex(), 0)
  assert.equal(fake.getHref(), 'https://desk.local/?chat=alpha#msg-7')
  assert.equal(isDrawerHistoryState(fake.history.state), false)
})

test('selecting another chat from open drawer keeps new ?chat=... URL after history.back()', () => {
  const fake = createFakeHistory('https://desk.local/?chat=alpha#msg-9')
  const ctrl = createDrawerHistoryController(fake.history, fake.getHref)

  ctrl.onDrawerOpen(390)
  assert.equal(fake.getIndex(), 1)
  assert.equal(isDrawerHistoryState(fake.history.state), true)

  // User taps chat "beta" inside drawer -> select() updates URL, then closes drawer
  ctrl.replaceUrl('https://desk.local/?chat=beta')
  assert.equal(fake.getHref(), 'https://desk.local/?chat=beta')
  assert.equal(isDrawerHistoryState(fake.history.state), true)

  ctrl.onDrawerClose()
  assert.equal(fake.getBackCalls(), 1)

  // Browser asynchronously finishes history.back() and fires popstate on entry #0
  let closedFromPop = 0
  fake.flushBack(() => ctrl.onPopState(false, () => { closedFromPop++ }))

  assert.equal(closedFromPop, 0)
  assert.equal(fake.getIndex(), 0)
  assert.equal(fake.getHref(), 'https://desk.local/?chat=beta')
  assert.equal(isDrawerHistoryState(fake.history.state), false)
})

test('wide viewport open does not push history state and desktop select replaces URL directly', () => {
  const fake = createFakeHistory('https://desk.local/?chat=alpha')
  const ctrl = createDrawerHistoryController(fake.history, fake.getHref)

  ctrl.onDrawerOpen(800)
  assert.equal(fake.getLength(), 1)
  assert.equal(isDrawerHistoryState(fake.history.state), false)

  ctrl.replaceUrl('https://desk.local/?chat=gamma')
  assert.equal(fake.getHref(), 'https://desk.local/?chat=gamma')
  ctrl.onDrawerClose()
  assert.equal(fake.getBackCalls(), 0)
})

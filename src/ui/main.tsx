import { Fragment, render, type JSX } from 'preact'
import { createPortal } from 'preact/compat'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Approval, AttachmentInfo, ChatSummary, DelegateRun, Draft, Folder, Goal, HistoryMessage, HistoryPage, JumpMode, LiveEvent, ProcessProbe, ProcessState, Progress, QueueView, QuotaWindow, Receipt, ScheduledMessage, Usage, UserProfile } from '../shared/protocol'
import { api, ApiError, imageUrl, type Profile } from './api'
import { chatTime, date, DelegateGear, duration, fileLabel, fileUrl, Icon, isImageAttachment, isImageId, Message, MiniProgress, ProgressBar, time } from './components'
import { Drafts, emptyDraft } from './drafts'
import { AccountQuotas, AnchoredPopover, BulkModels, ChatControls, FolderControls, Modal, ScheduleControls, WaitingQueue } from './wave-controls'
import { Login, roleLabels, UserManager } from './accounts'
import { autoSeen } from './seen'
import { applyOlderPage, computeOlderScrollTop, mergeHistoryMessages, shouldAutoLoadOlder, type OlderScrollAnchor } from './history-paging'
import { TtsPlayer, TtsSettings, useTts } from './tts'
import { detectNotificationSound, playNotificationSound, unlockNotificationSound } from './notify-sound'
import { applyIncomingMessageToChats, isNeedReplyChat, matchesRunningFilter, needReplyCountMap, selectLiveSectionChats, shouldAutoExpandLiveSection } from './live-section'
import { selectSmartSortChats } from './smart-sort'
import { loadModelMenuPrefs, modelSortOptions, prepareModelMenuProfiles, saveModelMenuPrefs, type ModelMenuPrefs } from './model-menu'
import { clearOfflineCache, loadChatList, loadChatPage, resolveFeedState, saveChatList, saveChatPage } from './offline-cache'
import {
  createDrawerHistoryController,
  getFeedSwipeOpenAction,
  isInsideHorizontalScrollable,
  shouldCloseDrawerOnSwipe,
  shouldCollapseSidebarOnSwipe,
  type DrawerHistoryController,
  type TouchPoint,
} from './mobile-drawer'
import { createLightboxHistoryController, type LightboxHistoryController, type LightboxImage } from './lightbox'
import './styles.css'

type Theme = 'auto' | 'light' | 'dark'
type Tab = 'delegates' | 'goal' | 'session'
type Filter = 'all' | 'running' | 'unread' | 'asleep'
type ListMode = 'folders' | 'smart'
type DropTarget = { folder: string | null; row?: string; after?: boolean }
const sidebarCollapsedKey = 'cockpit.sidebarCollapsed'
const filterBarHiddenKey = 'cockpit.filterBarHidden'
const clampWidth = (width: number) => Math.round(Math.max(136, Math.min(480, width)))
const linkedChat = () => new URL(location.href).searchParams.get('chat')
const emptyPage: HistoryPage = { messages: [], cursor: null, nextCursor: null, total: 0, afterCount: 0 }
const themes: [Theme, string][] = [['auto', 'Авто'], ['light', 'Светлая'], ['dark', 'Тёмная']]
const tabs: [Tab, string][] = [['delegates', 'Делегаты'], ['goal', 'Цель'], ['session', 'Сеанс']]
const filters: [Filter, string][] = [['all', 'Все'], ['running', 'В работе'], ['unread', 'Новые'], ['asleep', 'Спят']]
const drivers: Record<string, string> = { agy: 'Antigravity', codex: 'Codex', claude: 'Claude', 'openai-compat': 'API' }
const goalStatuses: Record<Goal['status'], string> = { active: 'Активна', paused: 'На паузе', completed: 'Завершена',
  blocked: 'Заблокирована', usageLimited: 'Достигнут лимит использования', budgetLimited: 'Исчерпан бюджет' }
const processLabels: Partial<Record<ProcessState, string>> = { asleep: '☾ Спит · 0 МБ RAM',
  closing: '◷ Уходит в сон…', starting: '◷ Восстанавливаем чат…' }
function statusLabel(chat: ChatSummary) {
  return processLabels[chat.processState] ?? (chat.approvals.length ? '⚠ Ожидает разрешения' : chat.progress
    ? `▶ Работает${chat.progress.stepCount ? ` · ${chat.progress.stepCount}` : ''}` : '✓ Готов')
}
const isRunning = (chat: ChatSummary) => Boolean(chat.progress) || chat.liveStatus?.state === 'running'
const liveAction = (chat: ChatSummary) => chat.progress?.action || chat.liveStatus?.action || 'Думает…'
const STALLED_TURN_MS = 10 * 60_000
function stalledMinutes(chat: ChatSummary, now: number): number | null {
  if (!isRunning(chat)) return null
  const startedAt = chat.progress?.startedAt ?? chat.liveStatus?.startedAt
  if (!startedAt) return null
  const lastActivity = Math.max(startedAt, chat.usage?.updatedAt ?? 0)
  const quiet = now - lastActivity
  return quiet >= STALLED_TURN_MS ? Math.floor(quiet / 60_000) : null
}

function shortModelLabel(model?: string | null): string | null {
  const name = model?.trim().replace(/^[^:]+:\s*/, '').replace(/^(deepinfra-|claude-)/, '')
  return name?.replace(/^gemini-4-neon-medium$/, 'gemini-4-neon · med') || null
}

function quotaRemaining(quota: QuotaWindow[], minutes: number, label: RegExp, family?: RegExp) {
  const windows = quota.filter(window => window.windowMinutes === minutes || label.test(window.label ?? ''))
  const window = family
    ? windows.find(window => family.test(window.label ?? '')) ??
      windows.find(window => !/^(Gemini|Claude\/3P)\b/i.test(window.label ?? ''))
    : windows[0]
  if (!window) return
  const remaining = window.remainingPercent ?? 100 - window.usedPercent
  return Number.isFinite(remaining) ? Math.min(100, Math.max(0, remaining)) : undefined
}

function DelegateBadge({ count }: { count: number }) {
  if (!count) return null
  return <span class="delegate-badge" title={delegateLabel(count)}><DelegateGear spinning /><span>{count}</span></span>
}
const delegateLabel = (count: number) => count ? `В работе делегатов/скриптов: ${count}` : 'Делегаты и цель'

function DelegateCard({ run, driver, now, jump }: {
  run: DelegateRun; driver: string; now: number; jump: (messageId: string) => void
}) {
  const running = run.status === 'running'
  const failed = run.status === 'failed'
  const status = running ? 'В работе' : failed ? 'Ошибка' : 'Завершён'
  const engine = run.engine ?? ('detail' in run ? driver : undefined)
  const kind = run.kind === 'script' ? 'Скрипт' : run.kind ?? 'Делегат'
  const type = engine ? drivers[engine] ?? (engine === 'deepinfra' ? 'DeepInfra' : engine) : kind
  const description = run.summary?.replace(/\s+/g, ' ').trim() || run.title
  const log = run.logPath && fileUrl(run.logPath)
  const messageId = run.messageId
  return <article class="detail-card delegate-card">
    <div class="delegate-card__heading">
      {running ? <span class="pulse-dot" role="img" aria-label={status} title={status} />
        : <span class={failed ? 'delegate-card__failed' : 'delegate-card__done'} role="img" aria-label={status} title={status}>{failed ? '⚠' : '✓'}</span>}
      <strong>{run.title}</strong>
      <span class="delegate-badge">{type}</span>
    </div>
    <p class="delegate-card__summary">{description}</p>
    <div class="delegate-card__meta">
      {run.startedAt !== undefined && <>
        <span>Запущен в {time(run.startedAt)}</span>
        {(running || run.finishedAt != null) && <span class="delegate-card__timer" aria-label="Длительность работы">
          {duration((run.finishedAt ?? now) - run.startedAt)}</span>}
      </>}
      {log && <>
        <a href={log} target="_blank" rel="noopener noreferrer">Лог</a>
        <a href={log + '&download=1'} download aria-label="Скачать лог" title="Скачать лог">⬇</a>
      </>}
    </div>
    {run.detail && run.detail.replace(/\s+/g, ' ').trim() !== description &&
      <details class="delegate-card__result"><summary>Результат</summary>{run.detail}</details>}
    {messageId && <button class="text-btn" onClick={() => jump(messageId)}>Открыть ход</button>}
  </article>
}

const merge = mergeHistoryMessages

function Workspace({ account, signOut, refreshAccount }: {
  account: UserProfile; signOut: () => Promise<void>; refreshAccount: () => Promise<void>
}) {
  const { id: user, canWrite } = account
  const chatStorageKey = `cockpit.chat:${user}`
  const collapsedGroupsKey = `cockpit.collapsedChatGroups:${user}`
  const reorderChatsKey = `cockpit.reorderChats:${user}`
  const listModeKey = `cockpit.chatListMode:${user}`
  const notifySoundKey = `cockpit.notifySound:${user}`
  const [userManager, setUserManager] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const mounted = useRef(true)
  const [chats, setChats] = useState<ChatSummary[]>([])
  const prevChatsRef = useRef<ChatSummary[]>([])
  const [profiles, setProfiles] = useState<Profile[]>([])
  const initialChat = useRef(linkedChat() ?? sessionStorage.getItem(chatStorageKey))
  const [id, setId] = useState('')
  const selected = useRef(id)
  const [page, setPage] = useState<HistoryPage>(emptyPage)
  const [sessionDivider, setSessionDivider] = useState<{ chatId: string; afterSeq: number; count: number }>()
  const unreadLanding = useRef<{ scrollTop?: number }>()
  const [holdingUnread, setHoldingUnread] = useState(false)
  const [heldManualUnread, setHeldManualUnread] = useState<string | null>(null)
  const heldManualUnreadRef = useRef<string | null>(null)
  function setHeldManual(chatId: string | null) {
    heldManualUnreadRef.current = chatId
    setHeldManualUnread(chatId)
  }
  const [chatContextMenu, setChatContextMenu] = useState<{ chatId: string; x: number; y: number } | null>(null)
  const [contextMenuPos, setContextMenuPos] = useState<{ left: number; top: number } | null>(null)
  const chatContextMenuRef = useRef<HTMLDivElement>(null)
  const longPress = useRef<{ timer: number; chatId: string; pointerId: number; x: number; y: number } | null>(null)
  const suppressClickRef = useRef<{ chatId: string; until: number } | null>(null)
  function clearLongPress() {
    if (longPress.current) {
      window.clearTimeout(longPress.current.timer)
      longPress.current = null
    }
  }
  const openingHistory = useRef(false)
  const openedForTts = useRef(false)
  const historyCache = useRef(new Map<string, HistoryPage>())
  const pageRef = useRef(page)
  const pagedCountsRequest = useRef(0)
  const [paging, setPaging] = useState<'older' | 'newer' | null>(null)
  const pagingRef = useRef<'older' | 'newer' | null>(null)
  const olderScrollAnchor = useRef<OlderScrollAnchor & { chatId: string }>()
  const [loading, setLoading] = useState(true)
  const [offline, setOffline] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const historyErrorRef = useRef<string | null>(null)
  function updateHistoryError(next: string | null) {
    historyErrorRef.current = next
    setHistoryError(next)
  }
  const [historyFromCache, setHistoryFromCache] = useState(false)
  const historyFromCacheRef = useRef(false)
  function updateHistoryFromCache(next: boolean) {
    historyFromCacheRef.current = next
    setHistoryFromCache(next)
  }
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [folders, setFolders] = useState<Folder[]>([])
  const foldersRef = useRef<Folder[]>([])
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(collapsedGroupsKey) ?? '{}') ?? {} }
    catch { return {} }
  })
  const seenWsMessages = useRef(new Set<string>())
  const prevNeedReplyCounts = useRef<Map<string, number>>(new Map())
  const draggedChat = useRef<string>()
  const [dropTarget, setDropTarget] = useState<DropTarget>()
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem(sidebarCollapsedKey) === 'true')
  const [filterBarHidden, setFilterBarHidden] = useState(() => localStorage.getItem(filterBarHiddenKey) === 'true')
  const [reorderMode, setReorderMode] = useState(() => localStorage.getItem(reorderChatsKey) === 'true')
  const [listMode, setListMode] = useState<ListMode>(() => localStorage.getItem(listModeKey) === 'smart' ? 'smart' : 'folders')
  function updateListMode(next: ListMode) {
    setListMode(next)
    localStorage.setItem(listModeKey, next)
  }
  const [expandedMessages, setExpandedMessages] = useState(() => new Set<string>())
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number(localStorage.getItem('cockpit.sidebarWidth'))
    return saved ? clampWidth(saved) : null
  })
  const drag = useRef<{ x: number; width: number }>()
  const [waveDialog, setWaveDialog] = useState<'bulk' | 'folders' | 'editor' | null>(null)
  const [chatMenu, setChatMenu] = useState<HTMLElement | null>(null)
  const [sidebarMenu, setSidebarMenu] = useState<HTMLElement | null>(null)
  const [ttsSettings, setTtsSettings] = useState(false)
  const [scheduleMenu, setScheduleMenu] = useState<HTMLElement | null>(null)
  const [scheduled, setScheduled] = useState<{ chatId: string; items: ScheduledMessage[] }>()
  const scheduledRequest = useRef(0)
  const [enterSends, setEnterSends] = useState(() => localStorage.getItem('cockpit.enterSends') === 'true')
  const [soundEnabled, setSoundEnabled] = useState(() => localStorage.getItem(notifySoundKey) !== 'false')
  const soundEnabledRef = useRef(soundEnabled)
  soundEnabledRef.current = soundEnabled
  const [urgent, setUrgent] = useState(false)
  const [queue, setQueue] = useState<{ chatId: string; value: QueueView }>()
  const queueRequest = useRef(0)
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  const [atBottom, setAtBottom] = useState(false)
  const [belowInDom, setBelowInDom] = useState(0)
  const [pillPct, setPillPct] = useState(0)
  const pillDist0 = useRef(0)
  const pillFrame = useRef<number>()
  const [jumpMode, setJumpMode] = useState<JumpMode>('mine')
  const jumpAnchor = useRef<string>()
  const navigationRequest = useRef(0)
  const markingSeen = useRef(new Set<string>())
  const [attachmentInfo, setAttachmentInfo] = useState<Record<string, AttachmentInfo>>({})
  const uploading = useRef(false)
  const [drawer, setDrawer] = useState(false)
  const drawerRef = useRef(drawer)
  drawerRef.current = drawer
  const prevDrawerRef = useRef(false)
  const drawerTouch = useRef<TouchPoint | null>(null)
  const drawerHistory = useRef<DrawerHistoryController | null>(null)
  if (!drawerHistory.current) {
    drawerHistory.current = createDrawerHistoryController(window.history, () => window.location.href)
  }
  const [panel, setPanel] = useState<Tab | null>(null)
  const [carryContext, setCarryContext] = useState(true)
  const [dialog, setDialog] = useState<'new' | 'model' | null>(null)
  const [modelDriver, setModelDriver] = useState('all')
  const [modelMenuPrefs, setModelMenuPrefs] = useState<ModelMenuPrefs>(() => loadModelMenuPrefs())
  const updateModelMenuPrefs = (patch: Partial<ModelMenuPrefs>) => {
    setModelMenuPrefs(current => {
      const next = { ...current, ...patch }
      saveModelMenuPrefs(next)
      return next
    })
    if (modelList.current) modelList.current.scrollTop = 0
  }
  const [context, setContext] = useState(false)
  const [image, setImage] = useState<LightboxImage | null>(null)
  const imageRef = useRef(image)
  imageRef.current = image
  const prevImageOpenRef = useRef(false)
  const lightboxHistory = useRef<LightboxHistoryController | null>(null)
  if (!lightboxHistory.current) {
    lightboxHistory.current = createLightboxHistoryController(window.history)
  }
  const [theme, setTheme] = useState<Theme>(() =>
    themes.find(([value]) => value === localStorage.getItem(`cockpit.theme:${user}`))?.[0] ?? 'auto')
  const [bridgeFailure, setBridgeFailure] = useState<Receipt>()
  const [notice, setNotice] = useState('')
  const [goal, setGoal] = useState<Goal | null>(null)
  const [goalText, setGoalText] = useState('')
  const [delegates, setDelegates] = useState<DelegateRun[]>([])
  const [delta, setDelta] = useState('')
  const [now, setNow] = useState(Date.now)
  const [probe, setProbe] = useState<ProcessProbe | null>(null)
  const [sending, setSending] = useState(false)
  const [filePreview, setFilePreview] = useState<{ chatId: string; url: string | null; name: string } | null>(null)
  const [title, setTitle] = useState('')
  const [newProfile, setNewProfile] = useState('default')
  const [draftVersion, setDraftVersion] = useState(0)
  const feed = useRef<HTMLElement>(null)
  const [selectionQuote, setSelectionQuote] = useState<{ chatId: string; text: string; rect: DOMRect } | null>(null)
  const quoteButton = useRef<HTMLButtonElement>(null)
  const modelList = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const panelTrigger = useRef<HTMLButtonElement>(null)
  const delegateRequest = useRef(0)
  const chatsTrigger = useRef<HTMLButtonElement>(null)
  const touch = useRef<{ x: number; y: number; inHorizontalScroll: boolean }>()
  const noticeTimer = useRef<number>()
  const historyRequest = useRef<AbortController>()
  const tts = useTts(user, report)
  void draftVersion

  function readFromViewport() {
    if (tts.player || tts.listening) { tts.stop(); return }
    const viewport = feed.current
    if (!viewport) return
    const { top, bottom } = viewport.getBoundingClientRect()
    const answers = page.messages.filter(entry => entry.role === 'assistant' && entry.senderKind === 'agent' && entry.text.trim())
    const first = answers.findIndex(entry => {
      const box = document.getElementById(`msg-${entry.id}`)?.getBoundingClientRect()
      return box && box.bottom > top && box.top < bottom
    })
    const queue = (first >= 0 ? answers.slice(first) : []).map(entry => ({
      id: entry.id, text: entry.text, createdAt: entry.createdAt
    }))
    tts.readSequence(queue, { follow: true })
  }

  function readFromMessage(messageId: string) {
    if (tts.player?.id === messageId) { tts.stop(); return }
    const answers = page.messages.filter(entry => entry.role === 'assistant' && entry.senderKind === 'agent' && entry.text.trim())
    const idx = answers.findIndex(entry => entry.id === messageId)
    if (idx < 0) return
    tts.readSequence(answers.slice(idx).map(entry => ({
      id: entry.id, text: entry.text, createdAt: entry.createdAt
    })), { follow: true })
  }

  function toast(message: string) {
    setNotice(message)
    window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(''), 3500)
  }
  function report(error: unknown) {
    if (error instanceof DOMException && error.name === 'AbortError') return
    toast(error instanceof ApiError && error.status === 404 ? 'Запись недоступна' :
      error instanceof Error ? error.message : 'Операция не выполнена')
  }
  const drafts = useRef<Drafts>()
  drafts.current ??= new Drafts(() => setDraftVersion(value => value + 1), report)
  const book = drafts.current
  const draft = id ? book.get(id) : emptyDraft
  const chat = chats.find(chat => chat.id === id)

  function updateSelectionQuote() {
    const selection = window.getSelection()
    const element = feed.current
    const messageBubble = (node: Node | null) => {
      const target = node instanceof Element ? node : node?.parentElement
      return element?.contains(node) && target?.closest('[data-msg-id] .msg__bubble')
    }
    const text = selection?.toString() ?? ''
    if (!canWrite || !id || !element || !selection?.rangeCount || text.trim().length < 2 ||
      !messageBubble(selection.anchorNode) || !messageBubble(selection.focusNode)) {
      setSelectionQuote(null)
      return
    }
    const rect = selection.getRangeAt(0).getBoundingClientRect()
    const bounds = element.getBoundingClientRect()
    setSelectionQuote(rect.bottom <= bounds.top || rect.top >= bounds.bottom ? null : { chatId: id, text, rect })
  }

  useEffect(() => {
    setSelectionQuote(null)
    if (!canWrite || !id) return
    document.addEventListener('selectionchange', updateSelectionQuote)
    window.addEventListener('resize', updateSelectionQuote)
    const viewport = window.visualViewport
    viewport?.addEventListener('resize', updateSelectionQuote)
    viewport?.addEventListener('scroll', updateSelectionQuote)
    return () => {
      document.removeEventListener('selectionchange', updateSelectionQuote)
      window.removeEventListener('resize', updateSelectionQuote)
      viewport?.removeEventListener('resize', updateSelectionQuote)
      viewport?.removeEventListener('scroll', updateSelectionQuote)
    }
  }, [canWrite, id])

  useLayoutEffect(() => {
    const button = quoteButton.current
    if (!button || !selectionQuote) return
    const { rect } = selectionQuote
    const viewport = window.visualViewport
    const left = viewport?.offsetLeft ?? 0
    const top = viewport?.offsetTop ?? 0
    const right = left + (viewport?.width ?? window.innerWidth)
    const bottom = top + (viewport?.height ?? window.innerHeight)
    const margin = 8
    const { offsetWidth: width, offsetHeight: height } = button
    const below = rect.bottom + margin
    const y = below + height <= bottom - margin ? below : rect.top - margin - height
    button.style.left = `${Math.max(left + margin, Math.min(rect.left, right - margin - width))}px`
    button.style.top = `${Math.max(top + margin, Math.min(y, bottom - margin - height))}px`
  }, [selectionQuote])

  function insertSelectionQuote() {
    if (!selectionQuote || selectionQuote.chatId !== id) return
    const quoted = selectionQuote.text.split(/\r?\n/).map(line => '> ' + line).join('\n')
    const existing = book.get(id).text
    book.update(id, { text: (existing ? existing + '\n\n' : '') + quoted + '\n\n' })
    window.getSelection()?.removeAllRanges()
    setSelectionQuote(null)
    input.current?.focus()
    requestAnimationFrame(() => {
      const textarea = input.current
      if (!textarea || selected.current !== id) return
      textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    })
  }

  const progress = chat?.progress ?? null
  const legacyProgress = chat?.liveStatus?.state === 'running' ? chat.liveStatus : undefined
  const activity = progress ?? (legacyProgress && { ...legacyProgress, action: legacyProgress.action || legacyProgress.label })
  const running = Boolean(chat && isRunning(chat))
  const delegateCount = chat?.liveStatus?.delegates ?? 0
  const currentSeenSeq = Math.max(chat?.seenSeq ?? 0, page.seenSeq ?? 0)
  const visibleMessages = page.messages.filter(entry => entry.receipt?.status !== 'queued' && entry.receipt?.status !== 'cancelled')
  const feedState = resolveFeedState({
    hasChat: Boolean(chat),
    loading,
    messageCount: visibleMessages.length,
    hasDelta: Boolean(delta),
    historyError,
    historyFromCache
  })
  const dividerIndex = sessionDivider?.chatId === id
    ? visibleMessages.findIndex(entry => entry.seq > sessionDivider.afterSeq) : -1
  const activeQueue = queue?.chatId === id ? queue.value : undefined
  const syncedQueue = chat?.liveStatus?.queuedItems
  const belowCount = belowInDom + (page.afterCount ?? 0)
  const pillText = belowCount > 0
    ? `↓ ниже: ${belowCount}${page.total > 0 ? ` / ${page.total}` : ''}`
    : `↓ Вниз · ${page.total}`

  function usePage(next: HistoryPage) {
    pageRef.current = next
    setPage(next)
  }
  function adjustScroll(action: (element: HTMLElement) => void) {
    const chatId = selected.current
    requestAnimationFrame(() => {
      if (feed.current && selected.current === chatId) action(feed.current)
    })
  }
  function scrollBottom(reached?: () => void) {
    adjustScroll(element => {
      element.scrollTo({ top: element.scrollHeight, behavior: 'instant' })
      pillDist0.current = 0
      setPillPct(0)
      setAwayFromBottom(false)
      measurePill()
      reached?.()
    })
  }
  function nearEnd() {
    const element = feed.current
    return !element || element.scrollHeight - element.scrollTop - element.clientHeight < 110
  }
  function atHistoryEnd() {
    const element = feed.current
    return Boolean(element && !pageRef.current.nextCursor && element.scrollHeight - element.scrollTop - element.clientHeight <= 2)
  }
  function releaseUnreadLanding() {
    if (!unreadLanding.current) return
    unreadLanding.current = undefined
    setHoldingUnread(false)
  }
  function feedScrolled() {
    const top = unreadLanding.current?.scrollTop
    if (top !== undefined && atHistoryEnd() && Math.abs(feed.current!.scrollTop - top) > 1) releaseUnreadLanding()
    const element = feed.current
    if (element && shouldAutoLoadOlder({
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      cursor: pageRef.current.cursor,
      opening: openingHistory.current,
      loadingOlder: pagingRef.current === 'older',
      landingPending: Boolean(unreadLanding.current && unreadLanding.current.scrollTop === undefined)
    })) loadOlder()
    measurePill()
  }
  function measurePill() {
    if (pillFrame.current !== undefined) return
    pillFrame.current = requestAnimationFrame(() => {
      pillFrame.current = undefined
      const element = feed.current
      if (!element) return
      const away = !nearEnd()
      setAtBottom(atHistoryEnd())
      setAwayFromBottom(away)
      const dist = Math.max(0, element.scrollHeight - element.scrollTop - element.clientHeight)
      pillDist0.current = away ? Math.max(dist, pillDist0.current) : 0
      setPillPct(pillDist0.current > 0 ? 100 * Math.max(0, Math.min(1, 1 - dist / pillDist0.current)) : 0)
      let below = 0
      if (away || pageRef.current.nextCursor) {
        const bottom = element.getBoundingClientRect().bottom - 12
        for (const card of element.querySelectorAll('[data-msg-id]')) {
          if (card.getBoundingClientRect().top > bottom) below++
        }
      }
      setBelowInDom(below)
    })
  }
  useLayoutEffect(() => {
    const saved = olderScrollAnchor.current
    if (saved) {
      olderScrollAnchor.current = undefined
      const element = feed.current
      if (element && selected.current === saved.chatId) {
        const anchor = saved.id ? document.getElementById(`msg-${saved.id}`) : null
        const nextTop = computeOlderScrollTop(saved, {
          scrollTop: element.scrollTop,
          scrollHeight: element.scrollHeight,
          anchorTop: anchor && element.contains(anchor) ? anchor.getBoundingClientRect().top : undefined
        })
        if (nextTop !== null) element.scrollTo({ top: nextTop, behavior: 'instant' })
      }
    }
    measurePill()
  }, [page])
  useLayoutEffect(() => {
    const element = feed.current
    const inner = element?.firstElementChild
    if (!element || !inner) return
    const observer = new ResizeObserver(measurePill)
    observer.observe(element)
    observer.observe(inner)
    return () => {
      observer.disconnect()
      if (pillFrame.current !== undefined) cancelAnimationFrame(pillFrame.current)
    }
  }, [])
  function append(message: HistoryMessage) {
    const current = pageRef.current
    if (current.nextCursor) return
    const follow = !unreadLanding.current && nearEnd()
    const messages = merge(current.messages, [message])
    const next = { ...current, messages, total: current.total + messages.length - current.messages.length }
    usePage(next)
    if (selected.current) {
      historyCache.current.set(selected.current, next)
      void saveChatPage(user, selected.current, next)
    }
    if (follow) scrollBottom()
  }
  const listRequest = useRef(0)
  async function refreshList() {
    const request = ++listRequest.current
    const all = await api.chats()
    if (request !== listRequest.current) return all
    const prev = prevChatsRef.current
    prevChatsRef.current = all
    setChats(all)
    void saveChatList(user, all, foldersRef.current)
    if (soundEnabledRef.current) {
      const kind = detectNotificationSound(prev, all, selected.current, document.visibilityState === 'visible')
      if (kind) playNotificationSound(kind)
    }
    if (!all.some(entry => entry.id === selected.current)) {
      const match = all.find(entry => entry.id === initialChat.current)
      select(match?.id ?? all.find(entry => !entry.archived)?.id ?? all[0]?.id ?? '', false)
    }
    initialChat.current = null
    return all
  }
  async function refreshFolders() {
    const next = await api.folders()
    foldersRef.current = next
    setFolders(next)
    if (prevChatsRef.current.length > 0) void saveChatList(user, prevChatsRef.current, next)
  }
  async function refreshQueue(chatId: string) {
    if (selected.current !== chatId) return
    const request = ++queueRequest.current
    const value = await api.queue(chatId)
    if (selected.current === chatId && request === queueRequest.current) setQueue({ chatId, value })
  }
  async function refreshScheduled(chatId: string) {
    if (selected.current !== chatId) return
    const request = ++scheduledRequest.current
    const items = await api.scheduled(chatId)
    if (selected.current === chatId && request === scheduledRequest.current) {
      setScheduled({ chatId, items: items.filter(item => item.status === 'pending') })
    }
  }
  function toggleChatMenu(anchor: HTMLElement) {
    setChatMenu(current => current === anchor ? null : anchor)
    void refreshFolders().catch(report)
  }
  function closeSidebarMenu() {
    setSidebarMenu(null)
    sidebarMenu?.focus({ preventScroll: true })
  }
  const listTimer = useRef<number>()
  function scheduleList() {
    if (listTimer.current !== undefined) return
    listTimer.current = window.setTimeout(() => {
      listTimer.current = undefined
      void refreshList().catch(report)
    }, 75)
  }
  function patchChat(chatId: string, patch: Partial<ChatSummary>) {
    setChats(all => {
      const next = all.map(entry => entry.id === chatId ? { ...entry, ...patch } : entry)
      prevChatsRef.current = next
      return next
    })
  }
  function select(chatId: string, rememberPrevious = true) {
    const url = new URL(location.href)
    if (chatId) url.searchParams.set('chat', chatId)
    else url.searchParams.delete('chat')
    if (linkedChat() !== chatId) url.hash = ''
    if (url.href !== location.href) drawerHistory.current!.replaceUrl(url.href)
    if (rememberPrevious && selected.current !== chatId && selected.current) {
      if (!pageRef.current.nextCursor) historyCache.current.set(selected.current, pageRef.current)
      if (historyCache.current.size > 12) historyCache.current.delete(historyCache.current.keys().next().value!)
      if (canWrite) void book.save(selected.current).catch(report)
    }
    if (selected.current !== chatId) {
      setHeldManual(null)
      openingHistory.current = Boolean(chatId)
      openedForTts.current = false
      tts.stop()
    }
    selected.current = chatId
    setId(chatId)
    setDrawer(false)
    setImage(null)
    setContext(false)
    setChatMenu(null)
    setChatContextMenu(null)
    setScheduleMenu(null)
    if (chatId) sessionStorage.setItem(chatStorageKey, chatId)
    else sessionStorage.removeItem(chatStorageKey)
  }
  async function details(chatId: string) {
    const activeGoal = await api.goal(chatId)
    if (selected.current !== chatId) return
    setGoal(activeGoal)
    setGoalText(activeGoal?.text ?? '')
  }
  async function refreshDelegates(chatId: string) {
    const request = ++delegateRequest.current
    const runs = await api.delegates(chatId)
    if (selected.current === chatId && request === delegateRequest.current) setDelegates(runs)
  }
  async function loadLatest(chatId: string, signal?: AbortSignal, preserve = false, reached?: () => void) {
    if (preserve && openingHistory.current) return
    const tail = preserve && pageRef.current.nextCursor
    if (tail) {
      const request = ++pagedCountsRequest.current
      const result = await api.messages(chatId, { after: tail, limit: '1' }, signal)
      const current = pageRef.current
      if (selected.current !== chatId || signal?.aborted || current.nextCursor !== tail || request !== pagedCountsRequest.current) return
      const afterCount = result.afterCount + result.messages.length
      usePage({ ...current, total: result.total, afterCount, nextCursor: afterCount ? tail : null })
      return
    }
    const latest = await api.messages(chatId, {}, signal)
    if (selected.current !== chatId || signal?.aborted) return
    if (preserve && (openingHistory.current || pageRef.current.nextCursor)) return
    const follow = !preserve || (!unreadLanding.current && nearEnd())
    let nextPage: HistoryPage
    if (preserve && pageRef.current.messages.length) {
      const current = pageRef.current
      const overlaps = latest.messages.some(entry => current.messages.some(known => known.id === entry.id))
      if (overlaps) {
        nextPage = { ...latest, messages: merge(current.messages, latest.messages), cursor: current.cursor }
      } else nextPage = latest
    } else nextPage = latest
    usePage(nextPage)
    updateHistoryError(null)
    updateHistoryFromCache(false)
    if (!nextPage.nextCursor) {
      historyCache.current.set(chatId, nextPage)
      void saveChatPage(user, chatId, nextPage)
    }
    if (follow) scrollBottom(reached)
  }

  async function retryHistory(chatId = selected.current) {
    if (!chatId) return
    historyRequest.current?.abort()
    const controller = new AbortController()
    historyRequest.current = controller
    setLoading(true)
    try {
      await loadLatest(chatId, controller.signal, false)
      if (controller.signal.aborted || selected.current !== chatId) return
      updateHistoryError(null)
      updateHistoryFromCache(false)
      openedForTts.current = true
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      if (selected.current === chatId) {
        updateHistoryError(error instanceof Error ? error.message : 'offline')
        if (pageRef.current.messages.length > 0) updateHistoryFromCache(true)
      }
      report(error)
    } finally {
      if (selected.current === chatId && historyRequest.current === controller) {
        openingHistory.current = false
        setLoading(false)
      }
    }
  }

  async function markSeen(chatId: string) {
    if (markingSeen.current.has(chatId)) return
    markingSeen.current.add(chatId)
    try {
      const { unread, unread_count, manual_unread, seenSeq } = await api.prefs(chatId, { seen: true })
      const keepBottom = selected.current === chatId && atHistoryEnd()
      listRequest.current++
      patchChat(chatId, { unread, unread_count, manual_unread, seenSeq })
      if (heldManualUnreadRef.current === chatId) setHeldManual(null)
      if (keepBottom) scrollBottom()
      scheduleList()
    } finally { markingSeen.current.delete(chatId) }
  }

  async function toggleChatUnread(entry: ChatSummary) {
    const nextUnread = !entry.unread
    setChatContextMenu(null)
    if (nextUnread && selected.current === entry.id) setHeldManual(entry.id)
    else if (!nextUnread && heldManualUnreadRef.current === entry.id) setHeldManual(null)
    try {
      const updated = await api.setUnread(entry.id, nextUnread)
      listRequest.current++
      patchChat(entry.id, updated)
      scheduleList()
    } catch (error) {
      if (nextUnread && heldManualUnreadRef.current === entry.id) setHeldManual(null)
      report(error)
    }
  }

  const unreadCount = chat?.unread_count ?? 0
  const manualUnread = Boolean(chat?.manual_unread)
  const holdManual = heldManualUnread === id
  const questionCount = chat?.question_count ?? 0
  useEffect(() => {
    if (questionCount || jumpMode !== 'questions') return
    jumpAnchor.current = undefined
    navigationRequest.current++
    setJumpMode('mine')
  }, [questionCount, jumpMode])

  useEffect(() => {
    if (!id || loading || offline || holdingUnread || holdManual || !atBottom ||
      (!unreadCount && !manualUnread && !page.messages.some(entry => entry.seq > currentSeenSeq))) return
    return autoSeen(document, () => selected.current === id && !openingHistory.current && !unreadLanding.current &&
      heldManualUnreadRef.current !== id && atHistoryEnd(),
      () => { void markSeen(id).catch(report) })
  }, [id, unreadCount, manualUnread, holdManual, currentSeenSeq, loading, offline, page, atBottom, holdingUnread])

  useEffect(() => () => clearLongPress(), [])

  useLayoutEffect(() => {
    if (!chatContextMenu) { setContextMenuPos(null); return }
    const el = chatContextMenuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const left = Math.max(8, Math.min(chatContextMenu.x, window.innerWidth - rect.width - 8))
    const top = Math.max(8, Math.min(chatContextMenu.y, window.innerHeight - rect.height - 8))
    setContextMenuPos({ left, top })
  }, [chatContextMenu])

  useEffect(() => {
    if (!chatContextMenu) return
    const close = () => setChatContextMenu(null)
    const onPointerDown = (event: PointerEvent) => {
      if (chatContextMenuRef.current?.contains(event.target as Node | null)) return
      close()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
      }
    }
    const onScroll = () => close()
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', close)
    }
  }, [chatContextMenu])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    if (user) localStorage.setItem(`cockpit.theme:${user}`, theme)
  }, [theme, user])
  useEffect(() => {
    setGoal(null)
    setGoalText('')
    setDelegates([])
    setDelta('')
    setUrgent(false)
    setAwayFromBottom(false)
    setAtBottom(false)
    setSessionDivider(undefined)
    releaseUnreadLanding()
    setBelowInDom(0)
    setPillPct(0)
    pillDist0.current = 0
    pagedCountsRequest.current++
    pagingRef.current = null
    setPaging(null)
    olderScrollAnchor.current = undefined
    setJumpMode('mine')
    jumpAnchor.current = undefined
    navigationRequest.current++
    historyRequest.current?.abort()
    updateHistoryError(null)
    updateHistoryFromCache(false)
    if (!id) { usePage(emptyPage); return }
    const controller = new AbortController()
    let closed = false
    let networkResolved = false
    historyRequest.current = controller
    const hasMessageLink = linkedChat() === id && location.hash.startsWith('#msg-')
    const afterSeq = chat?.seenSeq ?? 0
    const hadManualUnread = Boolean(chat?.manual_unread)
    const openUnread = !hasMessageLink && unreadCount > 0 && afterSeq > 0
    const cached = historyCache.current.get(id)
    usePage(cached ?? emptyPage)
    setLoading(true)
    if (cached && cached.messages.length > 0) {
      updateHistoryFromCache(true)
      scrollBottom()
    }
    const idbLoad = cached
      ? Promise.resolve(null)
      : loadChatPage(user, id).then(stored => {
          if (closed || networkResolved || selected.current !== id || !stored) return stored
          if (stored.page.messages.length > 0) {
            historyCache.current.set(id, stored.page)
            usePage(stored.page)
            updateHistoryFromCache(true)
            scrollBottom()
          }
          return stored
        })
    async function openHistory() {
      if (openUnread) {
        const landing: { scrollTop?: number } = {}
        unreadLanding.current = landing
        setHoldingUnread(true)
        setSessionDivider({ chatId: id, afterSeq, count: unreadCount })
        const result = await api.messages(id, { afterSeq: String(afterSeq) }, controller.signal)
        if (controller.signal.aborted || selected.current !== id) return
        networkResolved = true
        usePage(result)
        updateHistoryError(null)
        updateHistoryFromCache(false)
        if (!result.nextCursor) historyCache.current.set(id, result)
        void saveChatPage(user, id, result)
        adjustScroll(element => {
          if (controller.signal.aborted || unreadLanding.current !== landing) return
          const anchor = result.anchorId && document.getElementById(`msg-${result.anchorId}`)
          if (anchor) {
            const divider = anchor.previousElementSibling
            const target = divider?.classList.contains('unread-divider') ? divider : anchor
            element.scrollTo({ top: element.scrollTop + target.getBoundingClientRect().top -
              element.getBoundingClientRect().top - 12, behavior: 'instant' })
            landing.scrollTop = element.scrollTop
            measurePill()
          } else {
            releaseUnreadLanding()
            scrollBottom()
          }
        })
        return
      }
      await loadLatest(id, controller.signal, false, () => {
        if (!controller.signal.aborted && !hasMessageLink && document.visibilityState === 'visible' &&
          heldManualUnreadRef.current !== id && atHistoryEnd() &&
          (hadManualUnread || pageRef.current.messages.some(entry => entry.seq > (pageRef.current.seenSeq ?? 0)))) {
          void markSeen(id).catch(report)
        }
      })
      networkResolved = true
      if (!controller.signal.aborted && hasMessageLink) {
        return jump(decodeURIComponent(location.hash.slice(5)))
      }
    }
    void openHistory().then(() => {
      if (!closed && selected.current === id) {
        networkResolved = true
        updateHistoryError(null)
        updateHistoryFromCache(false)
        openedForTts.current = true
      }
    }).catch(async error => {
      if (error instanceof DOMException && error.name === 'AbortError') return
      await idbLoad
      if (!closed && selected.current === id) {
        releaseUnreadLanding()
        updateHistoryError(error instanceof Error ? error.message : 'offline')
        if (pageRef.current.messages.length > 0) updateHistoryFromCache(true)
      }
      report(error)
    }).finally(() => {
      if (!closed && selected.current === id) {
        openingHistory.current = false
        setLoading(false)
      }
    })
    if (canWrite) void book.load(id).catch(report)
    void details(id).catch(report)
    void refreshQueue(id).catch(report)
    void refreshScheduled(id).catch(report)
    return () => {
      closed = true
      controller.abort()
    }
  }, [id])
  useEffect(() => {
    if (!id || panel !== 'delegates') return
    void refreshDelegates(id).catch(report)
  }, [id, panel])
  const ticking = running || (panel === 'delegates' && delegates.some(run => run.status === 'running'))
  const anyRunning = chats.some(isRunning)
  useEffect(() => {
    if (!ticking && !anyRunning) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), ticking ? 1000 : 30_000)
    return () => clearInterval(timer)
  }, [id, ticking, anyRunning])
  useEffect(() => {
    if (!id || !running) { setProbe(null); return }
    let cancelled = false
    const poll = () => {
      void api.probe(id).then(data => { if (!cancelled) setProbe(data) }).catch(() => {})
    }
    const first = window.setTimeout(poll, 3000)
    const timer = window.setInterval(poll, 15_000)
    return () => { cancelled = true; window.clearTimeout(first); window.clearInterval(timer) }
  }, [id, running, progress?.ticket])
  useEffect(() => {
    const box = input.current
    if (box) {
      box.style.height = 'auto'
      box.style.height = `${Math.min(box.scrollHeight, 140)}px`
    }
  }, [draft.text, sidebarWidth, sidebarCollapsed])
  const missingFiles = draft.attachments.filter(file => !isImageId(file) && !attachmentInfo[file]).join(',')
  useEffect(() => {
    if (!missingFiles) return
    for (const file of missingFiles.split(',')) {
      void api.attachmentInfo(file).then(info => setAttachmentInfo(all => ({ ...all, [file]: info }))).catch(report)
    }
  }, [missingFiles])
  useEffect(() => {
    const url = filePreview?.url
    return () => { if (url) URL.revokeObjectURL(url) }
  }, [filePreview?.url])
  useLayoutEffect(() => {
    function close(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('.wave-dialog[open], .anchored-popover:popover-open')) return
      if (image) setImage(null)
      else if (dialog) setDialog(null)
      else if (context) setContext(false)
      else if (panel) closePanel()
      else if (drawer) closeDrawer()
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [drawer, panel, dialog, image, context])
  useEffect(() => {
    const prev = prevDrawerRef.current
    prevDrawerRef.current = drawer
    if (!prev && drawer) {
      drawerHistory.current!.onDrawerOpen(window.innerWidth)
    } else if (prev && !drawer) {
      drawerHistory.current!.onDrawerClose()
    }
  }, [drawer])
  const lightboxOpen = Boolean(image)
  useEffect(() => {
    const prev = prevImageOpenRef.current
    prevImageOpenRef.current = lightboxOpen
    if (!prev && lightboxOpen) {
      lightboxHistory.current!.onOpen()
    } else if (prev && !lightboxOpen) {
      lightboxHistory.current!.onClose()
    }
  }, [lightboxOpen])
  useEffect(() => {
    const onPopState = () => {
      if (lightboxHistory.current!.onPopState(Boolean(imageRef.current), () => setImage(null))) return
      drawerHistory.current!.onPopState(drawerRef.current, () => {
        setDrawer(false)
        chatsTrigger.current?.focus()
      })
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  function event(frame: LiveEvent) {
    const active = frame.chatId === selected.current
    if (frame.type === 'progress') {
      const value = frame.payload as Progress | null
      patchChat(frame.chatId, { progress: value })
      if (!value && active) setDelta('')
      scheduleList()
    } else if (frame.type === 'usage') patchChat(frame.chatId, { usage: frame.payload as Usage })
    else if (frame.type === 'ready') {
      const { model } = frame.payload as { model: string | null }
      if (model) patchChat(frame.chatId, { actualModel: model })
    } else if (frame.type === 'sleep') {
      const processState = frame.payload as ProcessState
      patchChat(frame.chatId, { processState, sleeping: processState === 'asleep' })
      scheduleList()
    } else if (frame.type === 'approval') {
      patchChat(frame.chatId, { approvals: frame.payload as Approval[] })
    } else if (frame.type === 'account') {
      void api.profiles().then(setProfiles).catch(report)
    } else if (frame.type === 'delta' && active && !pageRef.current.nextCursor) {
      const follow = !unreadLanding.current && nearEnd()
      setDelta(text => text + (frame.payload as { text: string }).text)
      if (follow) scrollBottom()
    } else if (frame.type === 'message') {
      const message = frame.payload as HistoryMessage
      setChats(all => applyIncomingMessageToChats(all, frame.chatId, message, seenWsMessages.current))
      if (active) {
        if (message.role === 'assistant' && message.text && openedForTts.current &&
          !pageRef.current.messages.some(known => known.id === message.id)) {
          tts.autoRead(message.id, message.text, message.createdAt)
        }
        if (pageRef.current.nextCursor) void loadLatest(frame.chatId, undefined, true).catch(report)
        else append(message)
        if (message.role === 'user') void refreshQueue(frame.chatId).catch(report)
      }
      scheduleList()
    } else if (frame.type === 'message_updated') {
      const message = frame.payload as HistoryMessage
      if (active && pageRef.current.messages.some(known => known.id === message.id)) {
        usePage({ ...pageRef.current, messages: merge(pageRef.current.messages, [message]) })
      }
      scheduleList()
      if (active) void refreshQueue(frame.chatId).catch(report)
    } else if (frame.type === 'scheduled' && active) {
      void refreshScheduled(frame.chatId).catch(report)
    } else if (frame.type === 'queue' && active) {
      void refreshQueue(frame.chatId).catch(report)
    } else if (frame.type === 'receipt' && active) {
      const receipt = frame.payload as Receipt
      void refreshQueue(frame.chatId).catch(report)
      if (receipt.bridged && receipt.status === 'uncertain') setBridgeFailure(receipt)
      usePage({ ...pageRef.current, messages: pageRef.current.messages.map(message =>
        message.id === receipt.messageId ? { ...message, receipt } : message) })
    } else if (frame.type === 'draft') book.receive(frame.chatId, frame.payload as Draft)
    else if (frame.type === 'goal') {
      const value = frame.payload as Goal | null
      patchChat(frame.chatId, { activeGoal: value?.status === 'active' })
      if (active) { setGoal(value); setGoalText(value?.text ?? '') }
    } else if (frame.type === 'delegate') {
      scheduleList()
      if (active) void refreshDelegates(frame.chatId).catch(report)
    } else if (frame.type === 'chat' || frame.type === 'chat_deleted' || frame.type === 'history') {
      scheduleList()
      if (active && frame.type === 'history') void loadLatest(frame.chatId, undefined, true).catch(report)
    }
  }

  useEffect(() => {
    let closed = false
    let socket: WebSocket
    let reconnect: number
    let since: number | undefined
    let delay = 400
    function connect() {
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
      const resume = since === undefined ? '' : `?sinceSeq=${since}`
      socket = new WebSocket(`${protocol}//${location.host}/ws${resume}`)
      socket.onopen = () => {
        setOffline(false)
        delay = 400
        if (canWrite && selected.current) void book.save(selected.current).catch(report)
      }
      socket.onmessage = ({ data }) => {
        const frame = JSON.parse(String(data)) as LiveEvent
        since = frame.seq
        if (frame.type === 'snapshot') {
          setDelta('')
          const needsRecovery = Boolean(historyErrorRef.current || historyFromCacheRef.current)
          void refreshList().then(() => {
            if (!selected.current) return
            return Promise.all([
              needsRecovery ? retryHistory(selected.current) : loadLatest(selected.current, undefined, true),
              refreshQueue(selected.current), refreshScheduled(selected.current),
              refreshDelegates(selected.current)
            ])
          }).catch(report)
        } else if (frame.type === 'connected') {
          if (selected.current && (historyErrorRef.current || historyFromCacheRef.current)) {
            void refreshList().catch(report)
            void retryHistory(selected.current)
          }
        } else if (frame.type !== 'cursor') event(frame)
      }
      socket.onclose = event => {
        if (closed) return
        if (event.code === 1008) {
          void refreshAccount().catch(report)
          return
        }
        setOffline(true)
        reconnect = window.setTimeout(connect, delay)
        delay = Math.min(delay * 2, 8000)
      }
      socket.onerror = () => socket.close()
    }
    connect()
    const onOnline = () => {
      void refreshFolders().catch(report)
      void refreshList().catch(report)
      if (selected.current && (historyErrorRef.current || historyFromCacheRef.current)) {
        void retryHistory(selected.current)
      }
    }
    window.addEventListener('online', onOnline)
    void refreshFolders().catch(report)
    void refreshList().catch(async error => {
      report(error)
      if (!mounted.current || prevChatsRef.current.length > 0) return
      const cached = await loadChatList(user)
      if (!mounted.current || prevChatsRef.current.length > 0 || !cached) return
      prevChatsRef.current = cached.chats
      setChats(cached.chats)
      if (cached.folders.length && !foldersRef.current.length) {
        foldersRef.current = cached.folders
        setFolders(cached.folders)
      }
      if (!cached.chats.some(entry => entry.id === selected.current)) {
        const match = cached.chats.find(entry => entry.id === initialChat.current)
        select(match?.id ?? cached.chats.find(entry => !entry.archived)?.id ?? cached.chats[0]?.id ?? '', false)
      }
      initialChat.current = null
    }).finally(() => { if (!selected.current) setLoading(false) })
    void api.profiles().then(items => { setProfiles(items); setNewProfile(items[0]?.id ?? '') }).catch(report)
    return () => {
      closed = true
      mounted.current = false
      book.dispose()
      window.removeEventListener('online', onOnline)
      window.clearTimeout(reconnect)
      window.clearTimeout(listTimer.current)
      window.clearTimeout(noticeTimer.current)
      socket?.close()
    }
  }, [])

  useEffect(() => {
    const shouldExpand = shouldAutoExpandLiveSection(prevNeedReplyCounts.current, chats)
    prevNeedReplyCounts.current = needReplyCountMap(chats)
    if (shouldExpand) {
      setCollapsedGroups(current => {
        if (!current.live_now) return current
        const next = { ...current, live_now: false }
        localStorage.setItem(collapsedGroupsKey, JSON.stringify(next))
        return next
      })
    }
  }, [chats])

  useEffect(() => {
    const unlock = () => { unlockNotificationSound() }
    window.addEventListener('click', unlock, { once: true, capture: true })
    window.addEventListener('keydown', unlock, { once: true, capture: true })
    return () => {
      window.removeEventListener('click', unlock, { capture: true })
      window.removeEventListener('keydown', unlock, { capture: true })
    }
  }, [])

  function loadOlder() {
    const cursor = pageRef.current.cursor
    if (!cursor || pagingRef.current === 'older') return
    void pageAround({ cursor }, 'older').catch(report)
  }
  async function pageAround(options: Record<string, string>, mode: 'older' | 'newer' | 'anchor') {
    const chatId = selected.current
    if (!chatId) return
    if ((mode === 'older' || mode === 'newer') && pagingRef.current === mode) return
    const nextPaging = mode === 'anchor' ? null : mode
    pagingRef.current = nextPaging
    setPaging(nextPaging)
    historyRequest.current?.abort()
    const controller = new AbortController()
    historyRequest.current = controller
    try {
      const result = await api.messages(chatId, options, controller.signal)
      if (selected.current !== chatId || controller.signal.aborted) return
      const old = pageRef.current
      if (mode === 'older') {
        const element = feed.current
        if (element) {
          const anchor = element.querySelector<HTMLElement>('[data-msg-id]')
          olderScrollAnchor.current = {
            chatId,
            id: anchor?.dataset.msgId,
            top: anchor ? anchor.getBoundingClientRect().top : 0,
            beforeHeight: element.scrollHeight,
            beforeTop: element.scrollTop
          }
        }
        usePage(applyOlderPage(old, result))
      } else if (mode === 'newer') {
        usePage({ ...result, messages: merge(old.messages, result.messages), cursor: old.cursor })
      } else usePage(result)
    } finally {
      if (historyRequest.current === controller) {
        pagingRef.current = null
        setPaging(null)
      }
    }
  }
  async function jump(messageId: string) {
    const chatId = selected.current
    if (!pageRef.current.messages.some(message => message.id === messageId)) await pageAround({ anchor: messageId }, 'anchor')
    requestAnimationFrame(() => {
      if (selected.current !== chatId) return
      const element = document.getElementById(`msg-${messageId}`)
      element?.focus({ preventScroll: true })
      element?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' })
      element?.classList.add('is-highlighted')
      window.setTimeout(() => element?.classList.remove('is-highlighted'), 1500)
    })
  }
  const [linkCopied, setLinkCopied] = useState(false)
  const [copiedChatId, setCopiedChatId] = useState<string | null>(null)
  const linkCopiedTimer = useRef<number | null>(null)
  const copiedChatTimer = useRef<number | null>(null)
  function copy(text: string) { void navigator.clipboard.writeText(text).then(() => toast('Скопировано')).catch(report) }
  function copyChatLink(chatId: string) {
    const url = new URL(location.href)
    url.searchParams.set('chat', chatId)
    url.hash = ''
    void navigator.clipboard.writeText(url.href).then(() => {
      toast('Ссылка на чат скопирована')
      setCopiedChatId(chatId)
      if (copiedChatTimer.current) window.clearTimeout(copiedChatTimer.current)
      copiedChatTimer.current = window.setTimeout(() => setCopiedChatId(null), 1600)
    }).catch(report)
  }
  function copyLink(messageId?: string) {
    const url = new URL(location.href)
    url.searchParams.set('chat', id)
    url.hash = messageId ? `msg-${encodeURIComponent(messageId)}` : ''
    void navigator.clipboard.writeText(url.href).then(() => {
      toast(messageId ? 'Ссылка на сообщение скопирована' : 'Ссылка на чат скопирована')
      if (!messageId) {
        setLinkCopied(true)
        if (linkCopiedTimer.current) window.clearTimeout(linkCopiedTimer.current)
        linkCopiedTimer.current = window.setTimeout(() => setLinkCopied(false), 1600)
      }
    }).catch(report)
  }
  async function navigateMessages(direction: 'up' | 'down') {
    const chatId = selected.current
    const request = ++navigationRequest.current
    let from = jumpAnchor.current
    if (!from) {
      const element = feed.current
      if (element && (!nearEnd() || pageRef.current.nextCursor)) {
        const viewport = element.getBoundingClientRect()
        const middle = (viewport.top + viewport.bottom) / 2
        from = Array.from(element.querySelectorAll<HTMLElement>('[data-msg-id]'))
          .find(item => item.getBoundingClientRect().bottom >= middle)?.dataset.msgId
      } else if (direction === 'down') from = pageRef.current.messages.at(-1)?.id
    }
    const { messageId } = await api.jump(chatId, jumpMode, direction, from)
    if (selected.current !== chatId || navigationRequest.current !== request) return
    if (!messageId) {
      toast(`${direction === 'up' ? 'Выше' : 'Ниже'} ${jumpMode === 'questions' ? 'вопросов' : 'ваших сообщений'} нет`)
      return
    }
    jumpAnchor.current = messageId
    await jump(messageId)
  }
  async function jumpBottom() {
    const chatId = selected.current
    pillDist0.current = 0
    setPillPct(0)
    if (pageRef.current.nextCursor) {
      historyRequest.current?.abort()
      await loadLatest(chatId)
    }
    if (selected.current !== chatId) return
    releaseUnreadLanding()
    jumpAnchor.current = undefined
    navigationRequest.current++
    scrollBottom()
  }
  function resizeSidebar(width: number) {
    const value = clampWidth(width)
    setSidebarWidth(value)
    localStorage.setItem('cockpit.sidebarWidth', String(value))
  }
  function closePanel() {
    setPanel(null)
    panelTrigger.current?.focus()
  }
  function setSidebarCollapsedState(next: boolean) {
    setSidebarCollapsed(next)
    localStorage.setItem(sidebarCollapsedKey, String(next))
  }
  function closeDrawer() { setDrawer(false); chatsTrigger.current?.focus() }
  function onDrawerTouchStart(event: TouchEvent) {
    const first = event.touches[0]
    drawerTouch.current = first ? { x: first.clientX, y: first.clientY } : null
  }
  function onDrawerTouchEnd(event: TouchEvent) {
    const start = drawerTouch.current
    drawerTouch.current = null
    const end = event.changedTouches[0]
    if (!start || !end) return
    const endPoint = { x: end.clientX, y: end.clientY }
    if (shouldCloseDrawerOnSwipe(start, endPoint, innerWidth, drawer)) {
      closeDrawer()
    } else if (shouldCollapseSidebarOnSwipe(start, endPoint, innerWidth, sidebarCollapsed)) {
      setSidebarCollapsedState(true)
    }
  }
  function onDrawerTouchCancel() {
    drawerTouch.current = null
  }

  async function upload(files: File[]) {
    const chatId = selected.current
    if (!files.length || !chatId || uploading.current) return
    if (files.length > 20 - book.get(chatId).attachments.length) {
      toast('Можно прикрепить до 20 файлов')
      return
    }
    uploading.current = true
    try {
      for (const file of files) {
        const image = file.type.startsWith('image/')
        setFilePreview({ chatId, url: image ? URL.createObjectURL(file) : null, name: file.name })
        const stored = await api.upload(file)
        if (!mounted.current) return
        setAttachmentInfo(all => ({ ...all, [stored.id]: stored.name ? stored : { ...stored, name: file.name || null } }))
        book.update(chatId, { attachments: [...new Set([...book.get(chatId).attachments, stored.id])] })
      }
    } finally {
      uploading.current = false
      setFilePreview(null)
      await book.save(chatId)
    }
  }
  function pasteImages(event: JSX.TargetedClipboardEvent<HTMLTextAreaElement>) {
    if (!chat?.images) return
    const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'))
    if (!files.length) return
    event.preventDefault()
    void upload(files).catch(report)
  }
  function composerKey(event: JSX.TargetedKeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.isComposing || event.shiftKey || event.altKey) return
    if (event.ctrlKey || event.metaKey || enterSends) {
      event.preventDefault()
      void send().catch(report)
    }
  }

  async function setCurrentGoal(text: string, status: Goal['status'] = 'active') {
    const chatId = selected.current
    if (!chatId || !text.trim()) return
    const updated = await api.setGoal(chatId, { text: text.trim(), status })
    if (selected.current === chatId) { setGoal(updated); setGoalText(updated.text) }
  }

  async function send() {
    const chatId = selected.current
    if (!chatId || sending || uploading.current) return
    const value = book.get(chatId)
    if (!value.text.trim() && !value.attachments.length) return
    setSending(true)
    try {
      const command = value.text.trim().match(/^\/goal(?:\s+(.*))?$/s)
      if (command && !value.attachments.length) {
        if (command[1]) await setCurrentGoal(command[1])
        else {
          const value = await api.goal(chatId, true)
          if (selected.current === chatId) { setGoal(value); setGoalText(value?.text ?? '') }
        }
        setPanel('goal')
        book.update(chatId, { text: '' })
        await book.save(chatId)
        return
      }
      book.cancelTimer(chatId)
      const slot = `cockpit.outbox:${user}:${chatId}`
      const fingerprint = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
        JSON.stringify([value.text, value.quote?.messageId, value.attachments, ...(urgent ? [true] : [])])))
      if (!mounted.current) return
      const key = Array.from(new Uint8Array(fingerprint)).map(byte => byte.toString(16).padStart(2, '0')).join('')
      const pending = sessionStorage.getItem(slot)?.split(':')
      const clientMessageId = pending?.[0] === key ? pending[1] : crypto.randomUUID()
      sessionStorage.setItem(slot, `${key}:${clientMessageId}`)
      const receipt = await api.send(chatId, { clientMessageId, text: value.text, attachments: value.attachments,
        quoteId: value.quote?.messageId, urgent, draftRevision: book.conflicted(chatId) ? undefined : value.revision
      }).catch(error => {
        book.resumeSave(chatId)
        throw error
      })
      sessionStorage.removeItem(slot)
      if (!mounted.current) return
      if (heldManualUnreadRef.current === chatId) setHeldManual(null)
      setChats(all => {
        const next = all.map(entry => entry.id === chatId && entry.manual_unread
          ? { ...entry, manual_unread: false, unread: entry.unread_count > 0 }
          : entry)
        prevChatsRef.current = next
        return next
      })
      void book.sent(chatId, value).catch(report)
      if (selected.current === chatId) {
        setUrgent(false)
        if (waveDialog === 'editor') setWaveDialog(null)
        void refreshQueue(chatId).catch(report)
      }
      if (selected.current === chatId && !pageRef.current.messages.some(message => message.id === receipt.messageId)) {
        if (receipt.message) append(receipt.message)
        else if (!receipt.bridged) append({ id: receipt.messageId, seq: 0, role: 'user', senderKind: 'human', senderLabel: account.displayName,
          text: value.text, attachments: value.attachments,
          quote: value.quote, receipt, attachmentInfo: value.attachments.map(file => attachmentInfo[file]).filter(Boolean), createdAt: Date.now() })
      }
      if (receipt.bridged && selected.current === chatId) void jumpBottom().catch(report)
    } finally { setSending(false) }
  }

  async function scheduleDraft(runAt: number) {
    const chatId = selected.current
    if (!chatId || sending || uploading.current) return
    setSending(true)
    try {
      const value = await book.save(chatId)
      await api.schedule(chatId, { text: value.text, attachments: value.attachments,
        quoteId: value.quote?.messageId, draftRevision: book.conflicted(chatId) ? undefined : value.revision, runAt })
      await book.sent(chatId, value)
      await refreshScheduled(chatId)
      if (selected.current === chatId) setUrgent(false)
      toast('Сообщение запланировано')
    } finally { setSending(false) }
  }

  useEffect(() => {
    if (dialog !== 'model') return
    let cancelled = false
    const refresh = () => { void api.profiles(true).then(items => {
      if (!cancelled) setProfiles(items)
    }).catch(error => { if (!cancelled) report(error) }) }
    refresh()
    const first = window.setTimeout(refresh, 750)
    const timer = window.setInterval(refresh, 3000)
    return () => { cancelled = true; clearTimeout(first); clearInterval(timer) }
  }, [dialog])

  async function retry(receipt: Receipt) {
    const confirm = Boolean(receipt.retryRequiresConfirmation)
    if (confirm && !window.confirm('Движок мог получить это сообщение. Повторить тот же билет?')) return
    const result = await api.retry(receipt.sessionId, receipt.ticket, confirm)
    if (result.bridged) setBridgeFailure(current => current?.ticket === result.ticket ? undefined : current)
    if (selected.current === receipt.sessionId) usePage({ ...pageRef.current, messages: pageRef.current.messages.map(message =>
      message.id === result.messageId ? { ...message, receipt: result } : message) })
  }

  const scheduledItems = scheduled?.chatId === id ? scheduled.items : []
  const currentProfile = profiles.find(profile => profile.id === chat?.profileId)
  const quota = currentProfile?.account?.quota ?? []
  const model = chat?.model ?? chat?.actualModel
  const quotaFamily = chat?.driver === 'agy'
    ? (/^(?:[^:]+:)?claude-/i.test(model ?? '') ? /^Claude\/3P\b/i : /^Gemini\b/i)
    : undefined
  const fiveHourPct = quotaRemaining(quota, 300, /5(?:ч|h)/i, quotaFamily)
  const weeklyPct = quotaRemaining(quota, 10080, /Нед|week/i, quotaFamily)
  const modelQuotas = [
    { label: '5ч', remaining: fiveHourPct },
    { label: 'Неделя', remaining: weeklyPct }
  ].flatMap(({ label, remaining }) => remaining === undefined ? [] : [{ label, remaining }])
  const modelTitle = modelQuotas.length
    ? 'Модель · ' + modelQuotas.map(({ label, remaining }) => `${label}: ${remaining}%`).join(', ')
    : 'Сменить модель'
  const efforts = currentProfile?.models.find(model => model.id === chat?.model)?.capabilities.efforts ?? []
  const availableDrivers = Object.entries(drivers).filter(([driver]) => profiles.some(profile => profile.driver === driver))
  async function goalAction(action: 'clear' | 'pause' | 'resume') {
    const value = await api.goalAction(id, action)
    if (selected.current === id) { setGoal(value); setGoalText(value?.text ?? '') }
  }
  const pct = chat?.usage?.limit ? Math.min(100, Math.round(100 * chat.usage.used / chat.usage.limit)) : null
  const query = search.toLowerCase()
  const shown = chats.filter(chat => (
    !query || `${chat.title} ${chat.preview}`.toLowerCase().includes(query)
  ) && (filter === 'all' || (filter === 'running' && matchesRunningFilter(chat, isRunning)) || (filter === 'unread' && chat.unread) ||
    (filter === 'asleep' && chat.sleeping)))
  const liveSection = selectLiveSectionChats(shown, isRunning)
  const smartSection = listMode === 'smart' ? selectSmartSortChats(shown, isRunning) : null
  const archivedEntries = shown.filter(entry => entry.archived)
  const groups: {
    key: string
    folder: string | null
    name: string
    entries: ChatSummary[]
    archive: boolean
    virtual: boolean
    needReplyCount?: number
    unreadCount?: number
    workingCount?: number
  }[] = [
    ...(liveSection.entries.length > 0 ? [{
      key: 'live_now',
      folder: null,
      name: 'Сейчас',
      entries: liveSection.entries,
      archive: false,
      virtual: true,
      needReplyCount: liveSection.needReplyCount,
      unreadCount: liveSection.unreadCount,
      workingCount: liveSection.workingCount
    }] : []),
    ...folders.map(folder => ({ key: `folder:${folder.id}`, folder: folder.id, name: folder.name,
      entries: shown.filter(entry => !entry.archived && entry.folder === folder.id), archive: false, virtual: false })),
    { key: 'unfiled', folder: null, name: 'Без папки', entries: shown.filter(entry => !entry.archived && !entry.folder), archive: false, virtual: false },
    { key: 'archive', folder: null, name: 'Архив', entries: archivedEntries, archive: true, virtual: false }
  ]
  function toggleGroup(key: string, collapsed: boolean) {
    const next = { ...collapsedGroups, [key]: !collapsed }
    localStorage.setItem(collapsedGroupsKey, JSON.stringify(next))
    setCollapsedGroups(next)
  }
  function endDrag() {
    draggedChat.current = undefined
    setDropTarget(undefined)
  }
  function acceptDrag(event: JSX.TargetedDragEvent<HTMLElement>, folder: string | null, row?: string) {
    if (!draggedChat.current || row === draggedChat.current) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    const bounds = event.currentTarget.getBoundingClientRect()
    const after = Boolean(row && event.clientY > bounds.top + bounds.height / 2)
    setDropTarget(current => current?.folder === folder && current?.row === row && current?.after === after
      ? current : { folder, row, after })
    return after
  }
  function dropChat(event: JSX.TargetedDragEvent<HTMLElement>, folder: string | null, row?: string) {
    const after = acceptDrag(event, folder, row)
    const source = draggedChat.current
    endDrag()
    if (after === undefined || !source) return
    const orderedIds = chats.filter(entry => entry.owner && !entry.archived && entry.folder === folder && entry.id !== source)
      .map(entry => entry.id)
    const index = row ? orderedIds.indexOf(row) : orderedIds.length
    if (index < 0) return
    orderedIds.splice(index + Number(after), 0, source)
    void api.reorderChats(folder, orderedIds).then(refreshList).catch(report)
  }
  const actions = {
    jump: (messageId: string) => { void jump(messageId).catch(report) },
    retry: canWrite ? (receipt: Receipt) => { void retry(receipt).catch(report) } : undefined,
    reply: canWrite ? (message: HistoryMessage) => {
      book.update(id, { quote: { messageId: message.id, text: message.text.slice(0, 320) || 'Вложение' } })
      input.current?.focus()
    } : undefined, showImage: setImage, copy, copyLink
  }

  const sendDisabled = sending || Boolean(filePreview) || (!draft.text.trim() && !draft.attachments.length)
  const sendTitle = enterSends ? 'Отправить (Enter)' : 'Отправить (Ctrl+Enter / Cmd+Enter)'
  const sidebarToggleLabel = sidebarCollapsed ? 'Показать список чатов' : 'Свернуть список чатов'
  const urgentButton = <button class="wave-urgent" aria-pressed={urgent} aria-label="Срочно" title="Отправить срочно"
    onClick={() => setUrgent(!urgent)}><span aria-hidden="true">⚡</span><span class="wave-urgent__label"> Срочно</span></button>
  const composerEvents = {
    onInput: (event: JSX.TargetedInputEvent<HTMLTextAreaElement>) => book.update(id, { text: event.currentTarget.value }),
    onKeyDown: composerKey, onPaste: pasteImages
  }

  async function leaveAccount() {
    setLeaving(true)
    try {
      if (canWrite && selected.current) await book.save(selected.current).catch(report)
      await signOut()
    } catch (error) { report(error) }
    finally { setLeaving(false) }
  }

  async function reloadSmartDesk() {
    closeSidebarMenu()
    try {
      if (canWrite && selected.current) await book.save(selected.current).catch(() => {})
      if ('caches' in window) {
        const names = await caches.keys()
        await Promise.all(names.map(name => caches.delete(name)))
      }
      if ('serviceWorker' in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations()
        await Promise.all(registrations.map(registration => registration.unregister()))
      }
    } catch { /* ignore cleanup errors before reloading */ }
    location.reload()
  }

  function renderChatRow(entry: ChatSummary, options: {
    folder: string | null
    draggable: boolean
    marker?: string
    rowNeedReply?: boolean
    rowLiveSplit?: boolean
  }) {
    const { folder, draggable, marker = '', rowNeedReply = false, rowLiveSplit = false } = options
    const modelLabel = shortModelLabel(entry.model ?? entry.actualModel)
    const active = isRunning(entry)
    const stalledMin = active ? stalledMinutes(entry, now) : null
    const action = liveAction(entry)
    const count = entry.liveStatus?.delegates ?? 0
    const delegate = count > 0 ? entry.liveStatus?.delegateItems?.find(run => run.status === 'running') : undefined
    const delegateAction = delegate && `⚙ ${delegate.summary?.trim() || delegate.title}`
    const status = (entry.approvals.length ? '⚠ Ожидает разрешения' : entry.liveStatus?.label ?? statusLabel(entry))
      + (entry.activeGoal ? ' · Цель активна' : '')
    const symbol = entry.approvals.length ? '⚠' : entry.liveStatus
      ? (entry.liveStatus.state === 'stopped' ? '☾' : '○')
      : entry.sleeping ? '☾' : processLabels[entry.processState] ? '◷' : '○'
    return <div key={entry.id} role="listitem" class={`chat-row${marker}${rowNeedReply ? ' chat-row--need-reply' : ''}${rowLiveSplit ? ' chat-row--live-split' : ''}`}
      onDragOver={draggable ? event => acceptDrag(event, folder, entry.id) : undefined}
      onDrop={draggable ? event => dropChat(event, folder, entry.id) : undefined}>
      {draggable && <span class="chat-row__handle" draggable title="Перетащить чат" aria-hidden="true"
        onDragStart={event => {
          if (!event.dataTransfer) return
          draggedChat.current = entry.id
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData('text/plain', entry.id)
          event.dataTransfer.setDragImage(event.currentTarget.parentElement!, 12, 16)
        }} onDragEnd={endDrag}>⋮⋮</span>}
      <button class={`chat-item${entry.id === id ? ' is-active' : ''}`}
          onContextMenu={event => {
            event.preventDefault()
            clearLongPress()
            setChatContextMenu({ chatId: entry.id, x: event.clientX, y: event.clientY })
          }}
          onPointerDown={event => {
            if (event.pointerType === 'mouse' || !event.isPrimary) return
            clearLongPress()
            const { pointerId, clientX: x, clientY: y } = event
            const timer = window.setTimeout(() => {
              longPress.current = null
              suppressClickRef.current = { chatId: entry.id, until: Date.now() + 800 }
              setChatContextMenu({ chatId: entry.id, x, y })
            }, 500)
            longPress.current = { timer, chatId: entry.id, pointerId, x, y }
          }}
          onPointerMove={event => {
            const activePress = longPress.current
            if (!activePress || activePress.pointerId !== event.pointerId) return
            if (Math.hypot(event.clientX - activePress.x, event.clientY - activePress.y) > 10) clearLongPress()
          }}
          onPointerUp={event => {
            if (longPress.current?.pointerId === event.pointerId) clearLongPress()
          }}
          onPointerCancel={event => {
            if (longPress.current?.pointerId === event.pointerId) clearLongPress()
          }}
          onClick={event => {
            const suppressed = suppressClickRef.current
            if (suppressed && suppressed.chatId === entry.id && Date.now() < suppressed.until) {
              suppressClickRef.current = null
              event.preventDefault()
              event.stopPropagation()
              return
            }
            select(entry.id)
          }}
          aria-current={entry.id === id ? 'page' : undefined}>
        <span class="chat-item__top">
          {active && <MiniProgress activity={{ ...(entry.progress ?? entry.liveStatus), action }} />}
          {stalledMin !== null && <span class="stalled-badge" title={`Без новых шагов ${stalledMin} мин · ${action}`} aria-label={`Ждёт ${stalledMin} мин`}>⚠ {stalledMin}м</span>}
          <DelegateBadge count={count} />
          {entry.unread_count > 0
            ? <span class="unread-badge" aria-label={`Непрочитанных: ${entry.unread_count}`}>{entry.unread_count}</span>
            : entry.manual_unread && <span class="unread-dot" aria-label="Помечено непрочитанным" title="Помечено непрочитанным" />}
          {entry.question_count > 0 && <span class="question-badge" aria-label={`Нужен ваш ответ: ${entry.question_count}`}>❓ {entry.question_count}</span>}
          {!active && entry.lastTurnIssue && <span class="issue-badge"
            title={entry.lastTurnIssue === 'uncertain' ? 'Спорная доставка — проверьте чат' : entry.lastTurnIssue === 'failed' ? 'Ошибка последнего хода' : 'Последний ход прерван'}
            aria-label={entry.lastTurnIssue === 'uncertain' ? 'Спорная доставка' : entry.lastTurnIssue === 'failed' ? 'Ошибка хода' : 'Ход прерван'}>⚠</span>}
          <span class="chat-item__title" title={entry.title}>{entry.title}</span>
        </span>
        <span class="chat-item__bottom">
          {!active && !count && <span class="chat-item__status" role="img" aria-label={status} title={status}>{symbol}</span>}
          <span class={`chat-item__preview${active ? ' chat-item__preview--running' : delegateAction ? ' chat-item__preview--delegate' : ''}`}
            title={active ? action : delegateAction}>
            {active ? action : delegateAction || entry.preview || 'История пока пуста'}
          </span>
          {modelLabel && <span class="chat-item__model" title={modelLabel}>{modelLabel}</span>}
          <time class="chat-item__time" dateTime={new Date(entry.updatedAt).toISOString()}>{chatTime(entry.updatedAt)}</time>
        </span>
      </button>
      <button type="button"
        class={`chat-row__copy${copiedChatId === entry.id ? ' is-copied' : ''}`}
        aria-label={`Копировать ссылку на чат ${entry.title}`}
        title="Копировать ссылку на чат"
        onClick={event => { event.stopPropagation(); copyChatLink(entry.id) }}>
        <Icon name={copiedChatId === entry.id ? 'check' : 'link'} size={13} />
      </button>
    </div>
  }

  return <>
    <div class="app-stage"><div class={`app-shell${sidebarCollapsed ? ' is-sidebar-collapsed' : ''}`}
      style={sidebarWidth ? { '--sidebar-resized-w': `${sidebarWidth}px` } : undefined}>
      {drawer && <button class="backdrop mobile-only" aria-label="Закрыть список чатов" onClick={closeDrawer}
        onTouchStart={onDrawerTouchStart} onTouchEnd={onDrawerTouchEnd} onTouchCancel={onDrawerTouchCancel} />}
      <aside class={`sidebar${drawer ? ' is-open' : ''}`} id="chat-sidebar" aria-label="Список чатов"
        onTouchStart={onDrawerTouchStart} onTouchEnd={onDrawerTouchEnd} onTouchCancel={onDrawerTouchCancel}>
        <div class="sidebar__header">
          <label class="search-field"><span class="search-field__icon"><Icon name="search" size={16} /></span>
            <input type="search" placeholder="Поиск по чатам…" aria-label="Поиск по чатам"
              value={search} onInput={event => setSearch(event.currentTarget.value)} />
          </label>
          <div class="sidebar__header-actions">
            {canWrite && <button class="icon-btn" aria-label="Новый чат" title="Новый чат" onClick={() => setDialog('new')}><Icon name="plus" /></button>}
            <button class="icon-btn" aria-label="Меню" title="Меню" aria-haspopup="dialog" aria-expanded={Boolean(sidebarMenu)}
              onClick={event => {
                const anchor = event.currentTarget
                setSidebarMenu(current => current === anchor ? null : anchor)
              }}><Icon name="menu" /></button>
            {sidebarMenu && <AnchoredPopover anchor={sidebarMenu} title="Меню" className="sidebar-menu-popover"
              close={() => setSidebarMenu(null)}>
              <div class="sidebar-account__card">
                <span class="sidebar-account__avatar" aria-hidden="true">{(account.displayName || 'U').slice(0, 1).toUpperCase()}</span>
                <div class="sidebar-account__identity">
                  <strong title={account.displayName}>{account.displayName}</strong>
                  <span class="account-role">{roleLabels[account.role]}</span>
                </div>
              </div>
              <div class="chat-actions-list sidebar-menu__list">
                {canWrite && <button onClick={() => {
                  closeSidebarMenu()
                  setWaveDialog('folders')
                  void refreshFolders().catch(report)
                }}><span class="menu-item__icon"><Icon name="folder" size={16} /></span><span>Новая папка</span></button>}
                {account.isAdmin && <button onClick={() => { closeSidebarMenu(); setUserManager(true) }}>
                  <span class="menu-item__icon"><Icon name="users" size={16} /></span><span>Пользователи</span></button>}
                <button onClick={() => { closeSidebarMenu(); setTtsSettings(true) }}>
                  <span class="menu-item__icon"><Icon name="volume" size={16} /></span><span>Озвучка (TTS)</span></button>
                {canWrite && <button onClick={() => {
                  closeSidebarMenu()
                  setWaveDialog('bulk')
                  void api.profiles().then(setProfiles).catch(report)
                }}><span class="menu-item__icon"><Icon name="layers" size={16} /></span><span>Массовая смена модели</span></button>}
                <div class="sidebar-menu__divider" role="separator" />
                <div class="sidebar-menu__section-label">Тема оформления</div>
                <div class="theme-switch" role="group" aria-label="Тема оформления">
                  {themes.map(([value, label]) => <button key={value} class={`theme-switch__btn${value === theme ? ' is-active' : ''}`}
                    aria-pressed={value === theme} onClick={() => setTheme(value)}>{label}</button>)}
                </div>
                <button onClick={() => {
                  const next = !filterBarHidden
                  setFilterBarHidden(next)
                  localStorage.setItem(filterBarHiddenKey, String(next))
                  if (next) setFilter('all')
                  closeSidebarMenu()
                }}><span class="menu-item__icon"><Icon name="filter" size={16} /></span><span>{filterBarHidden ? 'Показать фильтры чатов' : 'Скрыть фильтры чатов'}</span></button>
                {canWrite && <button aria-pressed={reorderMode} onClick={() => {
                  const next = !reorderMode
                  setReorderMode(next)
                  localStorage.setItem(reorderChatsKey, String(next))
                  closeSidebarMenu()
                }}><span class="menu-item__icon"><Icon name="swap" size={16} /></span><span>{reorderMode ? 'Выключить перетаскивание чатов' : 'Перетаскивание чатов'}</span></button>}
                {canWrite && <button aria-pressed={enterSends} onClick={() => {
                  const next = !enterSends
                  setEnterSends(next)
                  localStorage.setItem('cockpit.enterSends', String(next))
                  closeSidebarMenu()
                  toast(next ? 'Отправка по Enter включена' : 'Отправка по Ctrl+Enter (Enter — перенос строки)')
                }}><span class="menu-item__icon"><Icon name="send" size={16} /></span><span>{enterSends ? 'Отправка по Enter: вкл' : 'Отправка по Enter: выкл'}</span></button>}
                <button aria-pressed={soundEnabled} onClick={() => {
                  const next = !soundEnabled
                  setSoundEnabled(next)
                  localStorage.setItem(notifySoundKey, String(next))
                  if (next) playNotificationSound('message', { force: true })
                  closeSidebarMenu()
                  toast(next ? 'Звук уведомлений включён' : 'Звук уведомлений выключен')
                }}><span class="menu-item__icon"><Icon name="volume" size={16} /></span><span>{soundEnabled ? 'Звук уведомлений: вкл' : 'Звук уведомлений: выкл'}</span></button>
                <button onClick={() => { void reloadSmartDesk() }}>
                  <span class="menu-item__icon"><Icon name="refresh" size={16} /></span><span>Перезагрузить Smart Desk (сбросить кэш)</span></button>
                <div class="sidebar-menu__divider" role="separator" />
                <button disabled={leaving} onClick={() => { void leaveAccount() }}>
                  <span class="menu-item__icon"><Icon name="swap" size={16} /></span><span>Сменить аккаунт</span></button>
                <button class={!account.viaProxy ? 'menu-item--danger' : undefined} disabled={leaving} onClick={() => { void leaveAccount() }}>
                  <span class="menu-item__icon"><Icon name="logout" size={16} /></span><span>{account.viaProxy ? 'Войти' : 'Выйти'}</span></button>
                <button class="mobile-only" onClick={() => { setSidebarMenu(null); closeDrawer() }}>
                  <span class="menu-item__icon"><Icon name="close" size={16} /></span><span>Закрыть чаты</span></button>
              </div>
            </AnchoredPopover>}
          </div>
        </div>
        <div class="sidebar__controls">
          <div class="list-mode-switch" role="group" aria-label="Режим списка чатов">
            <button type="button" class={`list-mode-switch__btn${listMode === 'folders' ? ' is-active' : ''}`}
              aria-pressed={listMode === 'folders'}
              onClick={() => updateListMode('folders')}>Папки</button>
            <button type="button" class={`list-mode-switch__btn${listMode === 'smart' ? ' is-active' : ''}`}
              aria-pressed={listMode === 'smart'}
              onClick={() => updateListMode('smart')}>Умная</button>
          </div>
          {!filterBarHidden && <div class="filter-pills" role="tablist" aria-label="Фильтр чатов">
            {filters.map(([value, name]) => <button key={value} role="tab" aria-selected={value === filter}
              class={`filter-pill${value === filter ? ' is-active' : ''}`} onClick={() => setFilter(value)}>{name}</button>)}
          </div>}
        </div>
        <div class="chat-list" onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(undefined)
        }}>
          {listMode === 'smart' && smartSection ? <>
            {smartSection.groups.length > 0 && <div class="smart-chat-list" role="list" aria-label="Умная сортировка чатов">
              {smartSection.groups.map(tierGroup => <Fragment key={tierGroup.tier}>
                <div class={`smart-tier-divider smart-tier-divider--${tierGroup.tier}`} role="presentation">
                  <span class="smart-tier-divider__label">{tierGroup.label}</span>
                  <span class="smart-tier-divider__count">{tierGroup.entries.length}</span>
                </div>
                {tierGroup.entries.map(entry => renderChatRow(entry, {
                  folder: null,
                  draggable: false,
                  rowNeedReply: tierGroup.tier === 'need_reply'
                }))}
              </Fragment>)}
            </div>}
            {archivedEntries.length > 0 && (() => {
              const collapsed = collapsedGroups.archive ?? true
              return <section class="chat-group" key="archive" aria-label="Архив">
                <button class="chat-group__heading" aria-expanded={!collapsed}
                  onClick={() => toggleGroup('archive', collapsed)}>
                  <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                  <span class="chat-group__name">Архив</span><span class="chat-group__count">· {archivedEntries.length}</span>
                </button>
                {!collapsed && <div class="chat-group__list" role="list">
                  {archivedEntries.map(entry => renderChatRow(entry, { folder: null, draggable: false }))}
                </div>}
              </section>
            })()}
          </> : groups.filter(group => (!group.archive && !group.virtual) || group.entries.length).map(group => {
            const collapsed = group.key === 'unfiled' && folders.length === 0 ? false : (collapsedGroups[group.key] ?? group.archive)
            const headingTarget = !group.archive && !group.virtual && dropTarget?.folder === group.folder && !dropTarget.row
            const urgentLive = group.virtual && (group.needReplyCount ?? 0) > 0
            const unreadLive = group.virtual && (group.unreadCount ?? 0) > 0
            const needCount = group.needReplyCount ?? 0
            const unreadCount = group.unreadCount ?? 0
            const workingCount = group.workingCount ?? 0
            return <section class={`chat-group${group.virtual ? ' chat-group--live' : ''}${urgentLive ? ' is-urgent' : ''}`} key={group.key} aria-label={group.name}>
              <button class={`chat-group__heading${headingTarget ? ' is-drop-target' : ''}`} aria-expanded={!collapsed}
                onClick={() => toggleGroup(group.key, collapsed)}
                onDragOver={group.archive || group.virtual ? undefined : event => acceptDrag(event, group.folder)}
                onDrop={group.archive || group.virtual ? undefined : event => dropChat(event, group.folder)}>
                <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                {group.virtual && <span class="chat-group__live-dot" aria-hidden="true" />}
                <span class="chat-group__name">{group.name}</span><span class="chat-group__count">· {group.entries.length}</span>
                {urgentLive && <span class="chat-group__live-badge" title={`Нужен ответ: ${needCount}`} aria-label={`Нужен ответ: ${needCount}`}>❓ {needCount}</span>}
                {unreadLive && <span class="chat-group__unread-badge" title={`Непрочитанных чатов: ${unreadCount}`} aria-label={`Непрочитанных чатов: ${unreadCount}`}>{unreadCount}</span>}
              </button>
              {!collapsed && group.entries.length > 0 && <div class="chat-group__list" role="list">
                {group.entries.map((entry, entryIndex) => {
                  const draggable = reorderMode && canWrite && entry.owner && !group.archive && !group.virtual
                  const marker = !group.virtual && dropTarget?.row === entry.id ? dropTarget.after ? ' is-drop-after' : ' is-drop-before' : ''
                  const rowNeedReply = group.virtual && isNeedReplyChat(entry)
                  const splitBeforeUnread = group.virtual && needCount > 0 && unreadCount > 0 && entryIndex === needCount
                  const splitBeforeWorking = group.virtual && (needCount + unreadCount) > 0 && workingCount > 0 && entryIndex === needCount + unreadCount
                  return renderChatRow(entry, {
                    folder: group.folder,
                    draggable,
                    marker,
                    rowNeedReply,
                    rowLiveSplit: splitBeforeUnread || splitBeforeWorking
                  })
                })}
              </div>}
            </section>
          })}
          {!shown.length && <div class="chat-list-empty">{loading ? 'Загрузка…' : 'Чаты не найдены'}</div>}
        </div>
      </aside>

      {!sidebarCollapsed && <div class="sidebar-splitter desktop-only" role="separator" aria-label="Ширина списка чатов"
        aria-orientation="vertical" aria-valuemin={136} aria-valuemax={480} aria-valuenow={sidebarWidth ?? (innerWidth < 1200 ? 272 : 296)}
        aria-controls="chat-sidebar" tabIndex={0} onPointerDown={event => {
          if (event.button !== 0) return
          const width = document.getElementById('chat-sidebar')!.getBoundingClientRect().width
          drag.current = { x: event.clientX, width }
          event.currentTarget.setPointerCapture(event.pointerId)
        }} onPointerMove={event => {
          if (drag.current) resizeSidebar(drag.current.width + event.clientX - drag.current.x)
        }} onLostPointerCapture={() => { drag.current = undefined }} onKeyDown={event => {
          const value = document.getElementById('chat-sidebar')!.getBoundingClientRect().width
          const widths: Record<string, number> = { ArrowLeft: value - 10, ArrowRight: value + 10, Home: 136, End: 480 }
          if (widths[event.key] === undefined) return
          event.preventDefault()
          resizeSidebar(widths[event.key])
        }} />}
      <main class="main-area" aria-label="Активный чат">
        <header class="chat-header">
          <div class="chat-header__left">
            <button class="icon-btn mobile-only" aria-label="Назад к списку чатов" title="Список чатов"
              onClick={() => setDrawer(true)}><Icon name="back" /></button>
            <button class="icon-btn desktop-only sidebar-toggle" aria-controls="chat-sidebar" aria-expanded={!sidebarCollapsed}
              aria-label={sidebarToggleLabel} title={sidebarToggleLabel} onClick={() => {
                setSidebarCollapsedState(!sidebarCollapsed)
              }}><Icon name={sidebarCollapsed ? 'menu' : 'sidebar'} /></button>
            <h1 class="chat-header__title" title={chat && `${chat.title} · ${drivers[chat.driver]} · ${chat.profileLabel}`}>
              {chat?.title ?? 'Smart Desk'}
            </h1>
            {chat?.bridgeEnabled && <span class="bridge-badge" title="Двусторонняя синхронизация со старым Пультом">⇄ Синхр.</span>}
            {chat && running && (() => {
              const stalledMin = stalledMinutes(chat, now)
              const alive = probe?.state === 'active'
              const stalled = stalledMin !== null && !alive
              function renderChatRow(entry: ChatSummary, options: {
    folder: string | null
    draggable: boolean
    marker?: string
    rowNeedReply?: boolean
    rowLiveSplit?: boolean
  }) {
    const { folder, draggable, marker = '', rowNeedReply = false, rowLiveSplit = false } = options
    const modelLabel = shortModelLabel(entry.model ?? entry.actualModel)
    const active = isRunning(entry)
    const stalledMin = active ? stalledMinutes(entry, now) : null
    const action = liveAction(entry)
    const count = entry.liveStatus?.delegates ?? 0
    const delegate = count > 0 ? entry.liveStatus?.delegateItems?.find(run => run.status === 'running') : undefined
    const delegateAction = delegate && `⚙ ${delegate.summary?.trim() || delegate.title}`
    const status = (entry.approvals.length ? '⚠ Ожидает разрешения' : entry.liveStatus?.label ?? statusLabel(entry))
      + (entry.activeGoal ? ' · Цель активна' : '')
    const symbol = entry.approvals.length ? '⚠' : entry.liveStatus
      ? (entry.liveStatus.state === 'stopped' ? '☾' : '○')
      : entry.sleeping ? '☾' : processLabels[entry.processState] ? '◷' : '○'
    return <div key={entry.id} role="listitem" class={`chat-row${marker}${rowNeedReply ? ' chat-row--need-reply' : ''}${rowLiveSplit ? ' chat-row--live-split' : ''}`}
      onDragOver={draggable ? event => acceptDrag(event, folder, entry.id) : undefined}
      onDrop={draggable ? event => dropChat(event, folder, entry.id) : undefined}>
      {draggable && <span class="chat-row__handle" draggable title="Перетащить чат" aria-hidden="true"
        onDragStart={event => {
          if (!event.dataTransfer) return
          draggedChat.current = entry.id
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData('text/plain', entry.id)
          event.dataTransfer.setDragImage(event.currentTarget.parentElement!, 12, 16)
        }} onDragEnd={endDrag}>⋮⋮</span>}
      <button class={`chat-item${entry.id === id ? ' is-active' : ''}`}
          onContextMenu={event => {
            event.preventDefault()
            clearLongPress()
            setChatContextMenu({ chatId: entry.id, x: event.clientX, y: event.clientY })
          }}
          onPointerDown={event => {
            if (event.pointerType === 'mouse' || !event.isPrimary) return
            clearLongPress()
            const { pointerId, clientX: x, clientY: y } = event
            const timer = window.setTimeout(() => {
              longPress.current = null
              suppressClickRef.current = { chatId: entry.id, until: Date.now() + 800 }
              setChatContextMenu({ chatId: entry.id, x, y })
            }, 500)
            longPress.current = { timer, chatId: entry.id, pointerId, x, y }
          }}
          onPointerMove={event => {
            const activePress = longPress.current
            if (!activePress || activePress.pointerId !== event.pointerId) return
            if (Math.hypot(event.clientX - activePress.x, event.clientY - activePress.y) > 10) clearLongPress()
          }}
          onPointerUp={event => {
            if (longPress.current?.pointerId === event.pointerId) clearLongPress()
          }}
          onPointerCancel={event => {
            if (longPress.current?.pointerId === event.pointerId) clearLongPress()
          }}
          onClick={event => {
            const suppressed = suppressClickRef.current
            if (suppressed && suppressed.chatId === entry.id && Date.now() < suppressed.until) {
              suppressClickRef.current = null
              event.preventDefault()
              event.stopPropagation()
              return
            }
            select(entry.id)
          }}
          aria-current={entry.id === id ? 'page' : undefined}>
        <span class="chat-item__top">
          {active && <MiniProgress activity={{ ...(entry.progress ?? entry.liveStatus), action }} />}
          {stalledMin !== null && <span class="stalled-badge" title={`Без новых шагов ${stalledMin} мин · ${action}`} aria-label={`Ждёт ${stalledMin} мин`}>⚠ {stalledMin}м</span>}
          <DelegateBadge count={count} />
          {entry.unread_count > 0
            ? <span class="unread-badge" aria-label={`Непрочитанных: ${entry.unread_count}`}>{entry.unread_count}</span>
            : entry.manual_unread && <span class="unread-dot" aria-label="Помечено непрочитанным" title="Помечено непрочитанным" />}
          {entry.question_count > 0 && <span class="question-badge" aria-label={`Нужен ваш ответ: ${entry.question_count}`}>❓ {entry.question_count}</span>}
          {!active && entry.lastTurnIssue && <span class="issue-badge"
            title={entry.lastTurnIssue === 'uncertain' ? 'Спорная доставка — проверьте чат' : entry.lastTurnIssue === 'failed' ? 'Ошибка последнего хода' : 'Последний ход прерван'}
            aria-label={entry.lastTurnIssue === 'uncertain' ? 'Спорная доставка' : entry.lastTurnIssue === 'failed' ? 'Ошибка хода' : 'Ход прерван'}>⚠</span>}
          <span class="chat-item__title" title={entry.title}>{entry.title}</span>
        </span>
        <span class="chat-item__bottom">
          {!active && !count && <span class="chat-item__status" role="img" aria-label={status} title={status}>{symbol}</span>}
          <span class={`chat-item__preview${active ? ' chat-item__preview--running' : delegateAction ? ' chat-item__preview--delegate' : ''}`}
            title={active ? action : delegateAction}>
            {active ? action : delegateAction || entry.preview || 'История пока пуста'}
          </span>
          {modelLabel && <span class="chat-item__model" title={modelLabel}>{modelLabel}</span>}
          <time class="chat-item__time" dateTime={new Date(entry.updatedAt).toISOString()}>{chatTime(entry.updatedAt)}</time>
        </span>
      </button>
      <button type="button"
        class={`chat-row__copy${copiedChatId === entry.id ? ' is-copied' : ''}`}
        aria-label={`Копировать ссылку на чат ${entry.title}`}
        title="Копировать ссылку на чат"
        onClick={event => { event.stopPropagation(); copyChatLink(entry.id) }}>
        <Icon name={copiedChatId === entry.id ? 'check' : 'link'} size={13} />
      </button>
    </div>
  }

  return <>
                <span class={`live-badge${stalled ? ' live-badge--stalled' : ''}`}
                  title={stalled
                    ? `Без новых шагов ${stalledMin} мин · ${liveAction(chat)}`
                    : alive && (probe?.outputLine || probe?.leafCommand)
                      ? `Процесс идёт · ${probe.outputLine || probe.leafCommand}`
                      : liveAction(chat)}>
                  {stalled ? <span aria-hidden="true">⚠</span> : <span class="pulse-dot" aria-hidden="true" />}
                  <span class="live-badge__label">{stalled ? `Ждёт ${stalledMin}м` : alive && stalledMin !== null ? 'Процесс идёт' : 'Работает'}</span>
                </span>
                {stalled && canWrite && progress && <button type="button" class="stalled-reset-btn"
                  title="Остановить застрявший ход и продолжить очередь"
                  onClick={() => { void api.stop(id, progress.ticket).catch(report) }}>Сбросить</button>}
              </>
            })()}
            {chat?.activeGoal && <button class="goal-chip" onClick={() => setPanel('goal')}>Цель активна</button>}
          </div>
          {chat && unreadCount > 0 && <div class="chat-header__navigation">
            <button class="text-btn" onClick={() => { void markSeen(id).catch(report) }}>Прочитано ({unreadCount})</button>
          </div>}
          <div class="chat-header__actions">
            {chat && <button type="button" class={`copy-link-btn${linkCopied ? ' is-copied' : ''}`}
              aria-label="Копировать ссылку на чат" title="Копировать ссылку на чат" onClick={() => copyLink()}>
              <Icon name={linkCopied ? 'check' : 'link'} size={15} />
              <span class="copy-link-btn__label">{linkCopied ? 'Скопировано' : 'Ссылка'}</span>
            </button>}
            {canWrite && chat && <button class="icon-btn chat-menu-trigger" aria-label="Управление чатом"
              aria-haspopup="dialog" aria-expanded={Boolean(chatMenu)} title={chat.routerLocked ? 'Управление чатом · маршрут закреплён' : 'Управление чатом'}
              onClick={event => toggleChatMenu(event.currentTarget)}>
              <Icon name="more" />{chat.routerLocked && <span class="route-badge"><Icon name="lock" size={12} /></span>}
            </button>}
            {chat && <button ref={panelTrigger} type="button" class={delegateCount ? 'delegate-badge-trigger' : 'icon-btn'}
              aria-expanded={panel === 'delegates'} aria-label={delegateLabel(delegateCount)} title={delegateLabel(delegateCount)}
              onClick={() => setPanel('delegates')}>
              {delegateCount ? <DelegateBadge count={delegateCount} /> : <DelegateGear />}
            </button>}
          </div>
        </header>
        {canWrite && bridgeFailure?.sessionId === id && <div class="status-banners">
          <div class="banner banner--offline" role="status">Не удалось подтвердить доставку через мост
            <button class="text-btn" onClick={() => { void retry(bridgeFailure).catch(report) }}>Повторить</button>
          </div>
        </div>}
        {offline && <div class="status-banners"><div class="banner banner--offline" role="status">◷ Восстанавливаем соединение</div></div>}

        <div class="feed-window"><section ref={feed} class="feed" aria-label="Лента сообщений" tabIndex={0}
          onMouseUp={updateSelectionQuote} onScroll={() => { feedScrolled(); updateSelectionQuote() }} onWheel={event => {
            if (event.deltaY > 0 && atHistoryEnd()) releaseUnreadLanding()
          }} onKeyDown={event => {
            if (['End', 'PageDown', 'ArrowDown'].includes(event.key) && atHistoryEnd()) releaseUnreadLanding()
          }} onTouchStart={event => {
          const first = event.touches[0]
          if (!first) {
            touch.current = undefined
            return
          }
          const rawTarget = event.target as Node | null
          const element = rawTarget instanceof Element ? rawTarget : rawTarget?.parentElement ?? null
          touch.current = {
            x: first.clientX,
            y: first.clientY,
            inHorizontalScroll: isInsideHorizontalScrollable(element),
          }
        }} onTouchEnd={event => {
          updateSelectionQuote()
          const start = touch.current
          touch.current = undefined
          const end = event.changedTouches[0]
          if (!start || !end) return
          if (start.y - end.clientY > 24 && atHistoryEnd()) releaseUnreadLanding()
          const swipeAction = getFeedSwipeOpenAction(
            start,
            { x: end.clientX, y: end.clientY },
            innerWidth,
            drawer,
            sidebarCollapsed,
            start.inHorizontalScroll,
          )
          if (swipeAction === 'open-drawer') setDrawer(true)
          else if (swipeAction === 'expand-sidebar') setSidebarCollapsedState(false)
        }} onTouchCancel={() => {
          touch.current = undefined
        }}>
          <div class="feed__inner">
            {feedState === 'cached-offline' && <div class="cache-banner" role="status">
              <span class="cache-banner__text">◷ Нет связи · показано из кэша</span>
              <button type="button" class="banner__btn cache-banner__btn" onClick={() => {
                void refreshList().catch(report)
                void retryHistory()
              }}>Обновить</button>
            </div>}
            {chat && processLabels[chat.processState] && <div class="process-note" role="status">{processLabels[chat.processState]}</div>}
            {chat?.approvals.map(approval => <div key={approval.requestId} class="approval-card" role="group" aria-label="Запрос разрешения">
              <strong>⚠ Требуется разрешение</strong>
              <pre>{approval.action}</pre>
              {canWrite && <div class="approval-actions">
                <button class="btn-primary" onClick={() => { void api.approval(id, approval.requestId, 'allow').catch(report) }}>Разрешить</button>
                <button class="btn-secondary" onClick={() => { void api.approval(id, approval.requestId, 'deny').catch(report) }}>Отклонить</button>
              </div>}
            </div>)}
            {page.cursor && <button type="button" class="text-btn feed-nav" disabled={paging === 'older'}
              aria-busy={paging === 'older' || undefined} onClick={loadOlder}>
              {paging === 'older' ? 'Загрузка…' : 'Загрузить предыдущие'}
            </button>}
            {visibleMessages.map((entry, index) => {
              const day = date(entry.createdAt)
              return <Fragment key={entry.id}>
                {(!index || date(visibleMessages[index - 1].createdAt) !== day) && <div class="day-divider"><span>{day}</span></div>}
                {index === dividerIndex && <div class="unread-divider" role="separator" aria-label="Новые сообщения"
                  title={`Непрочитанных при открытии: ${sessionDivider!.count}`}>Новые сообщения</div>}
                <Message entry={entry} {...actions} read={entry.seq > 0 && entry.seq <= currentSeenSeq}
                  speaking={tts.player?.id === entry.id} speak={() => readFromMessage(entry.id)}
                  expanded={expandedMessages.has(entry.id)} toggleExpanded={() => {
                  setExpandedMessages(current => {
                    const next = new Set(current)
                    if (next.has(entry.id)) next.delete(entry.id)
                    else next.add(entry.id)
                    return next
                  })
                }} />
              </Fragment>
            })}
            {delta && <article class="msg msg--assistant msg--streaming"><div class="msg__bubble"><div class="msg__text"><p>{delta}</p></div></div></article>}
            {page.nextCursor && <button type="button" class="text-btn feed-nav" disabled={paging === 'newer'}
              aria-busy={paging === 'newer' || undefined} onClick={() => {
                if (pagingRef.current === 'newer') return
                void pageAround({ after: page.nextCursor! }, 'newer').catch(report)
              }}>
              {paging === 'newer' ? 'Загрузка…' : 'Загрузить следующие'}
            </button>}
            {!delta && !visibleMessages.length && (feedState === 'empty-offline'
              ? <div class="empty-feed empty-feed--offline" role="status">
                  <span class="empty-feed__icon empty-feed__icon--offline" aria-hidden="true">⚠</span>
                  <h2 class="empty-feed__title">Нет связи с сервером</h2>
                  <p class="empty-feed__desc">Не удалось загрузить историю чата. Проверьте подключение и попробуйте снова.</p>
                  <button type="button" class="btn-primary empty-feed__retry" onClick={() => {
                    void refreshList().catch(report)
                    void retryHistory()
                  }}>Повторить</button>
                </div>
              : <div class="empty-feed">
                  <span class="empty-feed__icon"><Icon name="bubble" size={25} /></span>
                  <h2 class="empty-feed__title">{loading ? 'Загрузка…' : chat ? 'Пустая лента чата' : (canWrite ? 'Выберите или создайте чат' : 'Выберите чат')}</h2>
                  {canWrite && !loading && chat && <p class="empty-feed__desc">{chat.images ? 'Напишите задачу или прикрепите изображение.' : 'Напишите задачу.'}</p>}
                  {canWrite && !loading && !chat && <button class="btn-primary" onClick={() => setDialog('new')}>Новый чат</button>}
                </div>)}
          </div>
        </section>
        {selectionQuote?.chatId === id && createPortal(<button ref={quoteButton} class="selection-quote" type="button"
          onMouseDown={event => event.preventDefault()} onClick={insertSelectionQuote}>❝ Цитировать</button>, document.body)}
        {chat && <div class="feed-jumps" role="group" aria-label="Навигация и озвучка">
          <button type="button" class="icon-btn feed-chats-btn"
            aria-label="Открыть список чатов" title="Список чатов"
            aria-expanded={innerWidth < 720 ? drawer : !sidebarCollapsed}
            onClick={() => {
              if (innerWidth < 720) setDrawer(true)
              else setSidebarCollapsedState(false)
            }}>
            <Icon name="back" />
          </button>
          <button type="button"
            class={`icon-btn feed-speak-btn${tts.player || tts.listening ? ' is-active' : ''}${tts.listening && !tts.player ? ' is-waiting' : ''}`}
            aria-label={tts.player || tts.listening ? 'Остановить озвучку' : 'Озвучить с текущего места и ждать новых'}
            title={tts.listening && !tts.player ? 'Ждёт новых сообщений · нажмите, чтобы остановить' : tts.player ? 'Остановить озвучку' : 'Озвучить с текущего места вниз'}
            aria-pressed={Boolean(tts.player || tts.listening)} onClick={readFromViewport}>
            {tts.player || tts.listening ? '⏹' : '🔊'}
          </button>
          {(page.messages.length > 0 || chat.question_count > 0) && (['up', 'down'] as const).map(direction => {
            const label = jumpMode === 'questions'
              ? (direction === 'up' ? 'Предыдущий вопрос' : 'Следующий вопрос')
              : (direction === 'up' ? 'Предыдущее моё сообщение' : 'Следующее моё сообщение')
            return <button key={direction} class="icon-btn" aria-label={label} title={label}
              onClick={() => { void navigateMessages(direction).catch(report) }}>{direction === 'up' ? '↑' : '↓'}</button>
          })}
          {chat.question_count > 0 && <button class="icon-btn question-toggle" aria-pressed={jumpMode === 'questions'}
            aria-label={`Вопросы агента: ${chat.question_count}`} title="Навигация по вопросам агента"
            onClick={() => {
              jumpAnchor.current = undefined
              navigationRequest.current++
              setJumpMode(jumpMode === 'mine' ? 'questions' : 'mine')
            }}>❓ {chat.question_count}</button>}
        </div>}
        {chat && (awayFromBottom || page.nextCursor || (holdingUnread && atBottom)) && <button class="btn-secondary jump-bottom" type="button"
          data-progress={pillPct} data-below={belowCount} title="Перейти к концу истории"
          style={{ '--jump-clip': `${100 - pillPct}%` }}
          onClick={() => { void jumpBottom().catch(report) }}>
          <span>{pillText}</span>
          <span class="jump-bottom__fill" aria-hidden="true">{pillText}</span>
        </button>}
        </div>

        {activeQueue?.items.length
          ? canWrite && <WaitingQueue key={id} value={activeQueue}
            controls={{ id, refresh: () => refreshQueue(id), report }} />
          : syncedQueue?.length ? <WaitingQueue key={id + ':sync'} value={{
            paused: chat?.liveStatus?.queuePaused === true,
            items: syncedQueue.map(({ id: ticket, text }) => ({
              ticket, text, urgent: false, editable: false, hasAttachments: false
            }))
          }} /> : null}
        {activity && <ProgressBar key={`${progress?.ticket ?? id}:${activity.startedAt ?? ''}`} activity={activity} now={now} probe={probe}
          stop={canWrite && progress ? () => { void api.stop(id, progress.ticket).catch(report) } : undefined} />}
        <TtsPlayer tts={tts} />
        {canWrite ? <footer class="composer-wrap"><div class="composer">
          {id && book.conflicted(id) && <div class="banner banner--offline" role="status">
            Черновик изменён на другом устройстве.
            <button class="text-btn" onClick={() => { void book.resolve(id, true).catch(report) }}>Сохранить мой</button>
            <button class="text-btn" onClick={() => { void book.resolve(id, false).catch(report) }}>Открыть сохранённый</button>
          </div>}
          {draft.quote && <div class="composer-quote"><span class="composer-quote__bar" />
            <div class="composer-quote__body"><span class="composer-quote__author">Ответ на сообщение</span>
              <span class="composer-quote__text">{draft.quote.text}</span></div>
            <button class="icon-btn icon-btn--xs" aria-label="Убрать цитату" title="Убрать цитату"
              onClick={() => book.update(id, { quote: null })}><Icon name="close" size={14} /></button>
          </div>}
          {(draft.attachments.length > 0 || filePreview?.chatId === id) && <div class="composer-attach">
            {filePreview?.chatId === id && <div class="composer-attach__item">
              {filePreview.url && <img src={filePreview.url} alt="Загружаемое изображение" />}
              <span class="composer-attach__name">{filePreview.name} · Загружаем</span>
            </div>}
            {draft.attachments.map(attachment => {
              const info = attachmentInfo[attachment]
              const isImage = isImageAttachment(attachment, info)
              const src = imageUrl(attachment)
              const label = info?.name || (isImage ? 'Изображение' : fileLabel(attachment, info))
              return <div key={attachment} class={`composer-attach__item${isImage ? ' composer-attach__item--image' : ''}`}>
                {isImage ? <button type="button" class="composer-attach__preview" aria-label="Открыть изображение" title="Открыть изображение"
                  onClick={() => setImage({ src, alt: info?.name || 'Изображение', downloadUrl: src })}>
                  <img src={src} alt="Прикреплённое изображение" />
                  <span class="composer-attach__info">
                    <span class="composer-attach__name">{label}</span>
                    <span class="composer-attach__meta">Готово к отправке</span>
                  </span>
                </button> : <div class="composer-attach__info">
                  <span class="composer-attach__name">{fileLabel(attachment, info)}</span>
                  <span class="composer-attach__meta">Готово к отправке</span>
                </div>}
                <button type="button" class="icon-btn icon-btn--xs" aria-label="Удалить вложение" title="Удалить вложение"
                  onClick={event => {
                    event.stopPropagation()
                    book.update(id, { attachments: draft.attachments.filter(value => value !== attachment) })
                  }}><Icon name="close" size={14} /></button>
              </div>
            })}
          </div>}
          {chat && <div class="composer__input-row">
            <textarea ref={input} class="composer__textarea" rows={1} placeholder="Написать сообщение агенту…"
              aria-label="Текст сообщения" value={draft.text} maxLength={100000}
              {...composerEvents} />
            {draft.text.length > 0 && <button class="icon-btn composer__clear" aria-label="Очистить текст" title="Очистить текст"
              onClick={() => {
                book.update(id, { text: '' })
                input.current?.focus()
                void book.save(id).catch(report)
              }}><Icon name="close" size={14} /></button>}
            <button class="icon-btn composer__expand" aria-label="Развернуть редактор" title="Развернуть редактор"
              onClick={() => setWaveDialog('editor')}>⤢</button>
          </div>}
          <div class="composer__toolbar">
            <div class="composer__toolbar-left">
              <button ref={chatsTrigger} class="thumb-chats-btn mobile-only" aria-label="Открыть список чатов"
                aria-expanded={drawer} onClick={() => setDrawer(!drawer)}><Icon name="menu" size={16} /><span class="thumb-chats-btn__label">Чаты</span></button>
              {chat && <button class="icon-btn" aria-label="Прикрепить файл" title="Прикрепить файл"
                disabled={Boolean(filePreview) || draft.attachments.length >= 20} onClick={() => picker.current?.click()}>📎</button>}
              <input ref={picker} type="file" multiple hidden
                onChange={event => {
                  const files = Array.from(event.currentTarget.files ?? [])
                  event.currentTarget.value = ''
                  void upload(files).catch(report)
                }} />
              <button class="context-ring-btn" aria-haspopup="dialog" aria-expanded={context}
                aria-label="Заполненность контекста" title="Заполненность контекста" onClick={() => setContext(!context)}>
                <svg class="context-ring" viewBox="0 0 28 28" width="24" height="24" aria-hidden="true">
                  <circle class="context-ring__track" cx="14" cy="14" r="10.5" />
                  <circle class="context-ring__fill" cx="14" cy="14" r="10.5" stroke-dasharray="65.97"
                    stroke-dashoffset={65.97 * (1 - (pct ?? 0) / 100)} />
                </svg><span class="context-ring__pct">{pct === null ? '—' : `${pct}%`}</span>
              </button>
            </div>
            {chat && <div class="composer__toolbar-right">
              <button class="model-pill" aria-haspopup="dialog" aria-expanded={dialog === 'model'}
                title={modelTitle} onClick={() => {
                  setCarryContext(true)
                  setModelDriver('all')
                  setDialog('model')
                }}>
                <span class="model-pill__dot" /><span class="model-pill__text">{model ?? drivers[chat.driver]}
                  {chat.effort && ` · ${chat.effort}`}</span><Icon name="down" size={14} />
                {modelQuotas.length > 0 && <span class="model-pill__quotas" aria-hidden="true">
                  {modelQuotas.map(({ label, remaining }) => <span class="model-pill__quota" key={label}>
                    <span class="model-pill__quota-fill" style={{ width: `${remaining}%`,
                      background: `var(--status-${remaining > 40 ? 'ok' : remaining >= 15 ? 'warn' : 'err'})` }} />
                  </span>)}
                </span>}
              </button>
              {urgentButton}
              <button class="send-btn" aria-label="Отправить сообщение" title={sendTitle} disabled={sendDisabled}
                onClick={() => { void send().catch(report) }}><Icon name="send" /></button>
            </div>}
          </div>
        </div></footer> : <footer class="read-only-bar">
          <button ref={chatsTrigger} class="thumb-chats-btn mobile-only" aria-label="Открыть список чатов"
            aria-expanded={drawer} onClick={() => setDrawer(!drawer)}><Icon name="menu" />Чаты</button>
          <span>Режим только просмотра</span>
        </footer>}
      </main>

      {panel && chat && <>
        <button class="backdrop backdrop--panel" aria-label="Закрыть детали" onClick={closePanel} />
        <aside class="details-panel" aria-label="Детали чата">
          <div class="sheet-handle mobile-only" aria-hidden="true"><span /></div>
          <div class="details-panel__header"><div class="panel-tabs" role="tablist" aria-label="Разделы панели">
            {tabs.map(([value, label]) => <button key={value} role="tab" aria-selected={panel === value}
              class={`panel-tab${panel === value ? ' is-active' : ''}`} onClick={() => setPanel(value)}>{label}</button>)}
          </div><button class="icon-btn icon-btn--sm" aria-label="Закрыть панель деталей" title="Закрыть (Esc)"
            onClick={closePanel}><Icon name="close" /></button></div>
          <div class="details-panel__body">
            {panel === 'delegates' && (delegates.length
              ? delegates.map(run => <DelegateCard key={run.id} run={run} driver={chat.driver} now={now} jump={actions.jump} />)
              : <div class="detail-card">Делегатов пока нет</div>)}
            {panel === 'goal' && !canWrite && <div class="detail-card">{goal?.text ?? 'Цель не задана'}</div>}
            {panel === 'goal' && canWrite && <form class="detail-card stage1-form goal-form" onSubmit={event => {
              event.preventDefault(); void setCurrentGoal(goalText, goal?.status === 'paused' && chat.canPauseGoal ? 'paused' : 'active').catch(report)
            }}>
              <span class="field-label">/goal {goal && `· ${goalStatuses[goal.status]}`}</span>
              <textarea aria-label="Текст цели" rows={4} maxLength={3000} value={goalText}
                onInput={event => setGoalText(event.currentTarget.value)} placeholder="Сформулируйте цель чата" />
              <button class="btn-primary" disabled={!goalText.trim()}>Сохранить цель</button>
              {goal && <>
                {chat.canPauseGoal && ['active', 'paused'].includes(goal.status) && <button type="button" class="btn-secondary" onClick={() => {
                  void goalAction(goal.status === 'active' ? 'pause' : 'resume').catch(report)
                }}>{goal.status === 'active' ? 'Поставить на паузу' : 'Возобновить'}</button>}
                <button type="button" class="text-btn" onClick={() => { void goalAction('clear').catch(report) }}>Снять цель</button>
              </>}
            </form>}
            {panel === 'session' && <div class="detail-card">
              <p>{statusLabel(chat)}</p><p>{chat.profileLabel}</p>
              <p>{chat.actualModel ?? 'Модель по умолчанию CLI'}</p>
            </div>}
          </div>
        </aside>
      </>}
    </div></div>

    {userManager && account.isAdmin && <UserManager chats={chats} close={() => setUserManager(false)} />}
    {ttsSettings && <TtsSettings tts={tts} isAdmin={account.isAdmin} close={() => setTtsSettings(false)} />}
    {chatMenu && chat && <ChatControls key={id} anchor={chatMenu} chat={chat} folders={folders}
      close={() => setChatMenu(null)} changed={refreshList} copy={copy}
      compact={() => api.send(id, { clientMessageId: crypto.randomUUID(), text: '/compact', attachments: [] })}
      resumeQueue={activeQueue?.paused && !activeQueue.items.length ? async () => {
        await api.pauseQueue(id, false)
        await refreshQueue(id)
      } : undefined}
      openSchedule={() => { setScheduleMenu(chatMenu); setChatMenu(null) }}
      restarted={() => toast('Процесс будет запущен заново при обработке очереди')} report={report} />}
    {scheduleMenu && chat && <ScheduleControls key={id} anchor={scheduleMenu} close={() => setScheduleMenu(null)}
      items={scheduledItems} schedule={scheduleDraft} disabled={sendDisabled} report={report}
      cancel={async item => { await api.cancelSchedule(id, item); await refreshScheduled(id) }} />}
    {waveDialog === 'bulk' && <BulkModels chats={chats} profiles={profiles} close={() => setWaveDialog(null)} report={report}
      done={async result => {
        await refreshList()
        setWaveDialog(null)
        toast(`Переключено: ${result.switched} · Замков пропущено: ${result.skippedLocked}`)
      }} />}
    {waveDialog === 'folders' && <FolderControls folders={folders} close={() => setWaveDialog(null)} report={report}
      reload={() => Promise.all([refreshFolders(), refreshList()])} />}
    {waveDialog === 'editor' && chat && <Modal title="Редактор сообщения" full close={() => setWaveDialog(null)}>
      <div class="wave-editor">
        <textarea autoFocus aria-label="Текст в полноэкранном редакторе" value={draft.text} maxLength={100000}
          {...composerEvents} />
        <div class="wave-actions wave-editor__actions">
          {(draft.attachments.length > 0 || filePreview) && <span>Вложения ({draft.attachments.length})</span>}
          {urgentButton}
          <button class="btn-primary" title={sendTitle} disabled={sendDisabled}
            onClick={() => { void send().catch(report) }}>Отправить сообщение</button>
        </div>
      </div>
    </Modal>}

    {context && <div class="popover context-popover" role="dialog" aria-label="Информация о контексте">
      <div class="popover__header"><span class="popover__title">Контекст сеанса</span>
        <button class="icon-btn icon-btn--xs" aria-label="Закрыть контекст" title="Закрыть" onClick={() => setContext(false)}><Icon name="close" /></button>
      </div>
      <div class="popover__body">
        {chat?.usage ? <><div>{chat.usage.used.toLocaleString('ru')} токенов
          {chat.usage.limit ? ` / ${chat.usage.limit.toLocaleString('ru')} · ${pct}%` : ' · Лимит неизвестен'}</div>
          <div>Источник {drivers[chat.driver]} · {time(chat.usage.updatedAt)}</div></> : 'Нет данных телеметрии'}
        {chat && canWrite && <div style={{ display: 'flex', gap: '6px', marginTop: '10px', flexWrap: 'wrap' }}>
          <button type="button" class="btn-secondary" onClick={() => {
            setContext(false)
            void api.send(id, { clientMessageId: crypto.randomUUID(), text: '/compact', attachments: [] })
              .then(() => { toast('Команда /compact отправлена'); void refreshList() }).catch(report)
          }}>Сжать контекст (/compact)</button>
          <button type="button" class="btn-secondary" onClick={() => {
            setContext(false)
            void api.send(id, { clientMessageId: crypto.randomUUID(), text: '/clear', attachments: [] })
              .then(() => { toast('Команда /clear отправлена'); void refreshList() }).catch(report)
          }}>Новый сеанс (/clear)</button>
        </div>}
      </div>
    </div>}

    {dialog && <Modal title={dialog === 'new' ? 'Новый чат' : 'Модель, усилие и аккаунт'}
      close={() => setDialog(null)} sheet className={dialog === 'model' ? 'model-dialog model-picker' : 'model-dialog'}
      header={dialog === 'model' ? <div class="model-dialog__filters" role="group" aria-label="Движок модели">
        {[['all', 'Все'], ...Object.entries(drivers).filter(([driver]) => driver !== 'openai-compat' ||
          availableDrivers.some(([available]) => available === driver))].map(([driver, label]) =>
          <button key={driver} class={`segmented__btn${modelDriver === driver ? ' is-active' : ''}`}
            aria-pressed={modelDriver === driver} onClick={() => {
              setModelDriver(driver)
              if (modelList.current) modelList.current.scrollTop = 0
            }}>{label}</button>)}
      </div> : undefined}>
        {dialog === 'model' && <div class="model-dialog__controls" role="region" aria-label="Сортировка и фильтры аккаунтов">
          <div class="model-dialog__sort segmented" role="group" aria-label="Сортировка аккаунтов">
            {modelSortOptions.map(([mode, label]) => <button key={mode} type="button"
              class={`segmented__btn${modelMenuPrefs.sort === mode ? ' is-active' : ''}`}
              aria-pressed={modelMenuPrefs.sort === mode}
              onClick={() => updateModelMenuPrefs({ sort: mode })}>{label}</button>)}
          </div>
          <div class="model-dialog__ownership" role="group" aria-label="Фильтр аккаунтов">
            <label class="model-dialog__check">
              <input type="checkbox" checked={modelMenuPrefs.showPersonal}
                onChange={event => updateModelMenuPrefs({ showPersonal: event.currentTarget.checked })} />
              <span>Личные</span>
            </label>
            <label class="model-dialog__check">
              <input type="checkbox" checked={modelMenuPrefs.showPurchased}
                onChange={event => updateModelMenuPrefs({ showPurchased: event.currentTarget.checked })} />
              <span>Покупные</span>
            </label>
          </div>
        </div>}
        <div class="model-dialog__groups" ref={modelList}>
          {dialog === 'new' ? <form class="stage1-form" onSubmit={event => {
            event.preventDefault()
            void api.create(title, newProfile).then(created => {
              setChats(all => {
                const next = [created, ...all.filter(entry => entry.id !== created.id)]
                prevChatsRef.current = next
                return next
              })
              if (collapsedGroups.unfiled) toggleGroup('unfiled', true)
              setTitle(''); setDialog(null); setFilter('all'); setSearch(''); select(created.id)
            }).catch(report)
          }}>
            <input autoFocus aria-label="Название чата" placeholder="Название чата" value={title} required maxLength={160}
              onInput={event => setTitle(event.currentTarget.value)} />
            <select aria-label="Профиль чата" value={newProfile} onChange={event => setNewProfile(event.currentTarget.value)}>
              {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
            </select>
            <button class="btn-primary" disabled={!title.trim()}>Создать</button>
          </form> : (() => {
            const groups = availableDrivers
              .filter(([driver]) => modelDriver === 'all' || driver === modelDriver)
              .map(([driver, label]) => ({
                driver,
                label,
                accounts: prepareModelMenuProfiles(profiles.filter(profile => profile.driver === driver), modelMenuPrefs)
              }))
              .filter(group => group.accounts.length > 0)
            return <>
              {modelDriver !== 'all' && !availableDrivers.some(([driver]) => driver === modelDriver) &&
                <p class="quota-empty">Нет профилей у этого провайдера</p>}
              {(modelDriver === 'all' || availableDrivers.some(([driver]) => driver === modelDriver)) && groups.length === 0 &&
                <p class="quota-empty">Нет подходящих аккаунтов по выбранным фильтрам</p>}
              {groups.map(({ driver, label, accounts }) => <section key={driver} class="driver-group">
                {modelDriver === 'all' && <h3 class="field-label">{label}</h3>}
                {accounts.map(profile => <div key={profile.id} class={`account-panel${profile.driver === 'agy' ? ' account-panel--agy' : ''}`}>
                  <div class="account-panel__header">
                    <div class="account-panel__identity">
                      <strong title={profile.label}>{profile.label}</strong>
                      {profile.account?.login && <span title={profile.account.login}>{profile.account.login}</span>}
                    </div>
                    <div class="account-panel__meta">
                      {profile.driver === 'agy' && profile.account?.ownership && (
                        <span class={`account-panel__badge account-panel__badge--${profile.account.ownership}`}>
                          {profile.account.ownership === 'purchased' ? 'Покупной' : 'Личный'}
                        </span>
                      )}
                      {profile.account?.expiresLabel && (
                        <span class="account-panel__badge account-panel__badge--expiry"
                          title={profile.account.expiresAt ?? profile.account.expiresLabel}>
                          {profile.account.expiresLabel}
                        </span>
                      )}
                      {profile.account?.plan && <span class="account-panel__plan" title={profile.account.plan}>{profile.account.plan}</span>}
                      {profile.account?.status && <span class={`account-panel__status${/^(active|активен|ok)$/i.test(profile.account.status) ? ' is-active' : ''}`}
                        title={profile.account.status} aria-label={profile.account.status} role="img" />}
                    </div>
                  </div>
                  <AccountQuotas account={profile.account} driver={profile.driver} />
                  <div class="account-panel__models">{profile.models.map(model => {
                    const chosen = profile.id === chat?.profileId && model.id === chat.model
                    return <button key={model.id ?? ''} class={`account-card${chosen ? ' is-selected' : ''}`}
                      aria-pressed={chosen} disabled={!canWrite || !chat?.canManage} onClick={() => {
                        void api.setProfile(id, profile.id, { model: model.id, carryContext, routerLocked: true }).then(value => {
                          patchChat(id, value); setDialog(null)
                        }).catch(report)
                      }}>
                      <span class="account-card__model">{model.id ?? 'По умолчанию'}</span>
                      {chosen && <span class="account-card__check" aria-hidden="true">✓</span>}
                    </button>
                  })}</div>
                </div>)}
              </section>)}
            </>
          })()}
        </div>
        {dialog === 'model' && chat && <label class="model-dialog__autofailover">
          <input type="checkbox" checked={!chat.routerLocked} disabled={!canWrite || !chat.canManage}
            aria-labelledby="model-autofailover-label" aria-describedby="model-autofailover-status" onClick={event => {
              event.preventDefault()
              void api.updateChat(chat.id, { routerLocked: !chat.routerLocked })
                .then(({ routerLocked }) => patchChat(chat.id, { routerLocked })).catch(report)
            }} />
          <span>
            <span id="model-autofailover-label">Автопереключение при лимите</span>
            <small id="model-autofailover-status">{chat.routerLocked
              ? 'Маршрут закреплён'
              : 'При исчерпании квоты чат может сменить маршрут'}</small>
          </span>
        </label>}
        {dialog === 'model' && <div class="model-dialog__footer">
          {chat && efforts.length > 0 && <div class="segmented" role="group" aria-label="Уровень усилия">
            {['low', 'medium', 'high', 'xhigh', 'max'].map(effort => <button key={effort} aria-pressed={chat.effort === effort}
              disabled={!chat.canManage || !efforts.includes(effort)}
              class={`segmented__btn${chat.effort === effort ? ' is-active' : ''}`} onClick={() => {
                void api.setProfile(id, chat.profileId, { effort }).then(value => patchChat(id, value)).catch(report)
              }}>{effort === 'medium' ? 'med' : effort}</button>)}
          </div>}
          <label class="carry-context" title="Перенести историю разговора в новый сеанс"><input type="checkbox" checked={carryContext}
            onChange={event => setCarryContext(event.currentTarget.checked)} />Перенести контекст</label>
        </div>}
    </Modal>}

    {image && <div class="lightbox" role="dialog" aria-modal="true" aria-label="Просмотр изображения"
      onClick={event => { if (event.target === event.currentTarget) setImage(null) }}>
      <div class="lightbox__bar">
        <span class="lightbox__caption" title={image.alt}>{image.alt || 'Изображение'}</span>
        <div class="lightbox__actions">
          {image.downloadUrl && <a class="lightbox__btn lightbox__download" href={image.downloadUrl} download
            aria-label="Скачать изображение" title="Скачать">Скачать</a>}
          <button type="button" class="lightbox__btn lightbox__close" aria-label="Закрыть просмотр" title="Закрыть"
            onClick={() => setImage(null)}><span aria-hidden="true">✕</span><span>Закрыть</span></button>
        </div>
      </div>
      <div class="lightbox__stage" onClick={event => { if (event.target === event.currentTarget) setImage(null) }}>
        <img src={image.src} alt={image.alt || 'Увеличенное изображение'} />
      </div>
    </div>}
    {chatContextMenu && (() => {
      const target = chats.find(entry => entry.id === chatContextMenu.chatId)
      if (!target) return null
      const pos = contextMenuPos ?? { left: chatContextMenu.x, top: chatContextMenu.y }
      return createPortal(
        <div ref={chatContextMenuRef} class="chat-context-menu" role="menu" aria-label={`Действия с чатом ${target.title}`}
          style={{ left: `${pos.left}px`, top: `${pos.top}px`, visibility: contextMenuPos ? 'visible' : 'hidden' }}
          onContextMenu={event => event.preventDefault()}>
          <button type="button" role="menuitem" class="chat-context-menu__item"
            onClick={() => { void toggleChatUnread(target) }}>
            <span class="chat-context-menu__icon" aria-hidden="true">
              {target.unread
                ? <Icon name="check" size={16} />
                : <span class="chat-context-menu__dot" />}
            </span>
            <span>{target.unread ? 'Пометить прочитанным' : 'Пометить непрочитанным'}</span>
          </button>
        </div>,
        document.body
      )
    })()}
    {notice && <div class="toast" role="status">{notice}</div>}
  </>
}

const loginScreenKey = 'cockpit.loginScreen'
const accountChangeKey = 'cockpit.accountChange'

function App() {
  const [state, setState] = useState<UserProfile | null | undefined>()
  const [error, setError] = useState(false)
  const [proxyBack, setProxyBack] = useState(false)
  const [revision, setRevision] = useState(0)
  const authRequest = useRef(0)

  async function refreshAccount() {
    const attempt = ++authRequest.current
    setState(undefined)
    setError(false)
    try {
      const account = await api.me()
      if (attempt === authRequest.current) {
        setState(account)
        setRevision(value => value + 1)
      }
    } catch (error) {
      if (attempt !== authRequest.current) return
      if (error instanceof ApiError && error.status === 401) setState(null)
      else setError(true)
    }
  }

  function signedOut(allowProxy: boolean) {
    authRequest.current++
    void clearOfflineCache()
    sessionStorage.setItem(loginScreenKey, allowProxy ? 'proxy' : 'password')
    setProxyBack(allowProxy)
    setState(null)
  }

  useEffect(() => {
    const syncViewportHeight = () => {
      const height = Math.round(window.visualViewport?.height ?? window.innerHeight)
      if (height > 0) document.documentElement.style.setProperty('--app-height', `${height}px`)
    }
    syncViewportHeight()
    window.addEventListener('resize', syncViewportHeight)
    window.visualViewport?.addEventListener('resize', syncViewportHeight)
    window.visualViewport?.addEventListener('scroll', syncViewportHeight)
    const previous = sessionStorage.getItem(loginScreenKey)
    if (previous) signedOut(previous === 'proxy')
    else void refreshAccount()
    const unauthorized = () => signedOut(false)
    const accountChanged = (event: StorageEvent) => {
      if (event.key !== accountChangeKey || !event.newValue) return
      if (event.newValue.startsWith('logout:')) signedOut(event.newValue.startsWith('logout:proxy:'))
      else {
        sessionStorage.removeItem(loginScreenKey)
        void refreshAccount()
      }
    }
    window.addEventListener('cockpit:unauthorized', unauthorized)
    window.addEventListener('storage', accountChanged)
    return () => {
      window.removeEventListener('resize', syncViewportHeight)
      window.visualViewport?.removeEventListener('resize', syncViewportHeight)
      window.visualViewport?.removeEventListener('scroll', syncViewportHeight)
      window.removeEventListener('cockpit:unauthorized', unauthorized)
      window.removeEventListener('storage', accountChanged)
    }
  }, [])

  if (state === undefined) return <main class="login-screen">
    {error ? <button class="btn-secondary" onClick={() => { void refreshAccount() }}>Повторить подключение</button>
      : <p role="status">Подключение…</p>}
  </main>
  if (!state) return <Login signedIn={account => {
    authRequest.current++
    sessionStorage.removeItem(loginScreenKey)
    localStorage.setItem(accountChangeKey, `login:${crypto.randomUUID()}`)
    setState(account)
  }} back={proxyBack ? () => {
    sessionStorage.removeItem(loginScreenKey)
    void refreshAccount()
  } : undefined} />
  return <Workspace key={`${state.id}:${revision}`} account={state} refreshAccount={refreshAccount} signOut={async () => {
    await clearOfflineCache(state.id)
    const { proxyAvailable } = await api.logout()
    signedOut(proxyAvailable)
    localStorage.setItem(accountChangeKey, `logout:${proxyAvailable ? 'proxy:' : ''}${crypto.randomUUID()}`)
  }} />
}

render(<App />, document.getElementById('app')!)
if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {})

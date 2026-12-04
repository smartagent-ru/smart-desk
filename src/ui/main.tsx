import { Fragment, render } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { Approval, ChatSummary, Delegate, Draft, Goal, HistoryMessage, LiveEvent, ProcessState, Progress, Receipt, Usage } from '../shared/protocol'
import { api, ApiError, imageUrl, type Page, type Profile } from './api'
import { date, duration, Icon, Message, ProgressBar, time } from './components'
import { Drafts, emptyDraft } from './drafts'
import './styles.css'

type Theme = 'auto' | 'light' | 'dark'
type Tab = 'delegates' | 'goal' | 'session'
type Filter = 'all' | 'running' | 'unread' | 'asleep'
type View = { page: Page; scroll: number }
const emptyPage: Page = { messages: [], cursor: null, nextCursor: null }
const themes: [Theme, string][] = [['auto', 'Авто'], ['light', 'Светлая'], ['dark', 'Тёмная']]
const tabs: [Tab, string][] = [['delegates', 'Делегаты'], ['goal', 'Цель'], ['session', 'Сеанс']]
const filters: [Filter, string][] = [['all', 'Все'], ['running', 'В работе'], ['unread', 'Новые'], ['asleep', 'Спят']]
const drivers: Record<string, string> = { agy: 'Antigravity', codex: 'Codex', claude: 'Claude', 'openai-compat': 'OpenAI-compatible' }
const goalStatuses: Record<Goal['status'], string> = { active: 'Активна', paused: 'На паузе', completed: 'Завершена',
  blocked: 'Заблокирована', usageLimited: 'Достигнут лимит использования', budgetLimited: 'Исчерпан бюджет' }
const processLabels: Partial<Record<ProcessState, string>> = { asleep: '☾ Спит · 0 МБ RAM',
  closing: '◷ Уходит в сон…', starting: '◷ Восстанавливаем чат…' }
function statusLabel(chat: ChatSummary) {
  return processLabels[chat.processState] ?? (chat.approvals.length ? '⚠ Ожидает разрешения' : chat.progress
    ? `▶ Работает${chat.progress.stepCount ? ` · ${chat.progress.stepCount}` : ''}` : '✓ Готов')
}

function merge(first: HistoryMessage[], second: HistoryMessage[]) {
  return [...new Map([...first, ...second].map(message => [message.id, message])).values()]
    .sort((left, right) => left.createdAt - right.createdAt)
}

function App() {
  const [chats, setChats] = useState<ChatSummary[]>([])
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [id, setId] = useState(() => sessionStorage.getItem('cockpit.chat') ?? '')
  const selected = useRef(id)
  const [page, setPage] = useState<Page>(emptyPage)
  const historyCache = useRef(new Map<string, View>())
  const pageRef = useRef(page)
  const [loading, setLoading] = useState(true)
  const [offline, setOffline] = useState(false)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [drawer, setDrawer] = useState(false)
  const [panel, setPanel] = useState<Tab | null>(null)
  const [carryContext, setCarryContext] = useState(false)
  const [dialog, setDialog] = useState<'new' | 'model' | null>(null)
  const [context, setContext] = useState(false)
  const [image, setImage] = useState<string | null>(null)
  const [theme, setTheme] = useState<Theme>('auto')
  const [user, setUser] = useState('')
  const [notice, setNotice] = useState('')
  const [goal, setGoal] = useState<Goal | null>(null)
  const [goalText, setGoalText] = useState('')
  const [delegates, setDelegates] = useState<Delegate[]>([])
  const [delta, setDelta] = useState('')
  const [now, setNow] = useState(Date.now)
  const [sending, setSending] = useState(false)
  const [filePreview, setFilePreview] = useState<{ chatId: string; url: string; name: string } | null>(null)
  const [title, setTitle] = useState('')
  const [newProfile, setNewProfile] = useState('default')
  const [draftVersion, setDraftVersion] = useState(0)
  const feed = useRef<HTMLElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const panelTrigger = useRef<HTMLButtonElement>(null)
  const chatsTrigger = useRef<HTMLButtonElement>(null)
  const touch = useRef<{ x: number; y: number }>()
  const noticeTimer = useRef<number>()
  const historyRequest = useRef<AbortController>()
  void draftVersion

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
  const progress = chat?.progress ?? null

  function usePage(next: Page) {
    pageRef.current = next
    setPage(next)
  }
  function adjustScroll(action: (element: HTMLElement) => void) {
    requestAnimationFrame(() => { if (feed.current) action(feed.current) })
  }
  function nearEnd() {
    const element = feed.current
    return !element || element.scrollHeight - element.scrollTop - element.clientHeight < 110
  }
  function append(message: HistoryMessage) {
    if (pageRef.current.nextCursor) return
    const follow = nearEnd()
    usePage({ ...pageRef.current, messages: merge(pageRef.current.messages, [message]) })
    if (follow) adjustScroll(element => { element.scrollTop = element.scrollHeight })
  }
  async function refreshList() {
    const all = await api.chats()
    setChats(all)
    if (!all.some(entry => entry.id === selected.current)) select(all[0]?.id ?? '')
    return all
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
    setChats(all => all.map(entry => entry.id === chatId ? { ...entry, ...patch } : entry))
  }
  function select(chatId: string) {
    if (selected.current !== chatId && selected.current) {
      historyCache.current.set(selected.current, { page: pageRef.current, scroll: feed.current?.scrollTop ?? 0 })
      if (historyCache.current.size > 12) historyCache.current.delete(historyCache.current.keys().next().value!)
      void book.save(selected.current).catch(report)
    }
    selected.current = chatId
    setId(chatId)
    setDrawer(false)
    setImage(null)
    setContext(false)
    if (chatId) sessionStorage.setItem('cockpit.chat', chatId)
    else sessionStorage.removeItem('cockpit.chat')
  }
  async function details(chatId: string) {
    const [activeGoal, runs] = await Promise.all([api.goal(chatId), api.delegates(chatId)])
    if (selected.current !== chatId) return
    setGoal(activeGoal)
    setGoalText(activeGoal?.text ?? '')
    setDelegates(runs)
  }
  async function loadLatest(chatId: string, signal?: AbortSignal, preserve = false) {
    const latest = await api.messages(chatId, {}, signal)
    if (selected.current !== chatId || signal?.aborted) return
    if (preserve && pageRef.current.nextCursor) return
    const follow = !preserve || nearEnd()
    if (preserve && pageRef.current.messages.length) {
      const current = pageRef.current
      const overlaps = latest.messages.some(entry => current.messages.some(known => known.id === entry.id))
      if (overlaps) {
        usePage({ messages: merge(current.messages, latest.messages), cursor: current.cursor, nextCursor: null })
      } else usePage(latest)
    } else usePage(latest)
    if (follow) adjustScroll(element => { element.scrollTop = element.scrollHeight })
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    if (user) localStorage.setItem(`cockpit.theme:${user}`, theme)
  }, [theme, user])
  useEffect(() => {
    setGoal(null)
    setGoalText('')
    setDelegates([])
    setDelta('')
    historyRequest.current?.abort()
    if (!id) { usePage(emptyPage); setLoading(false); return }
    const controller = new AbortController()
    historyRequest.current = controller
    const cached = historyCache.current.get(id)
    usePage(cached?.page ?? emptyPage)
    setLoading(!cached)
    if (cached) adjustScroll(element => { element.scrollTop = cached.scroll })
    void loadLatest(id, controller.signal, Boolean(cached)).catch(report).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    void book.load(id).catch(report)
    void details(id).catch(report)
    void api.prefs(id, { seen: true }).then(value => patchChat(id, { unread: value.unread })).catch(report)
    return () => controller.abort()
  }, [id])
  useEffect(() => {
    if (!progress?.ticket) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [progress?.ticket])
  useEffect(() => {
    const box = input.current
    if (box) {
      box.style.height = 'auto'
      box.style.height = `${Math.min(box.scrollHeight, 140)}px`
    }
  }, [draft.text])
  useEffect(() => {
    const url = filePreview?.url
    return () => { if (url) URL.revokeObjectURL(url) }
  }, [filePreview?.url])
  useLayoutEffect(() => {
    function close(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (image) setImage(null)
      else if (dialog) setDialog(null)
      else if (context) setContext(false)
      else if (panel) closePanel()
      else if (drawer) closeDrawer()
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [drawer, panel, dialog, image, context])

  function event(frame: LiveEvent) {
    const active = frame.chatId === selected.current
    if (frame.type === 'progress') {
      const value = frame.payload as Progress | null
      patchChat(frame.chatId, { progress: value })
      if (!value) {
        if (active) setDelta('')
        scheduleList()
      }
    } else if (frame.type === 'usage') patchChat(frame.chatId, { usage: frame.payload as Usage })
    else if (frame.type === 'ready') {
      const { model } = frame.payload as { model: string | null }
      if (model) patchChat(frame.chatId, { actualModel: model })
    } else if (frame.type === 'sleep') {
      const processState = frame.payload as ProcessState
      patchChat(frame.chatId, { processState, sleeping: processState === 'asleep' })
    } else if (frame.type === 'approval') {
      patchChat(frame.chatId, { approvals: frame.payload as Approval[] })
    } else if (frame.type === 'account') {
      void api.profiles().then(setProfiles).catch(report)
    } else if (frame.type === 'delta' && active && !pageRef.current.nextCursor) {
      const follow = nearEnd()
      setDelta(text => text + (frame.payload as { text: string }).text)
      if (follow) adjustScroll(element => { element.scrollTop = element.scrollHeight })
    } else if (frame.type === 'message') {
      const message = frame.payload as HistoryMessage
      if (active) {
        append(message)
        if (message.role === 'assistant' && nearEnd()) void api.prefs(frame.chatId, { seen: true }).catch(report)
      }
      scheduleList()
    } else if (frame.type === 'receipt' && active) {
      const receipt = frame.payload as Receipt
      usePage({ ...pageRef.current, messages: pageRef.current.messages.map(message =>
        message.id === receipt.messageId ? { ...message, receipt } : message) })
    } else if (frame.type === 'draft') book.receive(frame.chatId, frame.payload as Draft)
    else if (frame.type === 'goal') {
      const value = frame.payload as Goal | null
      patchChat(frame.chatId, { activeGoal: value?.status === 'active' })
      if (active) { setGoal(value); setGoalText(value?.text ?? '') }
    } else if (frame.type === 'delegate' && active) {
      void api.delegates(frame.chatId).then(runs => { if (selected.current === frame.chatId) setDelegates(runs) }).catch(report)
    } else if (frame.type === 'chat' || frame.type === 'history') {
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
        if (selected.current) void book.save(selected.current).catch(report)
      }
      socket.onmessage = ({ data }) => {
        const frame = JSON.parse(String(data)) as LiveEvent
        since = frame.seq
        if (frame.type === 'snapshot') {
          setDelta('')
          void refreshList().then(() => {
            if (selected.current) return loadLatest(selected.current, undefined, true)
          }).catch(report)
        } else if (!['connected', 'cursor'].includes(frame.type)) event(frame)
      }
      socket.onclose = () => {
        if (closed) return
        setOffline(true)
        reconnect = window.setTimeout(connect, delay)
        delay = Math.min(delay * 2, 8000)
      }
      socket.onerror = () => socket.close()
    }
    connect()
    void refreshList().catch(report).finally(() => setLoading(false))
    void api.profiles().then(items => { setProfiles(items); setNewProfile(items[0]?.id ?? '') }).catch(report)
    void api.health().then(({ user }) => {
      const current = themes.find(([value]) => value === localStorage.getItem(`cockpit.theme:${user}`))
      if (current) setTheme(current[0])
      setUser(user)
    }).catch(report)
    return () => {
      closed = true
      window.clearTimeout(reconnect)
      window.clearTimeout(listTimer.current)
      socket?.close()
    }
  }, [])

  async function pageAround(options: Record<string, string>, mode: 'older' | 'newer' | 'anchor') {
    const chatId = selected.current
    if (!chatId) return
    const element = feed.current
    const beforeHeight = element?.scrollHeight ?? 0
    historyRequest.current?.abort()
    const controller = new AbortController()
    historyRequest.current = controller
    const result = await api.messages(chatId, options, controller.signal)
    if (selected.current !== chatId || controller.signal.aborted) return
    const old = pageRef.current
    if (mode === 'older') {
      usePage({ ...old, messages: merge(result.messages, old.messages), cursor: result.cursor })
      adjustScroll(element => { element.scrollTop += element.scrollHeight - beforeHeight })
    } else if (mode === 'newer') {
      usePage({ ...old, messages: merge(old.messages, result.messages), nextCursor: result.nextCursor })
    } else usePage(result)
  }
  async function jump(messageId: string) {
    if (!pageRef.current.messages.some(message => message.id === messageId)) await pageAround({ anchor: messageId }, 'anchor')
    requestAnimationFrame(() => {
      const element = document.getElementById(`msg-${messageId}`)
      element?.focus({ preventScroll: true })
      element?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' })
      element?.classList.add('is-highlighted')
      window.setTimeout(() => element?.classList.remove('is-highlighted'), 1500)
    })
  }
  function copy(text: string) { void navigator.clipboard.writeText(text).then(() => toast('Скопировано')).catch(report) }
  function closePanel() { setPanel(null); panelTrigger.current?.focus() }
  function closeDrawer() { setDrawer(false); chatsTrigger.current?.focus() }

  async function upload(file?: File) {
    const chatId = selected.current
    if (!file || !chatId) return
    setFilePreview({ chatId, url: URL.createObjectURL(file), name: file.name })
    try {
      const stored = await api.upload(file)
      book.update(chatId, { attachments: [...new Set([...book.get(chatId).attachments, stored.id])] })
      await book.save(chatId)
    } finally { setFilePreview(null) }
  }

  async function setCurrentGoal(text: string, status: Goal['status'] = 'active') {
    const chatId = selected.current
    if (!chatId || !text.trim()) return
    const updated = await api.setGoal(chatId, { text: text.trim(), status })
    if (selected.current === chatId) { setGoal(updated); setGoalText(updated.text) }
  }

  async function send() {
    const chatId = selected.current
    if (!chatId || sending || filePreview?.chatId === chatId) return
    const value = book.get(chatId)
    if (!value.text.trim() && !value.attachments.length) return
    setSending(true)
    try {
      const saved = await book.save(chatId)
      const command = saved.text.trim().match(/^\/goal(?:\s+(.*))?$/s)
      if (command && !saved.attachments.length) {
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
      const identity = user || (await api.health()).user
      const slot = `cockpit.outbox:${identity}:${chatId}`
      const fingerprint = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
        JSON.stringify([saved.text, saved.quote?.messageId, saved.attachments])))
      const key = Array.from(new Uint8Array(fingerprint)).map(byte => byte.toString(16).padStart(2, '0')).join('')
      const pending = sessionStorage.getItem(slot)?.split(':')
      const clientMessageId = pending?.[0] === key ? pending[1] : crypto.randomUUID()
      sessionStorage.setItem(slot, `${key}:${clientMessageId}`)
      const receipt = await api.send(chatId, { clientMessageId, text: saved.text, attachments: saved.attachments,
        quoteId: saved.quote?.messageId, draftRevision: book.conflicted(chatId) ? undefined : saved.revision })
      sessionStorage.removeItem(slot)
      if (selected.current === chatId && !pageRef.current.messages.some(message => message.id === receipt.messageId)) {
        append({ id: receipt.messageId, role: 'user', text: saved.text, attachments: saved.attachments,
          quote: saved.quote, receipt, createdAt: Date.now() })
      }
      await book.sent(chatId, saved)
    } finally { setSending(false) }
  }

  async function retry(receipt: Receipt) {
    const confirm = Boolean(receipt.retryRequiresConfirmation)
    if (confirm && !window.confirm('Движок мог получить это сообщение. Повторить тот же билет?')) return
    const result = await api.retry(receipt.sessionId, receipt.ticket, confirm)
    if (selected.current === receipt.sessionId) usePage({ ...pageRef.current, messages: pageRef.current.messages.map(message =>
      message.id === result.messageId ? { ...message, receipt: result } : message) })
  }

  const currentProfile = profiles.find(profile => profile.id === chat?.profileId)
  const efforts = currentProfile?.models.find(model => model.id === chat?.model)?.capabilities.efforts ?? []
  async function goalAction(action: 'clear' | 'pause' | 'resume') {
    const value = await api.goalAction(id, action)
    if (selected.current === id) { setGoal(value); setGoalText(value?.text ?? '') }
  }
  const pct = chat?.usage?.limit ? Math.min(100, Math.round(100 * chat.usage.used / chat.usage.limit)) : null
  const shown = chats.filter(chat => (
    !search || `${chat.title} ${chat.preview}`.toLowerCase().includes(search.toLowerCase())
  ) && (filter === 'all' || (filter === 'running' && chat.progress) || (filter === 'unread' && chat.unread) ||
    (filter === 'asleep' && chat.sleeping)))
  const activeDelegates = delegates.filter(run => run.status === 'running').length
  const actions = {
    jump: (messageId: string) => { void jump(messageId).catch(report) },
    retry: (receipt: Receipt) => { void retry(receipt).catch(report) },
    reply: (message: HistoryMessage) => {
      book.update(id, { quote: { messageId: message.id, text: message.text.slice(0, 320) || 'Изображение' } })
      input.current?.focus()
    }, showImage: setImage, copy
  }

  return <>
    <div class="app-stage"><div class="app-shell">
      {drawer && <button class="backdrop mobile-only" aria-label="Закрыть список чатов" onClick={closeDrawer} />}
      <aside class={`sidebar${drawer ? ' is-open' : ''}`} aria-label="Список чатов">
        <div class="sidebar__header">
          <div class="brand"><span class="brand__mark"><Icon name="panel" /></span>
            <div class="brand__text"><span class="brand__name">Cockpit Lite</span><span class="brand__sub">Пульт агентов</span></div>
          </div>
          <div class="sidebar__header-actions">
            <button class="icon-btn" aria-label="Новый чат" title="Новый чат" onClick={() => setDialog('new')}><Icon name="plus" /></button>
            <button class="icon-btn mobile-only" aria-label="Закрыть чаты" title="Закрыть чаты" onClick={closeDrawer}><Icon name="close" /></button>
          </div>
        </div>
        <div class="sidebar__controls">
          <label class="search-field"><span class="search-field__icon"><Icon name="search" size={16} /></span>
            <input type="search" placeholder="Поиск по чатам…" aria-label="Поиск по чатам"
              value={search} onInput={event => setSearch(event.currentTarget.value)} />
          </label>
          <div class="filter-pills" role="tablist" aria-label="Фильтр чатов">
            {filters.map(([value, name]) => <button key={value} role="tab" aria-selected={value === filter}
              class={`filter-pill${value === filter ? ' is-active' : ''}`} onClick={() => setFilter(value)}>{name}</button>)}
          </div>
        </div>
        <div class="chat-list" role="list">
          {shown.map(entry => <div key={entry.id} role="listitem">
            <button class={`chat-item${entry.id === id ? ' is-active' : ''}`} onClick={() => select(entry.id)}
                aria-current={entry.id === id ? 'page' : undefined}>
              <span class="chat-item__top"><span class="chat-item__title-wrap"><span class="chat-item__title">
                {entry.pinned && '★ '}{entry.title}</span></span><time class="chat-item__time">{time(entry.updatedAt)}</time></span>
              <span class="chat-item__preview">{entry.preview || 'История пока пуста'}</span>
              <span class="chat-item__bottom">
                <span class={`status-tag status-tag--${entry.progress ? 'running' : entry.sleeping ? 'asleep' : 'ready'}`}>
                  {statusLabel(entry)}
                </span>
                {entry.unread && <span class="unread-badge" aria-label="Непрочитанное">•</span>}
                {entry.activeGoal && <span class="goal-chip">Цель активна</span>}
              </span>
            </button>
          </div>)}
          {!shown.length && <div class="chat-list-empty">{loading ? 'Загрузка…' : 'Чаты не найдены'}</div>}
        </div>
        <div class="sidebar__footer"><div class="theme-switch" role="group" aria-label="Тема оформления">
          {themes.map(([value, label]) => <button key={value} class={`theme-switch__btn${value === theme ? ' is-active' : ''}`}
            aria-pressed={value === theme} onClick={() => setTheme(value)}>{label}</button>)}
        </div></div>
      </aside>

      <main class="main-area" aria-label="Активный чат">
        <header class="chat-header">
          <div class="chat-header__left">
            <button class="icon-btn mobile-only" aria-label="Назад к списку чатов" title="Список чатов"
              onClick={() => setDrawer(true)}><Icon name="back" /></button>
            <div class="chat-header__title-wrap">
              <div class="chat-header__title-row"><h1 class="chat-header__title">{chat?.title ?? 'Cockpit Lite'}</h1>
                {chat?.activeGoal && <button class="goal-chip" onClick={() => setPanel('goal')}>Цель активна</button>}</div>
              {chat && <div class="chat-header__subtitle">{drivers[chat.driver]} · {chat.profileLabel}</div>}
            </div>
          </div>
          <div class="chat-header__actions">
            {chat && <button class="pill-btn model-pill" aria-haspopup="dialog" aria-expanded={dialog === 'model'}
              title="Модель, усилие и аккаунт" onClick={() => { setCarryContext(false); setDialog('model') }}>
              <span class="model-pill__dot" /><span class="model-pill__text">{chat.model ?? chat.actualModel ?? drivers[chat.driver]}
                {chat.effort && ` · ${chat.effort}`}</span><Icon name="down" size={14} />
            </button>}
            {chat && <button ref={panelTrigger} class="icon-btn panel-toggle-btn" aria-expanded={Boolean(panel)}
              aria-label="Делегаты и детали чата" title="Делегаты, цель и сеанс"
              onClick={() => panel ? closePanel() : setPanel('delegates')}><Icon name="panel" />
              {activeDelegates > 0 && <span class="btn-badge">{activeDelegates}</span>}
            </button>}
            <button class="icon-btn mobile-only" aria-label="Переключить тему" title="Переключить тему"
              onClick={() => setTheme(themes[(themes.findIndex(([value]) => value === theme) + 1) % themes.length][0])}><Icon name="sun" /></button>
          </div>
        </header>
        {offline && <div class="status-banners"><div class="banner banner--offline" role="status">◷ Восстанавливаем соединение</div></div>}

        <section ref={feed} class="feed" aria-label="Лента сообщений" onTouchStart={event => {
          touch.current = { x: event.touches[0].clientX, y: event.touches[0].clientY }
        }} onTouchEnd={event => {
          const start = touch.current
          const end = event.changedTouches[0]
          if (start && innerWidth < 720 && start.x < 36 && end.clientX - start.x > 62 && Math.abs(end.clientY - start.y) < 70) setDrawer(true)
        }}>
          <div class="feed__inner">
            {chat && processLabels[chat.processState] && <div class="process-note" role="status">{processLabels[chat.processState]}</div>}
            {chat?.approvals.map(approval => <div key={approval.requestId} class="approval-card" role="group" aria-label="Запрос разрешения">
              <strong>⚠ Требуется разрешение</strong>
              <pre>{approval.action}</pre>
              <div class="approval-actions">
                <button class="btn-primary" onClick={() => { void api.approval(id, approval.requestId, 'allow').catch(report) }}>Разрешить</button>
                <button class="btn-secondary" onClick={() => { void api.approval(id, approval.requestId, 'deny').catch(report) }}>Отклонить</button>
              </div>
            </div>)}
            {page.cursor && <button class="text-btn feed-nav" onClick={() => {
              void pageAround({ cursor: page.cursor! }, 'older').catch(report)
            }}>Загрузить предыдущие</button>}
            {page.messages.map((entry, index) => {
              const day = date(entry.createdAt)
              return <Fragment key={entry.id}>
                {(!index || date(page.messages[index - 1].createdAt) !== day) && <div class="day-divider"><span>{day}</span></div>}
                <Message entry={entry} {...actions} />
              </Fragment>
            })}
            {delta && <article class="msg msg--assistant msg--streaming"><div class="msg__bubble"><div class="msg__text"><p>{delta}</p></div></div></article>}
            {page.nextCursor && <button class="text-btn feed-nav" onClick={() => {
              void pageAround({ after: page.nextCursor! }, 'newer').catch(report)
            }}>Загрузить следующие</button>}
            {!delta && !page.messages.length && <div class="empty-feed">
              <span class="empty-feed__icon"><Icon name="bubble" size={25} /></span>
              <h2 class="empty-feed__title">{loading ? 'Загрузка…' : chat ? 'Пустая лента чата' : 'Выберите или создайте чат'}</h2>
              {!loading && chat && <p class="empty-feed__desc">{chat.images ? 'Напишите задачу или прикрепите изображение.' : 'Напишите задачу.'}</p>}
              {!loading && !chat && <button class="btn-primary" onClick={() => setDialog('new')}>Новый чат</button>}
            </div>}
          </div>
        </section>

        {progress && <ProgressBar value={progress} now={now} stop={() => { void api.stop(id, progress.ticket).catch(report) }} />}
        <footer class="composer-wrap"><div class="composer">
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
              <img src={filePreview.url} alt="Загружаемое изображение" />
              <span class="composer-attach__name">{filePreview.name} · Загружаем</span>
            </div>}
            {draft.attachments.map(attachment => <div key={attachment} class="composer-attach__item">
              <img src={imageUrl(attachment)} alt="Прикреплённое изображение" />
              <div class="composer-attach__info"><span class="composer-attach__name">Изображение</span>
                <span class="composer-attach__meta">Готово к отправке</span></div>
              <button class="icon-btn icon-btn--xs" aria-label="Удалить вложение" title="Удалить вложение"
                onClick={() => book.update(id, { attachments: draft.attachments.filter(value => value !== attachment) })}><Icon name="close" size={14} /></button>
            </div>)}
          </div>}
          {chat && <div class="composer__input-row">
            <textarea ref={input} class="composer__textarea" rows={1} placeholder="Написать сообщение агенту…"
              aria-label="Текст сообщения" value={draft.text} maxLength={100000}
              onInput={event => book.update(id, { text: event.currentTarget.value })}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                  event.preventDefault()
                  void send().catch(report)
                }
              }} />
          </div>}
          <div class="composer__toolbar">
            <div class="composer__toolbar-left">
              <button ref={chatsTrigger} class="thumb-chats-btn mobile-only" aria-label="Открыть список чатов"
                aria-expanded={drawer} onClick={() => setDrawer(!drawer)}><Icon name="menu" />Чаты</button>
              {chat?.images && <button class="icon-btn" aria-label="Прикрепить картинку" title="Прикрепить картинку"
                disabled={Boolean(filePreview) || draft.attachments.length >= 8} onClick={() => picker.current?.click()}><Icon name="image" /></button>}
              <input ref={picker} type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden
                onChange={event => {
                  const file = event.currentTarget.files?.[0]
                  event.currentTarget.value = ''
                  void upload(file).catch(report)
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
            {chat && <div class="composer__toolbar-right"><button class="send-btn" aria-label="Отправить сообщение" title="Отправить (Enter)"
              disabled={sending || filePreview?.chatId === id || (!draft.text.trim() && !draft.attachments.length)}
              onClick={() => { void send().catch(report) }}><Icon name="send" /></button></div>}
          </div>
        </div></footer>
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
            {panel === 'delegates' && (delegates.length ? delegates.map(run => <details class="detail-card delegate-details" key={run.id}>
              <summary>{run.status === 'running' ? '▶ В работе' : run.status === 'done' ? '✓ Завершён' : '⚠ Ошибка'} · {run.title}</summary>
              <p>{duration((run.finishedAt ?? now) - run.startedAt)}</p>
              {run.detail && <p>{run.detail}</p>}
              {run.messageId && <button class="text-btn" onClick={() => actions.jump(run.messageId!)}>Открыть ход</button>}
            </details>) : <div class="detail-card">Делегатов пока нет</div>)}
            {panel === 'goal' && <form class="detail-card stage1-form goal-form" onSubmit={event => {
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
              <button class="btn-secondary" onClick={() => {
                void api.prefs(id, { pinned: !chat.pinned }).then(() => refreshList()).catch(report)
              }}>{chat.pinned ? 'Открепить чат' : 'Закрепить чат'}</button>
            </div>}
          </div>
        </aside>
      </>}
    </div></div>

    {context && <div class="popover context-popover" role="dialog" aria-label="Информация о контексте">
      <div class="popover__header"><span class="popover__title">Контекст сеанса</span>
        <button class="icon-btn icon-btn--xs" aria-label="Закрыть контекст" title="Закрыть" onClick={() => setContext(false)}><Icon name="close" /></button>
      </div>
      <div class="popover__body">
        {chat?.usage ? <><div>{chat.usage.used.toLocaleString('ru')} токенов
          {chat.usage.limit ? ` / ${chat.usage.limit.toLocaleString('ru')} · ${pct}%` : ' · Лимит неизвестен'}</div>
          <div>Источник {drivers[chat.driver]} · {time(chat.usage.updatedAt)}</div></> : 'Нет данных телеметрии'}
      </div>
    </div>}

    {dialog && <>
      <button class="backdrop backdrop--modal" aria-label="Закрыть окно" onClick={() => setDialog(null)} />
      <div class="model-dialog stage1-dialog" role="dialog" aria-modal="true"
        aria-label={dialog === 'new' ? 'Новый чат' : 'Модель, усилие и аккаунт'}>
        <div class="sheet-handle mobile-only" aria-hidden="true"><span /></div>
        <div class="model-dialog__header"><div>
          <h2 class="model-dialog__title">{dialog === 'new' ? 'Новый чат' : 'Модель, усилие и аккаунт'}</h2>
          {chat && dialog === 'model' && <p class="model-dialog__sub">
            Выбрано · {chat.model ?? 'Модель по умолчанию'}<br />
            {chat.actualModel ? `Подтверждено ${chat.driver === 'openai-compat' ? 'API' : 'CLI'} · ${chat.actualModel}`
              : 'Ожидается подтверждение модели'}
          </p>}
        </div><button class="icon-btn icon-btn--sm" aria-label="Закрыть диалог" title="Закрыть" onClick={() => setDialog(null)}><Icon name="close" /></button></div>
        {dialog === 'model' && chat && efforts.length > 0 && <div class="model-dialog__effort">
          <span class="field-label">Усилие (effort)</span>
          <div class="segmented" role="group" aria-label="Уровень усилия">
            {efforts.map(effort => <button key={effort} aria-pressed={chat.effort === effort}
              class={`segmented__btn${chat.effort === effort ? ' is-active' : ''}`} onClick={() => {
                void api.profile(id, chat.profileId, { effort }).then(value => patchChat(id, value)).catch(report)
              }}>{effort}</button>)}
          </div>
        </div>}
        <div class="model-dialog__groups">
          {dialog === 'new' ? <form class="stage1-form" onSubmit={event => {
            event.preventDefault()
            void api.create(title, newProfile).then(created => {
              setChats(all => [created, ...all.filter(entry => entry.id !== created.id)])
              setTitle(''); setDialog(null); select(created.id)
            }).catch(report)
          }}>
            <input autoFocus aria-label="Название чата" placeholder="Название чата" value={title} required maxLength={160}
              onInput={event => setTitle(event.currentTarget.value)} />
            <select aria-label="Профиль чата" value={newProfile} onChange={event => setNewProfile(event.currentTarget.value)}>
              {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
            </select>
            <button class="btn-primary" disabled={!title.trim()}>Создать</button>
          </form> : <>
            <label class="carry-context"><input type="checkbox" checked={carryContext}
              onChange={event => setCarryContext(event.currentTarget.checked)} />Перенести подтверждённый текст в новый сеанс</label>
            {Object.entries(drivers).map(([driver, label]) => {
              const accounts = profiles.filter(profile => profile.driver === driver)
              return accounts.length > 0 && <section key={driver} class="driver-group">
                <h3 class="field-label">{label}</h3>
                {accounts.map(profile => <div key={profile.id} class="profile-group">
                  <div class="profile-group__name">{profile.label}
                    {profile.account && ` · ${[profile.account.type, profile.account.plan].filter(Boolean).join(' · ')}`}</div>
                  {profile.account?.quota?.map((quota, index) => <div class="quota" key={index}>
                    <span>{quota.windowMinutes ? `${quota.windowMinutes} мин · ` : ''}{quota.usedPercent}% израсходовано</span>
                    <progress aria-label="Расход квоты" value={quota.usedPercent} max={100} />
                  </div>)}
                  {profile.account?.quotaAt && <small>Квота обновлена · {new Date(profile.account.quotaAt).toLocaleTimeString('ru', {
                    timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit'
                  })} МСК</small>}
                  {profile.models.map(model => {
                    const chosen = profile.id === chat?.profileId && model.id === chat.model
                    return <button key={model.id ?? ''} class={`account-card${chosen ? ' is-selected' : ''}`}
                      aria-pressed={chosen} onClick={() => {
                        void api.profile(id, profile.id, { model: model.id, carryContext }).then(value => {
                          patchChat(id, value); setDialog(null)
                        }).catch(report)
                      }}>
                      <span class="account-card__model">{model.id ?? 'Модель по умолчанию'}</span>
                      <span class="account-card__quota-text">{[model.capabilities.images && 'Изображения',
                        model.capabilities.contextUsage && 'Телеметрия контекста'].filter(Boolean).join(' · ')}</span>
                    </button>
                  })}
                </div>)}
              </section>
            })}
          </>}
        </div>
      </div>
    </>}

    {image && <div class="lightbox" role="dialog" aria-modal="true" aria-label="Просмотр изображения">
      <div class="lightbox__bar"><span class="lightbox__caption">Вложение</span>
        <button class="icon-btn lightbox__close" aria-label="Закрыть просмотр" title="Закрыть" onClick={() => setImage(null)}><Icon name="close" /></button></div>
      <div class="lightbox__stage"><img src={imageUrl(image)} alt="Увеличенное изображение" /></div>
    </div>}
    {notice && <div class="toast" role="status">{notice}</div>}
  </>
}

render(<App />, document.getElementById('app')!)

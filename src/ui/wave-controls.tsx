import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import type { Account, BulkResult, ChatSummary, Folder, QueueView, ScheduledMessage } from '../shared/protocol'
import { api, type Profile } from './api'
import { Icon } from './components'
import { selectCardQuotas, windowRemainingPercent } from './model-menu'

export function Modal({ title, close, children, header, full = false, sheet = false, className = '' }: {
  title: string; close: () => void; children: ComponentChildren; header?: ComponentChildren;
  full?: boolean; sheet?: boolean; className?: string
}) {
  const box = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = box.current!
    dialog.showModal()
    return () => { dialog.close() }
  }, [])
  return <dialog ref={box} class={`wave-dialog${full ? ' wave-dialog--full' : ''}${sheet ? ' wave-dialog--sheet' : ''} ${className}`} aria-label={title}
    onCancel={event => { event.preventDefault(); close() }}>
    <div class="wave-dialog__header">{header ?? <h2>{title}</h2>}
      <button class="icon-btn" aria-label="Закрыть" title="Закрыть" onClick={close}><Icon name="close" /></button>
    </div>
    {children}
  </dialog>
}

export function AnchoredPopover({ anchor, title, close, children, className = '' }: {
  anchor: HTMLElement; title: string; close: () => void; children: ComponentChildren; className?: string
}) {
  const box = useRef<HTMLDivElement>(null)
  function dismiss() {
    close()
    anchor.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    const element = box.current!
    function position() {
      const rect = anchor.getBoundingClientRect()
      const width = element.offsetWidth
      element.style.left = `${Math.max(12, Math.min(rect.right - width, innerWidth - width - 12))}px`
      element.style.top = `${rect.bottom + 6}px`
      element.style.maxHeight = `${Math.max(100, innerHeight - rect.bottom - 18)}px`
    }
    function toggled(event: Event) {
      if ((event as ToggleEvent).newState === 'closed') close()
    }
    element.addEventListener('toggle', toggled)
    element.showPopover()
    position()
    window.addEventListener('resize', position)
    visualViewport?.addEventListener('resize', position)
    return () => {
      element.removeEventListener('toggle', toggled)
      window.removeEventListener('resize', position)
      visualViewport?.removeEventListener('resize', position)
      element.hidePopover()
    }
  }, [anchor])
  return <div ref={box} popover="auto" class={`popover anchored-popover ${className}`} role="dialog" aria-label={title}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss() }
    }}>{children}</div>
}

export function ChatControls({ anchor, chat, folders, close, changed, copy, compact, resumeQueue, openSchedule, restarted, report }: {
  anchor: HTMLElement; chat: ChatSummary; folders: Folder[]; close: () => void; changed: () => Promise<unknown>;
  copy: (value: string) => void; compact: () => Promise<unknown>; openSchedule: () => void; restarted: () => void;
  resumeQueue?: () => Promise<void>; report: (error: unknown) => void
}) {
  const [title, setTitle] = useState(chat.title)
  const [editing, setEditing] = useState<'title' | 'folder' | 'remove' | null>(null)
  const [busy, setBusy] = useState(false)
  function dismiss() {
    close()
    anchor.focus({ preventScroll: true })
  }
  function change(action: () => Promise<unknown>, done = dismiss) {
    setBusy(true)
    void action().then(changed).then(done).catch(report).finally(() => setBusy(false))
  }
  return <AnchoredPopover anchor={anchor} title="Управление чатом" close={close} className="chat-menu-popover">
    <div class="popover__header"><strong>Управление чатом</strong>
      <button class="icon-btn" aria-label="Закрыть" title="Закрыть" onClick={dismiss}><Icon name="close" /></button>
    </div>
    <div class="chat-actions-list">
      {chat.canManage && <>
        <button disabled={busy} onClick={() => {
          setTitle(chat.title)
          setEditing(editing === 'title' ? null : 'title')
        }}>
          <span class="menu-item__icon"><Icon name="edit" size={16} /></span>
          <span>Переименовать чат</span>
        </button>
        {editing === 'title' && <form class="stage1-form" onSubmit={event => {
          event.preventDefault()
          change(() => api.updateChat(chat.id, { title }), () => setEditing(null))
        }}>
          <input autoFocus aria-label="Название чата" required maxLength={160} value={title}
            onInput={event => setTitle(event.currentTarget.value)} />
          <button class="btn-primary" disabled={busy || !title.trim() || title === chat.title}>Переименовать</button>
        </form>}
        {chat.owner && <button disabled={busy} onClick={() => setEditing(editing === 'folder' ? null : 'folder')}>
          <span class="menu-item__icon"><Icon name="folder" size={16} /></span>
          <span>Назначить папку</span>
        </button>}
        {editing === 'folder' && <label class="wave-field">Папка чата
          <select value={chat.folder ?? ''} disabled={busy} onChange={event => {
            const folder = event.currentTarget.value || null
            change(() => api.updateChat(chat.id, { folder }), () => setEditing(null))
          }}>
            <option value="">Без папки</option>
            {folders.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
          </select>
        </label>}
        <button disabled={busy} onClick={() => change(() => api.updateChat(chat.id, { pinned: !chat.pinned }), () => {})}>
          <span class="menu-item__icon"><Icon name="pin" size={16} /></span>
          <span>{chat.pinned ? 'Открепить чат' : 'Закрепить чат'}</span>
        </button>
        {chat.bridgeAvailable && chat.bridgeEnabled && <button disabled={busy} aria-pressed={chat.bridgeEnabled}
          onClick={() => change(() => api.bridge(chat.id, false))}>
          <span class="menu-item__icon"><Icon name="swap" size={16} /></span>
          <span>Отключить синхронизацию со старым Пультом</span>
        </button>}
        <button disabled={busy} aria-pressed={chat.routerLocked} onClick={() => change(() =>
          api.updateChat(chat.id, { routerLocked: !chat.routerLocked }), () => {})}>
          <span class="menu-item__icon"><Icon name="lock" size={16} /></span>
          <span>{chat.routerLocked ? 'Снять замок маршрута' : 'Поставить замок маршрута'}</span>
        </button>
        <div class="sidebar-menu__divider" role="separator" />
      </>}
      <button onClick={() => { copy(chat.id); dismiss() }}>
        <span class="menu-item__icon"><Icon name="copy" size={16} /></span>
        <span>Скопировать ID</span>
      </button>
      <button disabled={busy} onClick={() => change(compact)}>
        <span class="menu-item__icon"><Icon name="compress" size={16} /></span>
        <span>Сжать контекст (/compact)</span>
      </button>
      {resumeQueue && <button disabled={busy} onClick={() => change(resumeQueue)}>
        <span class="menu-item__icon"><Icon name="play" size={16} /></span>
        <span>Возобновить очередь</span>
      </button>}
      <button onClick={openSchedule}>
        <span class="menu-item__icon"><Icon name="clock" size={16} /></span>
        <span>Отложенная отправка</span>
      </button>
      {chat.canManage && <>
        <div class="sidebar-menu__divider" role="separator" />
        <button disabled={busy} onClick={() => change(() => api.restart(chat.id), () => { restarted(); dismiss() })}>
          <span class="menu-item__icon"><Icon name="refresh" size={16} /></span>
          <span>Перезапустить процесс чата</span>
        </button>
        <button disabled={busy} onClick={() => change(() => api.updateChat(chat.id, { archived: !chat.archived }))}>
          <span class="menu-item__icon"><Icon name="archive" size={16} /></span>
          <span>{chat.archived ? 'Восстановить из архива' : 'Архивировать'}</span>
        </button>
        <button class="menu-item--danger" disabled={busy} onClick={() => {
          if (editing === 'remove') change(() => api.deleteChat(chat.id))
          else setEditing('remove')
        }}>
          <span class="menu-item__icon"><Icon name="trash" size={16} /></span>
          <span>{editing === 'remove' ? 'Подтвердить удаление' : 'Удалить чат'}</span>
        </button>
      </>}
    </div>
  </AnchoredPopover>
}

const localDateTime = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)

export function ScheduleControls({ anchor, close, items, schedule, cancel, disabled, report }: {
  anchor: HTMLElement; close: () => void; items: ScheduledMessage[]; schedule: (runAt: number) => Promise<void>;
  cancel: (id: string) => Promise<void>; disabled: boolean; report: (error: unknown) => void
}) {
  const [value, setValue] = useState(() => localDateTime(new Date(Date.now() + 15 * 60_000)))
  const [busy, setBusy] = useState(false)
  const runAt = new Date(value).getTime()
  async function act(action: () => Promise<void>) {
    setBusy(true)
    try { await action() }
    catch (error) { report(error) }
    finally { setBusy(false) }
  }
  function quick(minutes?: number) {
    const date = new Date(Date.now() + (minutes ?? 0) * 60_000)
    if (!minutes) { date.setDate(date.getDate() + 1); date.setHours(9, 0, 0, 0) }
    setValue(localDateTime(date))
  }
  return <AnchoredPopover anchor={anchor} title="Отложенная отправка" close={close}>
    <div class="popover__header"><strong>Отложенная отправка</strong>
      <button class="icon-btn" aria-label="Закрыть расписание" title="Закрыть расписание" onClick={close}><Icon name="close" /></button>
    </div>
    <form class="schedule-form" onSubmit={event => {
      event.preventDefault()
      void act(() => schedule(runAt))
    }}>
      <label class="wave-field">Дата и время устройства
        <input type="datetime-local" value={value} required min={localDateTime(new Date())}
          onInput={event => setValue(event.currentTarget.value)} />
      </label>
      <div class="wave-actions schedule-presets">
        <button class="btn-secondary" type="button" onClick={() => quick(15)}>+15 мин</button>
        <button class="btn-secondary" type="button" onClick={() => quick(60)}>+1 ч</button>
        <button class="btn-secondary" type="button" onClick={() => quick()}>Завтра 09:00</button>
      </div>
      <button class="btn-primary" disabled={disabled || busy || !(runAt > Date.now())}>Запланировать сообщение</button>
    </form>
    {items.length > 0 && <section class="schedule-list" aria-label="Запланированные сообщения">
      <strong>Запланировано ({items.length})</strong>
      <ul>{items.map(item => <li key={item.id} class="wave-list-row">
        <div><time dateTime={new Date(item.runAt).toISOString()}>{new Date(item.runAt).toLocaleString('ru', {
          dateStyle: 'medium', timeStyle: 'short'
        })}</time><span title={item.text}>{item.text || 'Вложение'}</span></div>
        <button class="icon-btn" disabled={busy} aria-label="Отменить запланированное сообщение" title="Отменить"
          onClick={() => { void act(() => cancel(item.id)) }}><Icon name="close" /></button>
      </li>)}</ul>
    </section>}
  </AnchoredPopover>
}

export function BulkModels({ chats, profiles, close, done, report }: {
  chats: ChatSummary[]; profiles: Profile[]; close: () => void; done: (value: BulkResult) => Promise<unknown>;
  report: (error: unknown) => void
}) {
  const candidates = chats.filter(chat => chat.canManage && !chat.archived)
  const choices = profiles.flatMap(profile => profile.models.map(model =>
    ({ profile, model, key: JSON.stringify([profile.id, model.id]) })))
  const [key, setKey] = useState('')
  const [effort, setEffort] = useState('')
  const [selection, setSelection] = useState(() => new Set(candidates.filter(chat => !chat.pinned && !chat.routerLocked).map(chat => chat.id)))
  const [busy, setBusy] = useState(false)
  const selectable = candidates.filter(chat => !chat.routerLocked)
  const selectedIds = new Set(selectable.filter(chat => selection.has(chat.id)).map(chat => chat.id))
  const allSelected = selectedIds.size === selectable.length
  const choice = choices.find(item => item.key === key)
  return <Modal title="Массовая смена модели" close={close} sheet>
    <form class="wave-dialog__body" onSubmit={event => {
      event.preventDefault()
      if (!choice || !selectedIds.size) return
      setBusy(true)
      void api.bulkModels({ profileId: choice.profile.id, model: choice.model.id, effort: effort || undefined,
        chatIds: [...selectedIds] }).then(done).catch(report).finally(() => setBusy(false))
    }}>
      <label class="wave-field">Профиль и модель
        <select required value={key} onChange={event => { setKey(event.currentTarget.value); setEffort('') }}>
          <option value="">Выберите модель</option>
          {choices.map(({ profile, model, key }) => <option key={key} value={key}>
            {profile.label} · {model.id ?? 'Модель по умолчанию'}
          </option>)}
        </select>
      </label>
      {choice && choice.model.capabilities.efforts.length > 0 && <label class="wave-field">Усилие
        <select value={effort} onChange={event => setEffort(event.currentTarget.value)}>
          <option value="">По умолчанию</option>
          {choice.model.capabilities.efforts.map(level => <option key={level}>{level}</option>)}
        </select>
      </label>}
      <fieldset class="bulk-chats"><legend>Чаты ({selectedIds.size})</legend>
        <button type="button" class="text-btn bulk-select" disabled={busy || !selectable.length}
          onClick={() => setSelection(new Set(allSelected ? [] : selectable.map(chat => chat.id)))}>
          {allSelected && selectable.length > 0 ? 'Снять все' : 'Выбрать все'}
        </button>
        {candidates.map(chat => <label key={chat.id} class="bulk-chat">
          <input type="checkbox" checked={selectedIds.has(chat.id)} disabled={chat.routerLocked || busy}
            onChange={event => {
              const { checked } = event.currentTarget
              setSelection(current => {
                const next = new Set(current)
                if (checked) next.add(chat.id)
                else next.delete(chat.id)
                return next
              })
            }} />
          <span>{chat.title}</span>
          {chat.routerLocked && <span class="route-label"><Icon name="lock" /> Маршрут закреплён</span>}
        </label>)}
      </fieldset>
      <button class="btn-primary" disabled={!choice || !selectedIds.size || busy}>Применить к выбранным чатам</button>
    </form>
  </Modal>
}

export function AccountQuotas({ account, driver = '' }: { account: Account | null; driver?: string }) {
  const windows = selectCardQuotas(driver, account?.quota)
  if (!windows.length) return <p class="quota-empty">Нет данных о лимитах</p>
  const updated = account?.quotaAt ? new Date(account.quotaAt).toLocaleString('ru', {
    dateStyle: 'short', timeStyle: 'short'
  }) : undefined
  return <div class={`quota-grid${driver === 'agy' ? ' quota-grid--agy' : ''}`} title={updated ? `Замер ${updated}` : undefined}>
    {windows.map(window => {
      const { label, windowMinutes, resetsAt } = window
      const remaining = windowRemainingPercent(window)
      const name = label ?? (windowMinutes === 300 ? '5ч' : windowMinutes === 10_080 ? 'Неделя' : 'Квота')
      const shortName = name === 'Неделя' ? 'Нед' : name
      const reset = resetsAt && new Date(resetsAt)
      const now = new Date()
      const resetLabel = reset && (reset.toDateString() === now.toDateString()
        ? reset.toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' })
        : reset.toLocaleDateString('ru', { day: '2-digit', month: '2-digit' }))
      const tone = remaining > 40 ? 'ok' : remaining >= 15 ? 'warn' : 'danger'
      return <div key={name} class={`quota-window quota-window--${tone}`}>
        <div class="quota-window__line">
          <strong title={`${name} · Осталось ${remaining}%`}>
            <span class="quota-window__name">{shortName}</span><span class="quota-window__percent"> · {remaining}%</span>
          </strong>
          {resetLabel && <time dateTime={resetsAt}>сброс {resetLabel}</time>}
        </div>
        <div class="quota-window__track" role="progressbar" aria-label={name}
          aria-valuenow={remaining} aria-valuemin={0} aria-valuemax={100}>
          <div class="quota-window__fill" style={{ width: `${remaining}%` }} />
        </div>
      </div>
    })}
  </div>
}

export function FolderControls({ folders, close, reload, report }: {
  folders: Folder[]; close: () => void; reload: () => Promise<unknown>; report: (error: unknown) => void
}) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  function update(action: () => Promise<unknown>, done?: () => void) {
    setBusy(true)
    void action().then(reload).then(done).catch(report).finally(() => setBusy(false))
  }
  return <Modal title="Папки чатов" close={close}>
    <div class="wave-dialog__body">
      <form class="stage1-form" onSubmit={event => {
        event.preventDefault()
        update(() => api.createFolder(name.trim()), () => setName(''))
      }}>
        <input aria-label="Название папки" placeholder="Название папки" value={name} required maxLength={100}
          onInput={event => setName(event.currentTarget.value)} />
        <button class="btn-primary" disabled={busy || !name.trim()}>Создать папку</button>
      </form>
      {folders.map(folder => <div key={folder.id} class="wave-list-row">
        <span>{folder.name}</span>
        <button class="text-btn danger-text" disabled={busy} onClick={() => update(() => api.deleteFolder(folder.id))}
          aria-label={`Удалить папку «${folder.name}»`}>Удалить</button>
      </div>)}
    </div>
  </Modal>
}

const queueCollapsedKey = 'cockpit.queueCollapsed'

export function WaitingQueue({ value, controls }: {
  value: QueueView
  controls?: { id: string; refresh: () => Promise<unknown>; report: (error: unknown) => void }
}) {
  const [edit, setEdit] = useState<{ ticket: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(queueCollapsedKey) === 'true' }
    catch { return false }
  })
  const selected = value.items.find(item => item.ticket === edit?.ticket)
  function toggleCollapsed() {
    setCollapsed(current => {
      const next = !current
      try { localStorage.setItem(queueCollapsedKey, String(next)) } catch {}
      return next
    })
  }
  async function change(action: (id: string) => Promise<unknown>) {
    if (!controls) return
    setBusy(true)
    try { await action(controls.id); await controls.refresh(); setEdit(null) }
    catch (error) { controls.report(error) }
    finally { setBusy(false) }
  }
  if (value.items.length === 0) return null

  return <section class={`waiting-queue${collapsed ? ' is-collapsed' : ''}`} aria-label="Очередь сообщений">
    <div class="wave-list-row">
      <button type="button" class="waiting-queue__toggle" aria-expanded={!collapsed}
        title={collapsed ? 'Развернуть очередь' : 'Свернуть очередь'} onClick={toggleCollapsed}>
        <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
        <strong>Очередь ({value.items.length}){value.paused && ' · На паузе'}</strong>
      </button>
      {controls && <button class="text-btn" disabled={busy}
        onClick={() => { void change(id => api.pauseQueue(id, !value.paused)) }}>
        {value.paused ? 'Возобновить очередь' : 'Пауза очереди'}
      </button>}
    </div>
    {!collapsed && <ol class="waiting-queue__items">
      {value.items.map(item => <li key={item.ticket} class="wave-list-row">
        <span title={item.text}>{item.urgent && '⚡ '}{item.text || 'Вложение'}</span>
        {controls && item.editable && <div class="wave-actions">
          <button class="icon-btn" aria-label="Редактировать ожидающее сообщение" title="Редактировать" disabled={busy}
            onClick={() => setEdit({ ticket: item.ticket, text: item.text })}>✎</button>
          <button class="icon-btn" aria-label="Отменить ожидающее сообщение" title="Отменить" disabled={busy}
            onClick={() => { void change(id => api.cancelQueued(id, item.ticket)) }}><Icon name="close" /></button>
        </div>}
      </li>)}
    </ol>}
    {edit && selected && <Modal title="Редактировать ожидающее сообщение" close={() => setEdit(null)}>
      <form class="wave-dialog__body" onSubmit={event => {
        event.preventDefault()
        void change(id => api.editQueued(id, edit.ticket, edit.text))
      }}>
        <textarea autoFocus aria-label="Текст ожидающего сообщения" rows={6} maxLength={100000} value={edit.text}
          onInput={event => setEdit({ ...edit, text: event.currentTarget.value })} />
        <button class="btn-primary" disabled={busy || (!edit.text.trim() && !selected.hasAttachments)}>Сохранить</button>
      </form>
    </Modal>}
  </section>
}

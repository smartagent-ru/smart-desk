import { useEffect, useRef, useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import type { ChatSummary, Folder, QueueView } from '../shared/protocol'
import { api } from './api'
import { Icon } from './components'

export function Modal({ title, close, children, full = false }: {
  title: string; close: () => void; children: ComponentChildren; full?: boolean
}) {
  const box = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = box.current!
    dialog.showModal()
    return () => { dialog.close() }
  }, [])
  return <dialog ref={box} class={`wave-dialog${full ? ' wave-dialog--full' : ''}`} aria-label={title}
    onCancel={event => { event.preventDefault(); close() }}>
    <div class="wave-dialog__header"><h2>{title}</h2>
      <button class="icon-btn" aria-label="Закрыть" title="Закрыть" onClick={close}><Icon name="close" /></button>
    </div>
    {children}
  </dialog>
}

export function ChatControls({ chat, folders, close, changed, copy, report }: {
  chat: ChatSummary; folders: Folder[]; close: () => void; changed: () => Promise<unknown>;
  copy: () => void; report: (error: unknown) => void
}) {
  const [title, setTitle] = useState(chat.title)
  const [removing, setRemoving] = useState(false)
  const [busy, setBusy] = useState(false)
  function change(action: () => Promise<unknown>, done?: () => void) {
    setBusy(true)
    void action().then(changed).then(done).catch(report).finally(() => setBusy(false))
  }
  return <Modal title="Управление чатом" close={close}>
    <div class="wave-dialog__body">
      <button class="btn-secondary" onClick={() => copy()}>Копировать ссылку на чат</button>
      {chat.owner && <>
        <form class="stage1-form" onSubmit={event => {
          event.preventDefault()
          change(() => api.updateChat(chat.id, { title }))
        }}>
          <input aria-label="Название чата" required maxLength={160} value={title}
            onInput={event => setTitle(event.currentTarget.value)} />
          <button class="btn-primary" disabled={busy || !title.trim() || title === chat.title}>Переименовать</button>
        </form>
        <label class="wave-field">Папка чата
          <select value={chat.folder ?? ''} disabled={busy}
            onChange={event => {
              const folder = event.currentTarget.value || null
              change(() => api.updateChat(chat.id, { folder }))
            }}>
            <option value="">Без папки</option>
            {folders.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
          </select>
        </label>
        <div class="wave-actions">
          <button class="btn-secondary" disabled={busy} onClick={() => change(() => api.updateChat(chat.id, { pinned: !chat.pinned }))}>
            {chat.pinned ? 'Открепить чат' : '📎 Закрепить чат'}
          </button>
          <button class="btn-secondary" disabled={busy} onClick={() => change(() => api.updateChat(chat.id, { archived: !chat.archived }), close)}>
            {chat.archived ? 'Восстановить из архива' : 'Архивировать'}
          </button>
          {removing ? <button class="btn-secondary danger-text" disabled={busy}
            onClick={() => change(() => api.deleteChat(chat.id), close)}>Подтвердить удаление</button> :
            <button class="btn-secondary danger-text" disabled={busy} onClick={() => setRemoving(true)}>Удалить чат</button>}
        </div>
      </>}
    </div>
  </Modal>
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

export function WaitingQueue({ id, value, refresh, report }: {
  id: string; value: QueueView; refresh: () => Promise<unknown>; report: (error: unknown) => void
}) {
  const [edit, setEdit] = useState<{ ticket: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const selected = value.items.find(item => item.ticket === edit?.ticket)
  async function change(action: () => Promise<unknown>) {
    setBusy(true)
    try { await action(); await refresh(); setEdit(null) }
    catch (error) { report(error) }
    finally { setBusy(false) }
  }
  return <section class="waiting-queue" aria-label="Очередь сообщений">
    <div class="wave-list-row">
      <strong>Очередь ({value.items.length}){value.paused && ' · На паузе'}</strong>
      <button class="text-btn" disabled={busy}
        onClick={() => { void change(() => api.pauseQueue(id, !value.paused)) }}>
        {value.paused ? 'Возобновить очередь' : 'Пауза очереди'}
      </button>
    </div>
    {value.items.length > 0 && <ol class="waiting-queue__items">
      {value.items.map(item => <li key={item.ticket} class="wave-list-row">
        <span title={item.text}>{item.urgent && '⚡ '}{item.text || 'Вложение'}</span>
        {item.editable && <div class="wave-actions">
          <button class="icon-btn" aria-label="Редактировать ожидающее сообщение" title="Редактировать" disabled={busy}
            onClick={() => setEdit({ ticket: item.ticket, text: item.text })}>✎</button>
          <button class="icon-btn" aria-label="Отменить ожидающее сообщение" title="Отменить" disabled={busy}
            onClick={() => { void change(() => api.cancelQueued(id, item.ticket)) }}><Icon name="close" /></button>
        </div>}
      </li>)}
    </ol>}
    {edit && selected && <Modal title="Редактировать ожидающее сообщение" close={() => setEdit(null)}>
      <form class="wave-dialog__body" onSubmit={event => {
        event.preventDefault()
        void change(() => api.editQueued(id, edit.ticket, edit.text))
      }}>
        <textarea autoFocus aria-label="Текст ожидающего сообщения" rows={6} maxLength={100000} value={edit.text}
          onInput={event => setEdit({ ...edit, text: event.currentTarget.value })} />
        <button class="btn-primary" disabled={busy || (!edit.text.trim() && !selected.hasAttachments)}>Сохранить</button>
      </form>
    </Modal>}
  </section>
}

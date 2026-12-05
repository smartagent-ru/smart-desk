import { useEffect, useState } from 'preact/hooks'
import { userRoles, type AllowedChats, type ChatSummary, type UserAccount, type UserProfile, type UserRole } from '../shared/protocol'
import { api, ApiError } from './api'
import { Icon } from './components'
import { Modal } from './wave-controls'

export const roleLabels: Record<UserRole, string> = { admin: 'Админ', member: 'Участник', viewer: 'Просмотр' }
const roleOptions: Record<UserRole, string> = { admin: 'Администратор', member: 'Писать и смотреть', viewer: 'Только смотреть' }

function errorText(error: unknown) {
  if (error instanceof ApiError) {
    if (error.message === 'Username already exists') return 'Этот логин уже занят'
    if (error.message === 'At least one active administrator is required') return 'В системе должен остаться активный администратор'
    if (error.message === 'Invalid username') return 'В логине можно использовать буквы, цифры и символы _.@-'
    if (error.status === 401) return 'Неверный логин или пароль'
  }
  return 'Не удалось выполнить операцию. Попробуйте ещё раз.'
}

export function Login({ signedIn, back }: { signedIn: (user: UserProfile) => void; back?: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return <main class="login-screen">
    <form class="account-form login-card" onSubmit={event => {
      event.preventDefault()
      const fields = new FormData(event.currentTarget)
      setBusy(true)
      setError('')
      void api.login(String(fields.get('username')), String(fields.get('password'))).then(signedIn)
        .catch(error => setError(errorText(error))).finally(() => setBusy(false))
    }}>
      <div class="brand"><span class="brand__mark"><Icon name="panel" /></span><span class="brand__name">Cockpit Lite</span></div>
      <h1>Вход в аккаунт</h1>
      <label class="wave-field">Логин<input name="username" autocomplete="username" required maxLength={128} /></label>
      <label class="wave-field">Пароль<input name="password" type="password" autocomplete="current-password" required maxLength={1024} /></label>
      {error && <p class="account-error" role="alert">{error}</p>}
      <button class="btn-primary" disabled={busy}>Войти</button>
      {back && <button type="button" class="text-btn" disabled={busy} onClick={back}>Войти через прокси</button>}
    </form>
  </main>
}

function AccountFields({ chats, current, role, allowedChats, changeRole, changeChats }: {
  chats: ChatSummary[]; current?: UserAccount; role: UserRole; allowedChats: AllowedChats
  changeRole: (role: UserRole) => void; changeChats: (chats: AllowedChats) => void
}) {
  return <>
    <label class="wave-field">Уровень доступа<select name="role" value={role}
      onChange={event => changeRole(event.currentTarget.value as UserRole)}>
      {userRoles.map(role => <option key={role} value={role}>{roleOptions[role]}</option>)}
    </select></label>
    {role !== 'admin' && <fieldset class="account-chats">
      <legend>Доступ к чатам</legend>
      <label><input type="checkbox" checked={allowedChats === 'all'}
        onChange={event => changeChats(event.currentTarget.checked ? 'all' : [])} />Все чаты</label>
      {allowedChats !== 'all' && <div class="account-chats__list">
        {chats.map(chat => <label key={chat.id}><input type="checkbox" checked={allowedChats.includes(chat.id)}
          onChange={event => changeChats(event.currentTarget.checked ? [...allowedChats, chat.id]
            : allowedChats.filter(id => id !== chat.id))} />{chat.title}</label>)}
        {!chats.length && <span class="field-label">Чатов пока нет</span>}
      </div>}
    </fieldset>}
    {current && <label class="carry-context"><input type="checkbox" name="disabled"
      defaultChecked={current.disabledAt !== null} />Отключить аккаунт</label>}
  </>
}

function UserForm({ chats, current, busy, save, cancel }: {
  chats: ChatSummary[]; current?: UserAccount; busy: boolean; cancel: () => void
  save: (action: () => Promise<unknown>) => void
}) {
  const [role, setRole] = useState<UserRole>(current?.role ?? 'member')
  const [allowedChats, setAllowedChats] = useState<AllowedChats>(current?.allowedChats ?? 'all')
  return <form class="account-form" onSubmit={event => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const displayName = String(fields.get('displayName'))
    const password = String(fields.get('password'))
    save(() => current ? api.updateUser(current.id, { displayName, role, allowedChats, disabled: fields.has('disabled'),
      ...(password && { password }) })
      : api.createUser({ username: String(fields.get('username')), displayName, password, role, allowedChats }))
  }}>
    {!current && <label class="wave-field">Логин<input name="username" autocomplete="off" required maxLength={128} /></label>}
    <label class="wave-field">Имя в чате<input name="displayName" required maxLength={160} defaultValue={current?.displayName} /></label>
    <label class="wave-field">{current ? 'Новый пароль' : 'Пароль'}
      <input name="password" type="password" autocomplete="new-password" required={!current} maxLength={1024} />
    </label>
    <AccountFields chats={chats} current={current} role={role} allowedChats={allowedChats} changeRole={setRole} changeChats={setAllowedChats} />
    <div class="wave-actions">
      <button class="btn-primary" disabled={busy}>{current ? 'Сохранить' : 'Создать пользователя'}</button>
      {current && <button type="button" class="btn-secondary" onClick={cancel}>Отмена</button>}
    </div>
  </form>
}

export function UserManager({ chats, close }: { chats: ChatSummary[]; close: () => void }) {
  const [users, setUsers] = useState<UserAccount[]>([])
  const [editing, setEditing] = useState<UserAccount>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [formKey, setFormKey] = useState(0)
  async function load() { setUsers(await api.users()) }
  useEffect(() => { void load().catch(error => setError(errorText(error))) }, [])
  function save(action: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    void action().then(() => {
      setEditing(undefined)
      setFormKey(key => key + 1)
      return load()
    }).catch(error => setError(errorText(error))).finally(() => setBusy(false))
  }
  return <Modal title="Пользователи" close={close} className="accounts-dialog">
    <div class="wave-dialog__body accounts-dialog__body">
      {error && <p class="account-error" role="alert">{error}</p>}
      <ul class="account-list">
        {users.map(user => <li key={user.id}>
          <div class="account-list__identity"><strong>{user.displayName}</strong><span>{user.username}</span>
            <span class="account-role">{roleLabels[user.role]}</span>{user.disabledAt !== null && <span>Отключён</span>}
          </div>
          <div class="account-list__grants">{user.role === 'admin' || user.allowedChats === 'all' ? 'Все чаты' :
            user.allowedChats.map(id => chats.find(chat => chat.id === id)?.title ?? id).join(', ') || 'Нет выбранных чатов'}</div>
          <div class="wave-actions">
            <button class="text-btn" aria-label={`Изменить ${user.username}`} disabled={busy} onClick={() => setEditing(user)}>Изменить</button>
            <button class="text-btn danger-text" aria-label={`Удалить ${user.username}`} disabled={busy} onClick={() => {
              if (window.confirm(`Удалить пользователя «${user.displayName}»?`)) save(() => api.deleteUser(user.id))
            }}>Удалить</button>
          </div>
        </li>)}
      </ul>
      <h3>{editing ? `Редактирование · ${editing.username}` : 'Новый пользователь'}</h3>
      <UserForm key={editing?.id ?? formKey} chats={chats} current={editing} busy={busy} save={save} cancel={() => setEditing(undefined)} />
    </div>
  </Modal>
}

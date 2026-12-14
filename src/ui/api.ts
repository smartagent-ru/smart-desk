import type { Account, AttachmentInfo, BulkResult, ChatSummary, DelegateRun, Draft, Folder, Goal, HistoryMessage, HistoryPage, JumpMode, ProcessProbe, QueueView, Receipt, ScheduledMessage, NewUser, UserAccount, UserPatch, UserProfile } from '../shared/protocol'
import type { TtsProviderInfo, TtsProviderInput, TtsSpeech } from '../shared/tts'

export type Profile = { id: string; label: string; model: string | null; effort: string | null; driver: string; account: Account | null
  models: { id: string | null; capabilities: { images: boolean; contextUsage: boolean; efforts: string[] } }[] }
export class ApiError extends Error {
  constructor(public readonly status: number, public readonly data: Record<string, unknown>) {
    super(typeof data.error === 'string' ? data.error : `HTTP ${status}`)
  }
}
async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await responseFor(path, method, body, signal)
  return await response.json() as T
}
async function responseFor(path: string, method: string, body?: unknown, signal?: AbortSignal) {
  const blob = body instanceof Blob
  const response = await fetch(path, { method, signal, cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': blob ? 'application/octet-stream' : 'application/json' },
    body: body === undefined ? undefined : blob ? body : JSON.stringify(body) })
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/api/auth/')) window.dispatchEvent(new Event('cockpit:unauthorized'))
    throw new ApiError(response.status, await response.json().catch(() => ({})))
  }
  return response
}
const chat = (id: string) => `/api/chats/${encodeURIComponent(id)}`
const ttsProviders = '/api/tts/providers'
export const imageUrl = (id: string) => `/api/attachments/${encodeURIComponent(id)}`
export const api = {
  me: () => request<UserProfile>('/api/auth/me'),
  ttsProviders: () => request<TtsProviderInfo[]>(ttsProviders),
  addTtsProvider: (input: TtsProviderInput) => request<TtsProviderInfo>(ttsProviders, 'POST', input),
  updateTtsProvider: (id: string, input: Partial<TtsProviderInput>) =>
    request<TtsProviderInfo>(ttsProviders + '/' + encodeURIComponent(id), 'PATCH', input),
  deleteTtsProvider: (id: string) => request(ttsProviders + '/' + encodeURIComponent(id), 'DELETE'),
  speak: async (input: TtsSpeech, signal: AbortSignal) =>
    (await responseFor('/api/tts/speak', 'POST', input, signal)).blob(),
  login: (username: string, password: string) => request<UserProfile>('/api/auth/login', 'POST', { username, password }),
  logout: () => request<{ loggedOut: boolean; proxyAvailable: boolean }>('/api/auth/logout', 'POST'),
  users: () => request<UserAccount[]>('/api/users'),
  createUser: (input: NewUser) => request<UserAccount>('/api/users', 'POST', input),
  updateUser: (id: string, input: UserPatch) => request<UserAccount>('/api/users/' + encodeURIComponent(id), 'PATCH', input),
  deleteUser: (id: string) => request('/api/users/' + encodeURIComponent(id), 'DELETE'),
  chats: () => request<ChatSummary[]>('/api/chats'),
  folders: () => request<Folder[]>('/api/folders'),
  reorderChats: (folderId: string | null, orderedIds: string[]) =>
    request('/api/chats/reorder', 'POST', { folderId, orderedIds }),
  createFolder: (name: string) => request<Folder>('/api/folders', 'POST', { name }),
  deleteFolder: (id: string) => request('/api/folders/' + encodeURIComponent(id), 'DELETE'),
  updateChat: (id: string, patch: { title?: string; folder?: string | null; pinned?: boolean; archived?: boolean; routerLocked?: boolean }) =>
    request<ChatSummary>(chat(id), 'PATCH', patch),
  deleteChat: (id: string) => request(chat(id), 'DELETE'),
  jump: (id: string, mode: JumpMode, direction: 'up' | 'down', from?: string) =>
    request<{ messageId: string | null }>(chat(id) + '/jump?' + new URLSearchParams({ mode, direction, ...(from && { from }) })),
  queue: (id: string) => request<QueueView>(chat(id) + '/queue'),
  pauseQueue: (id: string, paused: boolean) => request<QueueView>(chat(id) + '/queue/pause', 'POST', { paused }),
  editQueued: (id: string, ticket: string, text: string) =>
    request<Receipt>(chat(id) + '/queue/' + encodeURIComponent(ticket), 'PATCH', { text }),
  cancelQueued: (id: string, ticket: string) => request<Receipt>(chat(id) + '/queue/' + encodeURIComponent(ticket), 'DELETE'),
  profiles: (quotas = false) => request<Profile[]>('/api/profiles' + (quotas ? '?quotas=1' : '')),
  bulkModels: (input: { profileId: string; model: string | null; effort?: string; chatIds: string[] }) =>
    request<BulkResult>('/api/models/bulk', 'POST', input),
  restart: (id: string) => request<{ restarted: boolean }>(chat(id) + '/restart', 'POST'),
  scheduled: (id: string) => request<ScheduledMessage[]>(chat(id) + '/scheduled'),
  schedule: (id: string, input: { text: string; runAt: number; attachments: string[]; quoteId?: string; draftRevision?: number }) =>
    request<ScheduledMessage>(chat(id) + '/scheduled', 'POST', input),
  cancelSchedule: (id: string, item: string) =>
    request<ScheduledMessage>(chat(id) + '/scheduled/' + encodeURIComponent(item), 'DELETE'),
  create: (title: string, profileId: string) => request<ChatSummary>('/api/chats', 'POST', { title, profileId }),
  setProfile: (id: string, profileId: string,
    options: { effort?: string | null; model?: string | null; carryContext?: boolean; routerLocked?: boolean }) =>
    request<ChatSummary>(chat(id) + '/profile', 'PUT', { profileId, ...options }),
  prefs: (id: string, prefs: { seen?: boolean; pinned?: boolean }) =>
    request<ChatSummary>(chat(id) + '/preferences', 'PUT', prefs),
  setUnread: (id: string, unread: boolean) =>
    request<ChatSummary>(chat(id) + '/unread', 'POST', { unread }),
  bridge: (id: string, bridgeEnabled: boolean) => request<ChatSummary>(chat(id) + '/prefs', 'PATCH', { bridgeEnabled }),
  messages: (id: string, options: Record<string, string> = {}, signal?: AbortSignal) =>
    request<HistoryPage>(chat(id) + '/messages?' + new URLSearchParams(options), 'GET', undefined, signal),
  send: (id: string, input: { clientMessageId: string; text: string; attachments: string[];
    quoteId?: string; draftRevision?: number; urgent?: boolean }) =>
    request<Receipt & { message?: HistoryMessage }>(chat(id) + '/messages', 'POST', input),
  retry: (id: string, ticket: string, confirm: boolean) =>
    request<Receipt>(chat(id) + '/retry/' + encodeURIComponent(ticket), 'POST', { confirm }),
  stop: (id: string, ticket: string) => request(chat(id) + '/stop', 'POST', { ticket }),
  probe: (id: string) => request<ProcessProbe | null>(chat(id) + '/probe'),
  draft: (id: string) => request<Draft>(chat(id) + '/draft'),
  saveDraft: (id: string, draft: Draft) => request<Draft>(chat(id) + '/draft', 'PUT', {
    revision: draft.revision, text: draft.text, quoteId: draft.quote?.messageId, attachments: draft.attachments
  }),
  upload: (file: File) => request<AttachmentInfo>('/api/attachments?' + new URLSearchParams({ name: file.name }), 'POST', file),
  attachmentInfo: (id: string) => request<AttachmentInfo>(imageUrl(id) + '/info'),
  goal: (id: string, refresh = false) => request<Goal | null>(chat(id) + '/goal' + (refresh ? '?refresh=1' : '')),
  setGoal: (id: string, goal: Pick<Goal, 'text' | 'status'>) => request<Goal>(chat(id) + '/goal', 'POST', goal),
  goalAction: (id: string, action: 'clear' | 'pause' | 'resume') =>
    request<Goal | null>(chat(id) + '/goal/' + action, 'POST'),
  approval: (id: string, requestId: string, decision: 'allow' | 'deny') =>
    request(chat(id) + '/approval', 'POST', { requestId, decision }),
  delegates: (id: string) => request<DelegateRun[]>(chat(id) + '/delegates')
}

import type { Account, ChatSummary, Delegate, Draft, Goal, HistoryMessage, Receipt } from '../shared/protocol'

export type Page = { messages: HistoryMessage[]; cursor: string | null; nextCursor: string | null }
export type Profile = { id: string; label: string; model: string | null; effort: string | null; driver: string; account: Account | null
  models: { id: string | null; capabilities: { images: boolean; contextUsage: boolean; efforts: string[] } }[] }
export class ApiError extends Error {
  constructor(public readonly status: number, public readonly data: Record<string, unknown>) {
    super(typeof data.error === 'string' ? data.error : `HTTP ${status}`)
  }
}
async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const blob = body instanceof Blob
  const response = await fetch(path, { method, signal, cache: 'no-store',
    headers: body === undefined ? undefined : { 'Content-Type': blob ? body.type || 'application/octet-stream' : 'application/json' },
    body: body === undefined ? undefined : blob ? body : JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new ApiError(response.status, data)
  return data as T
}
const chat = (id: string) => `/api/chats/${encodeURIComponent(id)}`
export const imageUrl = (id: string) => `/api/attachments/${encodeURIComponent(id)}`
export const api = {
  health: () => request<{ user: string }>('/api/health'),
  chats: () => request<ChatSummary[]>('/api/chats'),
  profiles: () => request<Profile[]>('/api/profiles'),
  create: (title: string, profileId: string) => request<ChatSummary>('/api/chats', 'POST', { title, profileId }),
  profile: (id: string, profileId: string, options: { effort?: string | null; model?: string | null; carryContext?: boolean }) =>
    request<ChatSummary>(chat(id) + '/profile', 'PUT', { profileId, ...options }),
  prefs: (id: string, prefs: { seen?: boolean; pinned?: boolean }) =>
    request<ChatSummary>(chat(id) + '/preferences', 'PUT', prefs),
  messages: (id: string, options: Record<string, string> = {}, signal?: AbortSignal) =>
    request<Page>(chat(id) + '/messages?' + new URLSearchParams(options), 'GET', undefined, signal),
  send: (id: string, input: { clientMessageId: string; text: string; attachments: string[];
    quoteId?: string; draftRevision?: number }) => request<Receipt>(chat(id) + '/messages', 'POST', input),
  retry: (id: string, ticket: string, confirm: boolean) =>
    request<Receipt>(chat(id) + '/retry/' + encodeURIComponent(ticket), 'POST', { confirm }),
  stop: (id: string, ticket: string) => request(chat(id) + '/stop', 'POST', { ticket }),
  draft: (id: string) => request<Draft>(chat(id) + '/draft'),
  saveDraft: (id: string, draft: Draft) => request<Draft>(chat(id) + '/draft', 'PUT', {
    revision: draft.revision, text: draft.text, quoteId: draft.quote?.messageId, attachments: draft.attachments
  }),
  upload: (file: File) => request<{ id: string }>('/api/attachments', 'POST', file),
  goal: (id: string, refresh = false) => request<Goal | null>(chat(id) + '/goal' + (refresh ? '?refresh=1' : '')),
  setGoal: (id: string, goal: Pick<Goal, 'text' | 'status'>) => request<Goal>(chat(id) + '/goal', 'POST', goal),
  goalAction: (id: string, action: 'clear' | 'pause' | 'resume') =>
    request<Goal | null>(chat(id) + '/goal/' + action, 'POST'),
  approval: (id: string, requestId: string, decision: 'allow' | 'deny') =>
    request(chat(id) + '/approval', 'POST', { requestId, decision }),
  delegates: (id: string) => request<Delegate[]>(chat(id) + '/delegates')
}

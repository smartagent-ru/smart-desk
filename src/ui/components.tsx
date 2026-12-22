import { Marked } from 'marked'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { absoluteFilePath } from '../shared/protocol'
import { estimateProgress } from '../core/activity'
import type { AttachmentInfo, HistoryMessage, LiveStatus, ProcessProbe, Receipt } from '../shared/protocol'
import { imageUrl } from './api'
import { extractLocalImagePaths, isImagePath, resolveLocalFileHref } from './inline-images'
import type { LightboxImage } from './lightbox'

const paths = {
  menu: 'M3.5 5.5h13M3.5 10h13M3.5 14.5h9',
  close: 'M5 5l10 10M15 5L5 15', back: 'M12.5 4.5L7 10l5.5 5.5',
  search: 'M13.5 13.5L17 17M15 9a6 6 0 1 1-12 0 6 6 0 0 1 12 0',
  send: 'M10 15.5V4.5M5.5 9L10 4.5 14.5 9', down: 'M5.5 7.5L10 12l4.5-4.5',
  clock: 'M17.5 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0ZM10 5.5V10l3 2',
  lock: 'M6.5 9V6.5a3.5 3.5 0 0 1 7 0V9M5 9h10v8H5zM10 12v2',
  more: 'M10 4h.01M10 10h.01M10 16h.01',
  plus: 'M10 4v12M4 10h12',
  panel: 'M12.5 4v12M5 4h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 15 16H5a2.5 2.5 0 0 1-2.5-2.5v-7A2.5 2.5 0 0 1 5 4Z',
  sidebar: 'M7.5 4v12M5 4h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 15 16H5a2.5 2.5 0 0 1-2.5-2.5v-7A2.5 2.5 0 0 1 5 4Z',
  image: 'M3 13l3.5 2 4.5-4 6 4m-12-11h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm4 4a1 1 0 1 1-2 0 1 1 0 0 1 2 0',
  sun: 'M14 10a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm-4-7v1m0 12v1M3 10h1m12 0h1M5 5l1 1m8 8 1 1M5 15l1-1m8-8 1-1',
  bubble: 'M17.5 10a7.5 7.5 0 0 1-10.7 6.8L2 18l1.2-4.8A7.5 7.5 0 1 1 17.5 10Z',
  folder: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h3.6l1.4 1.5h6A1.5 1.5 0 0 1 17 8v6.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5v-8Z',
  users: 'M7.5 10a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm6 0a2 2 0 1 0 0-4m-10 9.5a4 4 0 0 1 8 0m2-4a3.5 3.5 0 0 1 3.5 3.5',
  volume: 'M3.5 8.5h2.5l3.5-3v9l-3.5-3H3.5v-3Zm9.5-1a4 4 0 0 1 0 5m2.3-7.2a7 7 0 0 1 0 9.4',
  layers: 'M10 3.5 17 7l-7 3.5L3 7l7-3.5ZM3 10.5 10 14l7-3.5M3 14l7 3.5 7-3.5',
  filter: 'M3.5 5h13L11.5 10.5v4.5l-3 1.5v-6L3.5 5Z',
  refresh: 'M16.5 10a6.5 6.5 0 1 1-1.6-4.3M16.5 3.5v3.2h-3.2',
  swap: 'M4 7.5h11m0 0-2.5-2.5M15 7.5 12.5 10M16 12.5H5m0 0L7.5 10M5 12.5 7.5 15',
  logout: 'M8 16.5H5a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 5 3.5h3m4.5 9.5 3.5-3-3.5-3M16 10H8',
  link: 'M8.5 11.5l3-3M10.5 6.5l1.4-1.4a3 3 0 1 1 4.2 4.2l-1.4 1.4M9.5 13.5l-1.4 1.4a3 3 0 1 1-4.2-4.2l1.4-1.4',
  edit: 'M13.5 3.5l3 3L7 16H4v-3l9.5-9.5Z',
  pin: 'M12.5 3.5l4 4-2 2-1 3.5-3-3-4 4-1-1 4-4-3-3 3.5-1 2-2Z',
  copy: 'M7.5 7.5h8a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 6 16V9a1.5 1.5 0 0 1 1.5-1.5ZM4.5 12.5H4A1.5 1.5 0 0 1 2.5 11V4A1.5 1.5 0 0 1 4 2.5h7A1.5 1.5 0 0 1 12.5 4v.5',
  compress: 'M4 7.5h12M4 12.5h12M10 3v4.5m0 0-2-2m2 2 2-2M10 17v-4.5m0 0-2 2m2-2 2 2',
  play: 'M6.5 4.5l9 5.5-9 5.5v-11Z',
  archive: 'M3.5 4.5h13v3h-13v-3ZM4.5 7.5v8a1.5 1.5 0 0 0 1.5 1.5h8a1.5 1.5 0 0 0 1.5-1.5v-8M8.5 11h3',
  trash: 'M4 5.5h12M8 5.5V4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M5.5 5.5l.8 10.2a1.5 1.5 0 0 0 1.5 1.3h4.4a1.5 1.5 0 0 0 1.5-1.3l.8-10.2M8.5 9v5M11.5 9v5',
  check: 'M4.5 10.5l3.5 3.5 7.5-8'
} as const
export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor"
    stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>
}

const clock = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' })
const weekdays = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб']
const longDay = new Intl.DateTimeFormat('ru', { weekday: 'long', day: 'numeric', month: 'long' })
const fullDay = new Intl.DateTimeFormat('ru', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
const numericDay = new Intl.DateTimeFormat('ru', { day: '2-digit', month: '2-digit' })
const numericDate = new Intl.DateTimeFormat('ru', { day: '2-digit', month: '2-digit', year: 'numeric' })
export const time = (at: number) => clock.format(at)

function relativeDay(value: Date, now: Date) {
  const sameDay = (other: Date) => value.getFullYear() === other.getFullYear() &&
    value.getMonth() === other.getMonth() && value.getDate() === other.getDate()
  if (sameDay(now)) return 'сегодня'
  const yesterday = new Date(now.getTime())
  yesterday.setDate(yesterday.getDate() - 1)
  if (sameDay(yesterday)) return 'вчера'
}

export function date(at: number, now = new Date()) {
  const value = new Date(at)
  const relative = relativeDay(value, now)
  if (relative) return `${relative[0].toUpperCase()}${relative.slice(1)} · ${longDay.format(value)}`
  return fullDay.format(value)
}

export function messageTime(at: number, now = new Date()) {
  const value = new Date(at)
  const formatter = value.getFullYear() === now.getFullYear() ? numericDay : numericDate
  const day = relativeDay(value, now) ?? `${weekdays[value.getDay()]} ${formatter.format(value)}`
  return `${day}, ${time(at)}`
}

export function chatTime(at: number, now = new Date()) {
  const value = new Date(at)
  const relative = relativeDay(value, now)
  if (relative === 'сегодня') return time(at)
  return relative ?? `${weekdays[value.getDay()]} ${numericDay.format(value)}`
}
export const duration = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':')
}
const escape = (text: string) => text.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char)
const plainLink = new RegExp(`https?://[^\\s<>()"'\\x60]+|${absoluteFilePath.source}`, 'gu')
export const fileUrl = (path: string) => '/api/files?' + new URLSearchParams({ path })
function fileReference(path: string, label: string) {
  const rawUrl = fileUrl(path)
  const url = escape(rawUrl)
  const fullPath = escape(path)
  const name = path.split('/').filter(Boolean).at(-1) ?? path
  const lightboxAttrs = isImagePath(path)
    ? ` data-lightbox-src="${url}" data-lightbox-alt="${escape(name)}" data-lightbox-download="${url}&amp;download=1"`
    : ''
  return `<span class="file-reference"><a href="${url}" target="_blank" rel="noopener noreferrer" title="${fullPath}"${lightboxAttrs}>${label}</a>` +
    `<a class="msg-action-btn" href="${url}&amp;download=1" download aria-label="Скачать файл" title="Скачать файл"><span aria-hidden="true">⬇</span></a>` +
    `<button type="button" class="msg-action-btn" data-copy-path="${fullPath}" aria-label="Копировать путь" title="Копировать путь">` +
    '<svg viewBox="0 0 20 20" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M7 13H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v2"/></svg></button></span>'
}
const webLink = (url: string, label: string) =>
  `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`

function plainText(value: string) {
  let html = ''
  let offset = 0
  for (const match of value.matchAll(plainLink)) {
    const raw = match[0]
    const web = raw.startsWith('http')
    const link = raw.replace(/[.,!?;:]+$/, '')
    html += escape(value.slice(offset, match.index))
    html += web ? webLink(link, escape(link)) : fileReference(link, escape(link))
    html += escape(raw.slice(link.length))
    offset = match.index + raw.length
  }
  return '<p>' + html + escape(value.slice(offset)) + '</p>'
}
const markdown = new Marked({
  extensions: [{
    name: 'absolutePath', level: 'inline',
    start(src) { return src.search(absoluteFilePath) },
    tokenizer(src) {
      if (this.lexer.state.inLink) return
      const match = absoluteFilePath.exec(src)
      if (match?.index === 0) {
        const clean = match[0].replace(/[.,!?;:]+$/, '')
        return { type: 'absolutePath', raw: clean }
      }
    },
    renderer(token) { return fileReference(token.raw, escape(token.raw)) }
  }],
  renderer: {
    html(token) { return escape(token.raw) },
    image(token) {
      const alt = token.text?.trim() || ''
      const localPath = resolveLocalFileHref(token.href)
      if (localPath) {
        const name = localPath.split('/').filter(Boolean).at(-1) ?? localPath
        return fileReference(localPath, escape(alt || name))
      }
      try {
        const url = new URL(token.href)
        if (url.protocol === 'https:' || url.protocol === 'http:') {
          const safeUrl = escape(url.href)
          const safeAlt = escape(alt || url.href)
          return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" data-lightbox-src="${safeUrl}" data-lightbox-alt="${safeAlt}">${safeAlt}</a>`
        }
      } catch { /* malformed or relative image */ }
      return escape(token.text)
    },
    link(token) {
      const title = this.parser.parseInline(token.tokens)
      const localPath = resolveLocalFileHref(token.href)
      if (localPath) {
        const name = localPath.split('/').filter(Boolean).at(-1) ?? localPath
        const label = token.href.startsWith('file:') ? escape(name) : (title || escape(name))
        return fileReference(localPath, label)
      }
      try {
        const url = new URL(token.href)
        if (url.protocol === 'https:' || url.protocol === 'http:') {
          return webLink(url.href, title)
        }
      } catch { /* malformed or relative link */ }
      return title
    },
    code(token) {
      return `<div class="code-block"><div class="code-block__head"><span class="code-block__lang">${escape(token.lang ?? '')}</span><button type="button" class="code-block__copy" data-copy-code>Копировать</button></div><pre><code>${escape(token.text)}</code></pre></div>`
    },
    table(token) {
      const header = token.header.map((cell, i) => {
        const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : ''
        return `<th${align}>${this.parser.parseInline(cell.tokens)}</th>`
      }).join('')
      const body = token.rows.map(row =>
        `<tr>${row.map((cell, i) => {
          const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : ''
          return `<td${align}>${this.parser.parseInline(cell.tokens)}</td>`
        }).join('')}</tr>`
      ).join('')
      return `<div class="table-wrap"><table><thead><tr>${header}</tr></thead>${body ? `<tbody>${body}</tbody>` : ''}</table></div>`
    }
  }
})
export function renderMessageHtml(value: string, rich = false, path = false): string {
  return path ? fileReference(value, escape(value)) : rich ? markdown.parse(value, { async: false }) : plainText(value)
}

function LinkedText({ value, copy, showImage, rich = false, path = false }: {
  value: string; copy: (value: string) => void; showImage?: (image: LightboxImage) => void; rich?: boolean; path?: boolean
}) {
  return <div class="msg__text" onClick={event => {
    const target = event.target as Element
    const button = target.closest('[data-copy-code]')
    if (button) copy(button.closest('.code-block')?.querySelector('code')?.textContent ?? '')
    const file = target.closest<HTMLElement>('[data-copy-path]')
    if (file?.dataset.copyPath) copy(file.dataset.copyPath)
    const lightboxLink = target.closest<HTMLElement>('[data-lightbox-src]')
    if (lightboxLink?.dataset.lightboxSrc && showImage && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
      event.preventDefault()
      showImage({
        src: lightboxLink.dataset.lightboxSrc,
        alt: lightboxLink.dataset.lightboxAlt || lightboxLink.textContent?.trim() || 'Изображение',
        downloadUrl: lightboxLink.dataset.lightboxDownload || undefined,
      })
    }
  }} dangerouslySetInnerHTML={{ __html: renderMessageHtml(value, rich, path) }} />
}

const collapseMinChars = 3500
const collapseMinHeight = 1100

function MessageBody({ entry, copy, showImage, expanded, toggleExpanded }: {
  entry: HistoryMessage; copy: (text: string) => void; showImage: (image: LightboxImage) => void; expanded: boolean; toggleExpanded: () => void
}) {
  const content = useRef<HTMLDivElement>(null)
  const [long, setLong] = useState(false)
  useLayoutEffect(() => {
    const element = content.current!
    const measure = () => setLong(entry.text.length > collapseMinChars && element.getBoundingClientRect().height > collapseMinHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [entry.text])
  const collapsed = long && !expanded
  const bodyId = `msg-body-${entry.id}`
  return <>
    <div id={bodyId} class={`msg__body${collapsed ? ' is-collapsed' : ''}`} onFocusCapture={event => {
      const target = event.target as HTMLElement
      if (collapsed && target.getBoundingClientRect().bottom > event.currentTarget.getBoundingClientRect().bottom - 32) {
        toggleExpanded()
      }
    }}>
      <div class="msg__body-content" ref={content}>
        <LinkedText value={entry.text} copy={copy} showImage={showImage} rich={entry.role === 'assistant'} />
      </div>
    </div>
    {long && <button type="button" class="text-btn msg__body-toggle" aria-controls={bodyId}
      aria-expanded={expanded} onClick={toggleExpanded}>{expanded ? 'Свернуть' : 'Развернуть'}</button>}
  </>
}

function ReceiptView({ receipt, retry }: { receipt: Receipt; retry?: (receipt: Receipt) => void }) {
  const delivered = receipt.status === 'delivered'
  const finished = receipt.outcome !== 'pending'
  const labels = {
    queued: ['◷', 'В очереди', 'queued'], dispatching: ['↗', 'Передаём движку', 'queued'],
    delivered: ['✓', finished ? 'Доставлено' : 'Получено движком', finished ? 'delivered' : 'received'],
    uncertain: ['⚠', 'Спорная доставка', 'uncertain'], cancelled: ['×', 'Отменено в очереди', 'queued']
  }
  const [icon, label, style] = labels[receipt.status]
  return <>
    <span class={`receipt receipt--${style}`} title={receipt.ticket}>
      <span aria-hidden="true">{icon}</span><span>{label}</span>
      {delivered && receipt.outcome === 'interrupted' && ' · Ход прерван'}
      {delivered && receipt.outcome === 'failed' && ' · Ошибка хода'}
    </span>
    {receipt.status === 'uncertain' && retry && <button class="retry-btn" onClick={() => retry(receipt)}>Повторить</button>}
  </>
}
export function isImageId(id: string) { return /\.(?:png|jpe?g|gif|webp)$/i.test(id) }

export function isImageAttachment(id: string, info?: AttachmentInfo) {
  return isImageId(id) || Boolean(info?.mime?.startsWith('image/')) || Boolean(info?.name && isImageId(info.name))
}

export function fileLabel(id: string, info?: AttachmentInfo) {
  return info?.name ?? `Документ · ${id.split('.').at(-1)?.toUpperCase()}`
}

export function Message({ entry, jump, reply, retry, showImage, copy, copyLink, read, expanded, toggleExpanded, speak, speaking }: {
  entry: HistoryMessage; jump: (id: string) => void; reply?: (entry: HistoryMessage) => void
  retry?: (entry: Receipt) => void; showImage: (image: LightboxImage) => void; copy: (text: string) => void; copyLink: (id: string) => void
  read: boolean; expanded: boolean; toggleExpanded: () => void; speak: () => void; speaking: boolean
}) {
  const [brokenPaths, setBrokenPaths] = useState<Record<string, true>>({})
  const inlineImages = useMemo(() => (entry.text ? extractLocalImagePaths(entry.text) : []), [entry.text])
  const visibleInlineImages = inlineImages.filter(path => !brokenPaths[path])
  const kind = entry.senderKind
  const label = {
    human: entry.senderLabel || 'Вы', agent: 'Агент',
    script: `🤖 ${entry.senderLabel || 'Скрипт'}`, chat: `✉️ ${entry.senderLabel || 'Другой чат'}`
  }[kind]
  return <article id={`msg-${entry.id}`} data-msg-id={entry.id} tabIndex={-1}
      class={`msg msg--${kind === 'human' ? 'user' : kind === 'agent' ? 'assistant' : kind}${speaking ? ' is-speaking' : ''}`}>
    <div class="msg__meta-top"><span class="msg__author">{label}</span>
      {kind === 'script' && entry.senderSource && <div class="msg__sender-source">
        <LinkedText value={entry.senderSource} copy={copy} showImage={showImage} path={entry.senderSource.startsWith('/')} />
      </div>}
      <time dateTime={new Date(entry.createdAt).toISOString()}>{messageTime(entry.createdAt)}</time></div>
    <div class="msg__bubble">
      {entry.quote && <button class="msg-quote" onClick={() => jump(entry.quote!.messageId)} title="Перейти к оригиналу">
        <span class="msg-quote__bar" aria-hidden="true" /><span class="msg-quote__content">
          <span class="msg-quote__author">Цитата</span><span class="msg-quote__snippet">{entry.quote.text}</span>
        </span>
      </button>}
      {entry.text && <MessageBody entry={entry} copy={copy} showImage={showImage} expanded={expanded} toggleExpanded={toggleExpanded} />}
      {entry.attachments.map(id => {
        const info = entry.attachmentInfo?.find(file => file.id === id)
        if (isImageAttachment(id, info)) {
          const src = imageUrl(id)
          const alt = info?.name || 'Вложение'
          return <button key={id} type="button" class="msg-image-btn" onClick={() => showImage({ src, alt, downloadUrl: src })}
            aria-label="Открыть изображение"><img src={src} alt={alt} loading="lazy" decoding="async" /></button>
        }
        return <a key={id} href={imageUrl(id)} class="file-card" download>
          <span aria-hidden="true">▤</span><span>{fileLabel(id, info)}</span>
        </a>
      })}
      {visibleInlineImages.length > 0 && <div class={`msg__attachments${visibleInlineImages.length > 1 ? ' msg__attachments--grid' : ''}`}>
        {visibleInlineImages.map(path => {
          const src = fileUrl(path)
          const downloadUrl = `${src}&download=1`
          const name = path.split('/').filter(Boolean).at(-1) ?? path
          return <button key={path} type="button" class="msg-image-btn"
            onClick={() => showImage({ src, alt: name, downloadUrl })}
            aria-label={`Открыть изображение ${name}`} title={path}>
            <img src={src} alt={name} loading="lazy" decoding="async"
              onError={() => setBrokenPaths(prev => (prev[path] ? prev : { ...prev, [path]: true }))} />
          </button>
        })}
      </div>}
      {(entry.receipt || read) && <div class="msg__status-inline">
        {entry.receipt && <ReceiptView receipt={entry.receipt} retry={retry} />}
        {read && <span class="msg__read">✓ Прочитано</span>}
      </div>}
    </div>
    <div class="msg__footer">
      {reply && <button class="msg-action-btn" onClick={() => reply(entry)}>Ответить</button>}
      {entry.text && <button class="msg-action-btn" onClick={() => copy(entry.text)}>Копировать</button>}
      <button class="msg-action-btn" aria-label="Копировать ссылку" onClick={() => copyLink(entry.id)}>Ссылка</button>
      {kind === 'agent' && entry.text && <button class="msg-action-btn msg-action-btn--tts"
        aria-label={speaking ? 'Остановить озвучку сообщения' : 'Озвучить сообщение'}
        title={speaking ? 'Остановить озвучку сообщения' : 'Озвучить сообщение'}
        aria-pressed={speaking} onClick={speak}>{speaking ? '■' : '🔊'}</button>}
    </div>
  </article>
}

export function MiniProgress({ activity }: {
  activity: Pick<LiveStatus, 'startedAt' | 'stepCount'> & { action: string }
}) {
  const firstSeen = useRef(Date.now())
  const [now, setNow] = useState(firstSeen.current)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const { action, stepCount = 0, startedAt } = activity
  const pct = estimateProgress({ action, stepCount, elapsedMs: now - (startedAt ?? firstSeen.current) })
  const step = stepCount > 0 ? stepCount : 1
  return <svg class="chat-progress" width="20" height="20" viewBox="0 0 20 20" role="progressbar"
    aria-label={action} aria-valuenow={pct} aria-valuetext={`${pct}% · Ход ${step}`}>
    <circle class="chat-progress__track" cx="10" cy="10" r="8.5" />
    <circle class="chat-progress__fill" cx="10" cy="10" r="8.5" pathLength="100"
      stroke-dasharray="100" stroke-dashoffset={100 - pct} transform="rotate(-90 10 10)" />
    <circle class="chat-progress__spark" cx="10" cy="10" r="8.5" pathLength="100" stroke-dasharray="12 88" />
    <text x="10" y="10" text-anchor="middle" dominant-baseline="central"
      font-size={step >= 100 ? 6 : step >= 10 ? 8 : 10}>{step}</text>
  </svg>
}

export function DelegateGear({ spinning = false }: { spinning?: boolean }) {
  return <svg class={spinning ? 'delegate-gear-spin' : undefined} aria-hidden="true"
    width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
    <path fill-rule="evenodd" d="M10 2h4l.7 2.8 1.8.8 2.5-1.5 2.8 2.8-1.5 2.5.8 1.8 2.9.8v4l-2.9.7-.8 1.8 1.5 2.5-2.8 2.8-2.5-1.5-1.8.8L14 26h-4l-.7-2.9-1.8-.8L5 23.8 2.2 21l1.5-2.5-.8-1.8L0 16v-4l2.9-.8.8-1.8-1.5-2.5L5 4.1l2.5 1.5 1.8-.8L10 2Zm2 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z"
      transform="translate(2 .33) scale(.8333)" />
  </svg>
}

function relativeAgo(at: number | null | undefined, now: number) {
  if (!at) return ''
  const sec = Math.max(0, Math.floor((now - at) / 1000))
  if (sec < 45) return 'сейчас'
  if (sec < 3600) return `${Math.floor(sec / 60)}м назад`
  return `${Math.floor(sec / 3600)}ч назад`
}

export function ProgressBar({ activity, now, stop, probe }: {
  activity: Pick<LiveStatus, 'action' | 'startedAt' | 'stepCount' | 'activeToolCount'>
  now: number; stop?: () => void; probe?: ProcessProbe | null
}) {
  const firstSeen = useRef(Date.now())
  const highest = useRef(0)
  const { action = 'Думает…', startedAt, stepCount = 0, activeToolCount } = activity
  const elapsedMs = now - (startedAt ?? firstSeen.current)
  const pct = Math.max(highest.current, estimateProgress({ elapsedMs, stepCount, action }))
  highest.current = pct
  const showProbe = Boolean(probe && (probe.childCount > 0 || probe.outputLine || (probe.state === 'idle' && elapsedMs >= 60_000)))
  const probeAt = probe ? Math.max(probe.lastChangeAt ?? 0, probe.outputUpdatedAt ?? 0) || null : null
  const ago = relativeAgo(probeAt, now)
  const probeDetail = probe?.outputLine || probe?.leafCommand || ''
  const probeLabel = !probe ? '' : probe.state === 'active'
    ? `Процесс идёт${ago ? ` · ${ago}` : ''}`
    : probe.state === 'quiet'
      ? `Процесс ждёт${ago ? ` · ${ago}` : ''}`
      : `Нет активности${ago ? ` · ${ago}` : ''}`
  return <div class={`live-progress${showProbe ? ' live-progress--with-probe' : ''}`}>
    <div class="live-progress__row">
      <div class="live-progress__main"><span class="pulse-dot" aria-hidden="true" />
        <span class="live-progress__action" role="status" title={action}>{action}</span>
      </div>
      <span class="live-progress__meta" title={activeToolCount ? `Активные инструменты: ${activeToolCount}` : undefined}>
        {stepCount > 0 && <span>Ход {stepCount} · </span>}
        <span class="mono-num">{pct}%</span><span aria-hidden="true">·</span>
        <span class="mono-num live-progress__timer">{duration(elapsedMs)}</span>
      </span>
      {stop && <button class="stop-btn" onClick={stop} aria-label="Остановить текущий ход"><span aria-hidden="true">■</span> Стоп</button>}
    </div>
    {showProbe && probe && <div class={`live-progress__probe live-progress__probe--${probe.state}`}
      title={[probeLabel, probe.leafCommand, probe.outputLine].filter(Boolean).join('\n')}>
      <span class="live-progress__probe-status">{probe.state === 'idle' ? '⚠' : '●'} {probeLabel}</span>
      {probeDetail && <span class="live-progress__probe-detail">{probeDetail}</span>}
    </div>}
    <div class="live-progress__track" role="progressbar" aria-label="Прогноз выполнения хода" aria-valuenow={pct}>
      <div class="live-progress__bar" style={{ width: `${pct}%` }} />
    </div>
  </div>
}

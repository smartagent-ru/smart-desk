import { absoluteFilePath, fileLinkPath } from '../shared/protocol'

export const MAX_INLINE_IMAGES = 12

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i
const SYSTEM_ABSOLUTE_PATH_RE = /^\/(?:var|tmp|etc|opt|srv|home|root|usr|nvme)\//
const TRAILING_PUNCT_RE = /[.,!?;:]+$/
const LOCAL_IMAGE_CANDIDATE_RE = new RegExp(
  `!?\\[[^\\]]*\\]\\(([^)\\s]+)(?:\\s+(?:"[^"]*"|'[^']*'))?\\)|file://[^\\s<>()"'\\x60]+|${absoluteFilePath.source}`,
  'gu',
)

export function isImagePath(path: string): boolean {
  return IMAGE_EXT_RE.test(path)
}

export function isSystemAbsolutePath(value: string): boolean {
  return SYSTEM_ABSOLUTE_PATH_RE.test(value) && !value.includes('\0') && !value.includes('://')
}

export function resolveLocalFileHref(href: string): string | undefined {
  const trimmed = href.trim()
  if (!trimmed) return undefined
  const fromFileUrl = fileLinkPath(trimmed)
  if (fromFileUrl) return fromFileUrl
  if (isSystemAbsolutePath(trimmed)) {
    const clean = trimmed.split(/[?#]/, 1)[0]
    try {
      return decodeURIComponent(clean)
    } catch {
      return clean
    }
  }
  return undefined
}

export function extractLocalImagePaths(text: string, limit = MAX_INLINE_IMAGES): string[] {
  if (!text || limit <= 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const match of text.matchAll(LOCAL_IMAGE_CANDIDATE_RE)) {
    let candidate: string | undefined
    if (match[1] !== undefined) {
      candidate = resolveLocalFileHref(match[1])
    } else {
      const raw = match[0].replace(TRAILING_PUNCT_RE, '')
      candidate = raw.startsWith('file://') ? fileLinkPath(raw) : raw
    }
    if (!candidate || !candidate.startsWith('/') || !isImagePath(candidate)) continue
    if (seen.has(candidate)) continue
    seen.add(candidate)
    result.push(candidate)
    if (result.length >= limit) break
  }
  return result
}

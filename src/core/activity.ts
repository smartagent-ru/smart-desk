import activities from './activity-tools.json' with { type: 'json' }

type ToolInput = Record<string, unknown> | string

function withDetail(label: string, detail?: string, separator = ': ') {
  return detail ? label + separator + detail : label
}

export function formatToolActivity(name: string, input?: ToolInput, full = false): string {
  const lowerName = name.toLowerCase()
  const kind = (Object.keys(activities) as (keyof typeof activities)[])
    .find(key => activities[key].names.some(alias => alias === lowerName)) ?? 'other'
  const { label } = activities[kind]
  const field = (...keys: string[]) => {
    if (!input || typeof input === 'string') return undefined
    for (const key of keys) {
      const value = input[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  const raw = typeof input === 'string' ? input.trim() : undefined
  const path = field('file_path', 'filePath', 'path', 'TargetFile', 'AbsolutePath', 'FilePath', 'DirectoryPath', 'SearchDirectory', 'SearchPath')
  const basename = (value?: string) => value?.split(/[\\/]/).filter(Boolean).at(-1)

  if (kind === 'read' || kind === 'edit' || kind === 'write') {
    return withDetail(label, full ? path ?? raw : basename(path ?? raw), ' ')
  }
  if (kind === 'command') {
    const command = field('command', 'CommandLine') ?? raw
    const summary = field('toolSummary', 'description')
    const live = (command ?? summary)?.replace(/\s+/g, ' ').trim().slice(0, 320)
    return withDetail(label, full ? command ?? summary : live)
  }
  if (kind === 'codeSearch') {
    const pattern = field('pattern', 'Pattern', 'query', 'Query')
    const detail = full ? [pattern, path].filter(Boolean).join(' · ') || raw : pattern ?? basename(path) ?? raw
    return withDetail(label, detail)
  }
  if (kind === 'webSearch') return withDetail(label, field('query', 'Query', 'url', 'URL') ?? raw)
  if (kind === 'agent') return withDetail(label, field('Role', 'description') ?? raw)
  return withDetail(label, name)
}

export function estimateProgress({ elapsedMs, stepCount = 0, action }: {
  elapsedMs: number; stepCount?: number; action: string
}): number {
  const safeElapsed = Math.max(0, elapsedMs)
  const safeSteps = Math.max(0, stepCount)
  const elapsed = 1 - Math.exp(-safeElapsed / 55_000)
  const steps = 1 - Math.exp(-safeSteps / 8)
  const estimate = 6 + 52 * elapsed + 31 * steps
  const answer = action.startsWith('Пишет ответ') ? 82 + 14 * elapsed : 6
  return Math.min(96, Math.round(Math.max(estimate, answer)))
}

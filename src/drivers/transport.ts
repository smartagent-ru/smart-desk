import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter, on } from 'node:events'
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { createInterface } from 'node:readline'
import type { Profile } from '../core/config.js'
import type { DriverEvent, TurnInput } from './types.js'

export function cliEnv(profile: Profile): NodeJS.ProcessEnv {
  const keys = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME',
    'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']
  return { ...Object.fromEntries(keys.map(key => [key, process.env[key]])), ...profile.env }
}

export function isImageAttachment(file: TurnInput['attachments'][number]) {
  return /\.(?:png|jpe?g|gif|webp)$/i.test(file.id)
}

export function promptText({ text, quote, goal, context, attachments }: TurnInput) {
  const documents = attachments.filter(file => !isImageAttachment(file))
  return [context && `Confirmed transcript from an earlier session:\n${context}`, text,
    documents.length && `Attached documents:\n${documents.map(file => file.path).join('\n')}`,
    quote && `Quoted message:\n${quote.text}`, goal && `Current goal for this conversation:\n${goal}`]
    .filter(Boolean).join('\n\n')
}

export async function imageData(path: string) {
  const ext = extname(path).slice(1)
  return { media_type: `image/${ext === 'jpg' || ext === 'jpeg' ? 'jpeg' : ext}`,
    data: (await readFile(path)).toString('base64') }
}

type Frame<T = DriverEvent> = T extends DriverEvent ? Omit<T, 'generation'> : never
export class DriverEvents {
  private stream = new EventEmitter()
  private frames = on(this.stream, 'frame', { close: ['end'] })
  constructor(private generation: number) {}
  async *read() {
    try {
      for await (const [frame] of this.frames) yield frame as DriverEvent
    } finally { await this.frames.return?.() }
  }
  emit(frame: Frame) { this.stream.emit('frame', { generation: this.generation, ...frame }) }
  close() { this.stream.emit('end') }
}

// JSON values from the CLI are inspected at the dispatch boundary of each adapter.
export type JsonFrame = Record<string, any>
export class Stdio {
  readonly child: ChildProcessWithoutNullStreams
  readonly exited: Promise<number | null>
  private closing?: Promise<number | null>
  private stderrBuffer = ''
  constructor(binary: string, args: string[], profile: Profile, line: (frame: JsonFrame) => void) {
    this.child = spawn(binary, args, { cwd: profile.cwd, env: cliEnv(profile), detached: process.platform !== 'win32' })
    this.child.on('error', () => {}) // close supplies the terminal notification.
    this.child.stdin.on('error', () => {})
    this.child.stderr.on('error', () => {})
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrBuffer = (this.stderrBuffer + chunk).slice(-1024)
    })
    this.exited = new Promise(resolve => this.child.once('close', resolve))
    createInterface({ input: this.child.stdout }).on('line', raw => {
      let value
      try { value = JSON.parse(raw) } catch { return }
      if (value && typeof value === 'object' && !Array.isArray(value)) line(value)
    })
  }
  get stderrTail() { return this.stderrBuffer.trim() }
  write(frame: object) {
    return new Promise<void>((resolve, reject) => {
      this.child.stdin.write(JSON.stringify(frame) + '\n', error => error ? reject(error) : resolve())
    })
  }
  private signal(signal: NodeJS.Signals) {
    if (!this.child.pid) return
    try {
      if (process.platform === 'win32') this.child.kill(signal)
      else process.kill(-this.child.pid, signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  close(signal?: NodeJS.Signals) {
    return this.closing ??= (async () => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return this.exited
      this.child.stdin.end()
      if (signal) this.signal(signal)
      const terminate = setTimeout(() => this.signal('SIGTERM'), 400)
      const force = setTimeout(() => this.signal('SIGKILL'), 1600)
      try { return await this.exited } finally { clearTimeout(terminate); clearTimeout(force) }
    })()
  }
}

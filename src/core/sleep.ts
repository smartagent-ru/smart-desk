import type { ProcessState } from '../shared/protocol.js'

export class Sleep {
  state: ProcessState = 'asleep'
  private timer?: NodeJS.Timeout
  private since?: number
  constructor(private readonly idleMs: number, private readonly publish: (state: ProcessState) => void) {}

  transition(state: ProcessState) {
    if (state === this.state) return
    this.state = state
    this.publish(state)
  }

  activity() {
    clearTimeout(this.timer)
    this.since = undefined
  }

  watch(canSleep: () => boolean, close: () => void) {
    clearTimeout(this.timer)
    if (this.state !== 'warm' || !canSleep()) {
      this.since = undefined
      return
    }
    this.since ??= Date.now()
    this.timer = setTimeout(() => {
      if (this.state === 'warm' && canSleep()) close()
    }, Math.max(0, this.idleMs - (Date.now() - this.since))).unref()
  }
}

/**
 * Batches UI state updates from a fast event stream (a test run's SSE: ~1,000
 * events for a 344-step workflow). Event handlers write into refs and call
 * `schedule()`; the flush (one React render) runs at most every `intervalMs`,
 * on the next animation frame after the timer — or at once with `flushNow()`
 * for events that must show immediately (a test User Task or server event
 * prompt, the end of the run). Without it every event re-rendered the runner
 * and its canvas: a slow machine spent the whole run rendering.
 *
 * Framework-free (the timer / frame functions are injectable) so it is unit
 * tested without a DOM.
 */
export interface StateFlushOptions {
  /** Minimum time between flushes (ms). */
  intervalMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  /** Animation frame (browser); absent → the timer alone. */
  requestFrame?: ((fn: () => void) => unknown) | null
  cancelFrame?: ((handle: unknown) => void) | null
}

export const STATE_FLUSH_INTERVAL_MS = 120

export class StateFlushScheduler {
  private timer: unknown = null
  private frame: unknown = null
  private pending = false
  private readonly intervalMs: number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private readonly requestFrame: ((fn: () => void) => unknown) | null
  private readonly cancelFrame: ((handle: unknown) => void) | null

  constructor(private readonly flush: () => void, options: StateFlushOptions = {}) {
    this.intervalMs = options.intervalMs ?? STATE_FLUSH_INTERVAL_MS
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
    const raf = typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : null
    const caf = typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame.bind(globalThis) : null
    this.requestFrame = options.requestFrame !== undefined ? options.requestFrame : raf
    this.cancelFrame = options.cancelFrame !== undefined ? options.cancelFrame : (caf as ((h: unknown) => void) | null)
  }

  /** Something changed: flush within intervalMs (one flush for everything until then). */
  schedule(): void {
    this.pending = true
    if (this.timer !== null || this.frame !== null) return
    this.timer = this.setTimer(() => {
      this.timer = null
      if (this.requestFrame) {
        this.frame = this.requestFrame(() => {
          this.frame = null
          this.run()
        })
      } else {
        this.run()
      }
    }, this.intervalMs)
  }

  /** Flush now (prompts, the end of a run); cancels the scheduled one. */
  flushNow(): void {
    this.cancel()
    this.pending = true
    this.run()
  }

  /** Drop a scheduled flush (unmount). Pending changes are not applied. */
  cancel(): void {
    if (this.timer !== null) this.clearTimer(this.timer)
    if (this.frame !== null && this.cancelFrame) this.cancelFrame(this.frame)
    this.timer = null
    this.frame = null
    this.pending = false
  }

  get scheduled(): boolean {
    return this.timer !== null || this.frame !== null
  }

  private run(): void {
    if (!this.pending) return
    this.pending = false
    this.flush()
  }
}

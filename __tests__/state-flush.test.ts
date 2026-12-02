import { afterEach, describe, expect, it, vi } from 'vitest'
import { StateFlushScheduler } from '@/lib/automations/state-flush'

afterEach(() => { vi.useRealTimers() })

describe('StateFlushScheduler (test run / run page event batching)', () => {
  it('turns a burst of events into one flush per interval', () => {
    vi.useFakeTimers()
    const flush = vi.fn()
    const s = new StateFlushScheduler(flush, { intervalMs: 120, requestFrame: null })
    for (let i = 0; i < 1000; i++) s.schedule()
    expect(flush).not.toHaveBeenCalled()
    vi.advanceTimersByTime(119)
    expect(flush).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(flush).toHaveBeenCalledTimes(1)
    s.schedule(); s.schedule()
    vi.advanceTimersByTime(120)
    expect(flush).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1000)
    expect(flush).toHaveBeenCalledTimes(2) // nothing new: no flush
  })

  it('waits for the next animation frame after the timer', () => {
    vi.useFakeTimers()
    const frames: Array<() => void> = []
    const flush = vi.fn()
    const s = new StateFlushScheduler(flush, { intervalMs: 100, requestFrame: (fn) => frames.push(fn), cancelFrame: () => {} })
    s.schedule()
    vi.advanceTimersByTime(100)
    expect(flush).not.toHaveBeenCalled()
    expect(frames).toHaveLength(1)
    s.schedule() // during the frame wait: same flush
    frames[0]()
    expect(flush).toHaveBeenCalledTimes(1)
    expect(s.scheduled).toBe(false)
  })

  it('flushNow applies at once (a prompt must show immediately) and replaces the scheduled flush', () => {
    vi.useFakeTimers()
    const flush = vi.fn()
    const s = new StateFlushScheduler(flush, { intervalMs: 120, requestFrame: null })
    s.schedule()
    s.flushNow()
    expect(flush).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(500)
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('cancel drops a scheduled flush (unmount)', () => {
    vi.useFakeTimers()
    const flush = vi.fn()
    const s = new StateFlushScheduler(flush, { intervalMs: 120, requestFrame: null })
    s.schedule()
    s.cancel()
    vi.advanceTimersByTime(500)
    expect(flush).not.toHaveBeenCalled()
  })
})

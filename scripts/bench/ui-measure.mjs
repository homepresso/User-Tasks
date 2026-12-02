// Designer test run (and the run page of a live run) of the kitchen sink in
// a production build, with the CPU throttled to mimic a slow 2-vCPU VM.
//   NODE_PATH=<dir with playwright-core> BENCH_DB_URL=… node scripts/bench/ui-measure.mjs <base url> <workflow id> <label> [throttle=5]
// Needs system Chrome, the bench seed (.state.json: API key) with the kitchen
// sink installed (--suites kitchen-sink), and bench-01@perf-bench.local given
// the password PerfHeavy-Local-123! (local stack only). Env: TRACE=1 adds
// main-thread time by kind, PROFILE=1 writes a .cpuprofile, ONLY_DESIGNER=1,
// EXTRA_CSS='…' injects CSS (experiments), ANIMS=1 lists running animations.
// Counts: React commits (a DevTools-hook stub: production builds call it),
// long tasks (PerformanceObserver), main-thread lag (50 ms timer drift),
// round-trip latency of a page.evaluate every 250 ms (what a click waits for).
import { chromium } from 'playwright-core'
import { writeFileSync } from 'node:fs'

const [BASE, WF, LABEL, THROTTLE = '5'] = process.argv.slice(2)
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(BASE)) throw new Error('local base url only')
const rate = Number(THROTTLE)

const INIT = `
(() => {
  const m = { commits: 0, longTasks: 0, longTaskMs: 0, lags: [], measuring: sessionStorage.getItem('__ut_measure') === '1' }
  window.__ut = m
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map(), supportsFiber: true, isDisabled: false,
    inject() { return 1 }, checkDCE() {}, onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
    onCommitFiberRoot() { if (m.measuring) m.commits++ },
  }
  try {
    new PerformanceObserver((list) => {
      if (!m.measuring) return
      for (const e of list.getEntries()) { m.longTasks++; m.longTaskMs += e.duration }
    }).observe({ type: 'longtask', buffered: false })
  } catch {}
  let expected = performance.now() + 50
  setInterval(() => {
    const now = performance.now()
    if (m.measuring) m.lags.push(Math.max(0, now - expected))
    expected = now + 50
  }, 50)
})()
`

const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s.length ? Math.round(s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]) : null }

const browser = await chromium.launch({ channel: 'chrome', headless: true })
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
await ctx.addInitScript(INIT)
const page = await ctx.newPage()
if (process.env.EXTRA_CSS) await ctx.addInitScript((css) => { document.addEventListener('DOMContentLoaded', () => { const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st) }) }, process.env.EXTRA_CSS)
page.on('pageerror', (e) => console.log('PAGEERROR', String(e).slice(0, 300)))

await page.goto(`${BASE}/login?org=perf-bench`, { timeout: 180000 })
await page.waitForSelector('#password', { timeout: 180000 })
const t = page.locator('#tenant'); if (await t.count() && await t.isEditable()) await t.fill('perf-bench')
await page.fill('#email', 'bench-01@perf-bench.local')
await page.fill('#password', 'PerfHeavy-Local-123!')
await page.click('button[type=submit]')
await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 180000 })

const cdp = await ctx.newCDPSession(page)
async function measure(name, fn) {
  await cdp.send('Emulation.setCPUThrottlingRate', { rate })
  await page.evaluate(() => { sessionStorage.setItem('__ut_measure', '1'); const m = window.__ut; m.commits = 0; m.longTasks = 0; m.longTaskMs = 0; m.lags = []; m.measuring = true })
  const rtts = []
  let probing = true
  const prober = (async () => {
    while (probing) {
      const t0 = Date.now()
      try { await page.evaluate(() => 1) } catch {}
      rtts.push(Date.now() - t0)
      await new Promise((r) => setTimeout(r, 250))
    }
  })()
  const traceEvents = []
  if (process.env.TRACE) {
    cdp.on('Tracing.dataCollected', (d) => traceEvents.push(...d.value))
    await cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline', transferMode: 'ReportEvents' })
  }
  if (process.env.PROFILE) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 500 }); await cdp.send('Profiler.start') }
  const t0 = Date.now()
  const extra = await fn()
  const ms = Date.now() - t0
  let trace = null
  if (process.env.TRACE) {
    const ended = new Promise((r) => cdp.once('Tracing.tracingComplete', r))
    await cdp.send('Tracing.end')
    await ended
    const main = new Set(traceEvents.filter((e) => e.name === 'thread_name' && e.args?.name === 'CrRendererMain').map((e) => `${e.pid}:${e.tid}`))
    const sums = {}
    for (const e of traceEvents) {
      if (e.ph !== 'X' || !main.has(`${e.pid}:${e.tid}`)) continue
      if (!['Layout', 'UpdateLayoutTree', 'Paint', 'PrePaint', 'Layerize', 'UpdateLayer', 'RunTask', 'FunctionCall', 'EventDispatch', 'TimerFire', 'FireAnimationFrame', 'ParseHTML', 'Commit', 'HitTest', 'IntersectionObserverController::computeIntersections', 'v8.callFunction'].includes(e.name)) continue
      sums[e.name] = (sums[e.name] ?? 0) + (e.dur ?? 0) / 1000
    }
    trace = Object.fromEntries(Object.entries(sums).map(([k, v]) => [k, Math.round(v)]))
  }
  if (process.env.PROFILE) {
    const { profile } = await cdp.send('Profiler.stop')
    writeFileSync(`./prof-${LABEL}-${name.replace(/\W+/g, '-')}.cpuprofile`, JSON.stringify(profile))
  }
  probing = false
  await prober
  const m = await page.evaluate(() => { sessionStorage.removeItem('__ut_measure'); const m = window.__ut; m.measuring = false; return { commits: m.commits, longTasks: m.longTasks, longTaskMs: Math.round(m.longTaskMs), lags: m.lags } })
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
  const out = {
    name, throttle: rate, ms, react_commits: m.commits, long_tasks: m.longTasks, long_task_ms: m.longTaskMs,
    lag_ms: { p50: pct(m.lags, 0.5), p95: pct(m.lags, 0.95), max: pct(m.lags, 1) },
    evaluate_rtt_ms: { p50: pct(rtts, 0.5), p95: pct(rtts, 0.95), max: pct(rtts, 1) },
    ...(trace ? { main_thread_ms: trace } : {}),
    ...extra,
  }
  console.log(JSON.stringify(out))
  return out
}

const results = []

// ── Designer: Save & test → Run selected ──
await page.goto(`${BASE}/automations/${WF}`, { timeout: 240000, waitUntil: 'networkidle' })
const dismiss = page.getByRole('button', { name: /Don.t show again/ })
if (await dismiss.count()) await dismiss.first().click().catch(() => {})
const testButton = page.getByRole('button', { name: /save & test/i }).first()
await testButton.click({ timeout: 60000 })
await page.waitForSelector('[data-test-run-selected]', { timeout: 120000 })
await page.waitForFunction(() => !document.querySelector('[data-test-run-selected]')?.hasAttribute('disabled'), null, { timeout: 120000 })
results.push(await measure('designer test run', async () => {
  await page.click('[data-test-run-selected]')
  if (process.env.ANIMS) {
    await new Promise((r) => setTimeout(r, 2500))
    console.log(await page.evaluate(() => {
      const by = {}
      for (const a of document.getAnimations()) {
        const t = a.effect?.target
        const key = `${a.constructor.name}:${a.animationName ?? a.transitionProperty ?? ''} <${t?.tagName?.toLowerCase()} class="${String(t?.getAttribute?.('class') ?? '').slice(0, 80)}"> in-runner=${Boolean(t?.closest?.('[data-test-runner]'))}`
        by[key] = (by[key] ?? 0) + 1
      }
      return JSON.stringify(by, null, 1)
    }))
  }
  let tasks = 0
  for (;;) {
    const state = await page.evaluate(() => {
      const runner = document.querySelector('[data-test-runner]')
      if (!runner) return 'gone'
      if (document.querySelector('[data-test-task-actions] button')) return 'task'
      const header = runner.querySelector('h2')?.parentElement?.innerText ?? ''
      if (/\bRunning\b/.test(header)) return 'running'
      if (/passed|failed|Awaiting action/.test(header)) return 'done'
      return 'running'
    })
    if (state === 'done' || state === 'gone') break
    if (state === 'task') {
      tasks++
      await page.locator('[data-test-task-actions] button').first().click()
      await page.waitForFunction(() => !document.querySelector('[data-test-task-actions] button'), null, { timeout: 120000 }).catch(() => {})
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  const header = await page.evaluate(() => document.querySelector('[data-test-runner] h2')?.parentElement?.innerText ?? '')
  return { tasks_completed: tasks, result: header.replace(/\s+/g, ' ').slice(0, 120) }
}))

// ── Run page: a live run (opened as it starts), then a run waiting on its Human step ──
const { execFileSync } = await import('node:child_process')
const { readFileSync } = await import('node:fs')
const apiKey = JSON.parse(readFileSync(new URL('./.state.json', import.meta.url), 'utf8')).apiKey
const DB = process.env.BENCH_DB_URL
const startRun = async (variables) => {
  const r = await fetch(`${BASE}/api/v1/workflows/start`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ workflow_id: WF, async: true, variables }) })
  if (!r.ok) throw new Error(`start ${r.status} ${await r.text()}`)
  const since = new Date(Date.now() - 3000).toISOString()
  for (let i = 0; i < 100; i++) {
    const id = execFileSync('psql', [DB, '-Atc', `select id from workflow_runs where workflow_id='${WF}' and started_at >= '${since}' order by started_at desc limit 1`], { encoding: 'utf8' }).trim()
    if (id) return id
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('no run')
}
await page.goto(`${BASE}/home`, { timeout: 240000 }).catch(() => {})
if (process.env.ONLY_DESIGNER) { await browser.close(); process.exit(0) }
results.push(await measure('run page: live run, 20 s', async () => {
  const id = await startRun({ include_human_step: false })
  await page.goto(`${BASE}/automations/runs/${id}?tab=canvas`, { timeout: 240000 })
  await new Promise((r) => setTimeout(r, 20000))
  return { run: id }
}))
await page.goto(`${BASE}/home`, { timeout: 240000 }).catch(() => {})
results.push(await measure('run page: waiting run, 60 s', async () => {
  const id = await startRun({})
  await new Promise((r) => setTimeout(r, 8000))
  await page.goto(`${BASE}/automations/runs/${id}?tab=canvas`, { timeout: 240000 })
  await new Promise((r) => setTimeout(r, 60000))
  return { run: id }
}))

writeFileSync(new URL(`./results/ui-${LABEL}.json`, import.meta.url), JSON.stringify(results, null, 2))
await browser.close()

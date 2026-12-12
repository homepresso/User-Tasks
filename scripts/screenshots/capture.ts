/**
 * Capture the app screenshots for the docs / marketing pages from the seeded
 * "Northwind Trading" demo workspace (run seed-demo.ts first).
 *
 *   SCREENSHOT_TOOLS_DIR=/path/with/playwright-core npx tsx scripts/screenshots/capture.ts [name ...]
 *
 * Signs in as the demo owner in system Chrome (playwright-core, channel
 * "chrome"), renders each page at 1440×900 CSS px with deviceScaleFactor 2 in
 * the light theme, and writes public/screenshots/<name>.webp (sharp, ≤ ~250 KB).
 * Pass shot names to capture only those.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- playwright types come from an external tools dir */
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { APP_URL, DEMO, OUT, SHOTS, assertLocal, ensureDir, makeApi, readApiKey, readState, requireTool } from './common'

assertLocal()

const MAX_BYTES = 250 * 1024
const VIEWPORT = { width: 1440, height: 900 }
const STATE_FILE = join(OUT, 'browser-state.json')
const state = readState()
if (!state.workflow_id) throw new Error('No demo state: run scripts/screenshots/seed-demo.ts first.')

const { chromium } = requireTool('playwright-core')
const sharp = requireTool('sharp')

/** Freeze motion and hide transient chrome (toasts, the MCP promo banner). */
const CLEAN_CSS = `
  *, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important; transition: none !important; caret-color: transparent !important; }
  [data-sonner-toaster], [data-sonner-toast], [role="status"][aria-live], #nextjs-portal, nextjs-portal { display: none !important; }
  ::-webkit-scrollbar { display: none; }
`

type Page = any
interface Shot {
  name: string
  path: string
  viewport?: { width: number; height: number }
  collapseSidebar?: boolean
  /** Pages that keep a connection open never reach networkidle. */
  waitUntil?: 'load' | 'networkidle'
  prepare?: (page: Page) => Promise<void>
  /**
   * Real content that must be on screen before the shot is taken (text, or a
   * function that waits). Without it the capture fails instead of saving a
   * page that is still loading or shows an error.
   */
  ready?: string | ((page: Page) => Promise<void>)
  /** Crop to this element (inset by 1 px) and scale back to the viewport size, e.g. a full-screen canvas without its backdrop. */
  clip?: string
  /** Build the PNG itself (detail composites); gets the capture scale. */
  render?: (page: Page, scale: number) => Promise<Buffer>
  /** The shot shows something running on purpose (a test run waiting on a task): skip the loader check. */
  running?: boolean
  /** Error / empty-state phrases this shot shows on purpose (the guard skips them). */
  allow?: RegExp[]
}

/** Text that means the page did not render what the shot is for. */
const BAD_TEXT: RegExp[] = [
  /could not be found/i, /couldn['’]t be found/i, /page not found/i, /\b404\b/, /something went wrong/i,
  /application error/i, /failed to (load|fetch)/i, /unable to load/i, /error loading/i, /ECONNREFUSED/,
  /network error/i, /you (do not|don['’]t) have (permission|access)/i, /access denied/i, /lorem ipsum/i,
  /\bNZD\b/, /\bNZ\$/,
]

/** Wait for the shot's real content, for loaders to finish, then fail on any error / empty state still visible. */
async function assertReady(page: Page, shot: Shot) {
  if (typeof shot.ready === 'string') await page.getByText(shot.ready, { exact: false }).first().waitFor({ state: 'visible', timeout: 30_000 })
  else if (shot.ready) await shot.ready(page)
  // Skeletons and spinners in the content (CLEAN_CSS freezes their animation, the classes stay).
  // Tiny ones (status dots, the unread badge) are not loaders.
  const busy = () => page.evaluate(() => {
    // No named helpers in here: tsx's __name wrapper does not exist in the page.
    return [...document.querySelectorAll('.animate-pulse, .animate-spin, [aria-busy="true"], [data-slot="skeleton"]')]
      .filter((el) => { const r = (el as HTMLElement).getBoundingClientRect(); return r.width >= 12 && r.height >= 8 && getComputedStyle(el).visibility !== 'hidden' && !el.closest('header, nav, aside') })
      .map((el) => `${el.tagName.toLowerCase()}.${(el.getAttribute('class') ?? '').split(' ').slice(0, 4).join('.')}`)
  })
  let loaders: string[] = shot.running ? [] : await busy()
  for (let waited = 0; loaders.length && waited < 20_000; waited += 500) { await page.waitForTimeout(500); loaders = await busy() }
  if (loaders.length) throw new Error(`still loading after 20 s: ${loaders.slice(0, 3).join(', ')}`)
  const text: string = await page.evaluate(() => document.body.innerText)
  const allow = shot.allow ?? []
  for (const re of BAD_TEXT) {
    const m = text.match(re)
    if (m && !allow.some((a) => a.test(m[0]) || a.test(text.slice(Math.max(0, (m.index ?? 0) - 80), (m.index ?? 0) + 80)))) {
      throw new Error(`error / empty state on screen: "${text.slice(Math.max(0, (m.index ?? 0) - 60), (m.index ?? 0) + 60).replace(/\s+/g, ' ')}"`)
    }
  }
  const mainText: string = await page.evaluate(() => (document.querySelector('main') as HTMLElement | null)?.innerText ?? document.body.innerText)
  if (mainText.trim().length < 40) throw new Error('page content is empty')
}

async function hideByText(page: Page, text: string, levels = 3) {
  await page.evaluate(({ text, levels }: { text: string; levels: number }) => {
    const el = [...document.querySelectorAll('p, span, h2, h3, div')].find((e) => e.childElementCount === 0 && e.textContent?.trim().startsWith(text))
    let target: HTMLElement | null = el as HTMLElement | null
    // Walk up to the banner, but never to a container of the page itself
    // (on /automations four levels up is the whole content column).
    for (let i = 0; i < levels && target?.parentElement && target.parentElement.getBoundingClientRect().height < 160; i++) target = target.parentElement
    if (target) target.style.display = 'none'
  }, { text, levels })
}

async function scrollMain(page: Page, selectorOrY: string | number, offset = 0) {
  await page.evaluate(({ selectorOrY, offset }: { selectorOrY: string | number; offset: number }) => {
    const main = document.querySelector('main') as HTMLElement | null
    if (!main) return
    if (typeof selectorOrY === 'number') { main.scrollTop = selectorOrY; return }
    const el = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && e.textContent?.trim().toLowerCase() === selectorOrY.toLowerCase()) as HTMLElement | undefined
    if (!el) return
    main.scrollTop += el.getBoundingClientRect().top - main.getBoundingClientRect().top - offset
  }, { selectorOrY, offset })
}

async function zoomCanvas(page: Page, clicks: number) {
  const button = page.locator(clicks < 0 ? 'button[aria-label^="Zoom out"]' : 'button[aria-label^="Zoom in"]').first()
  for (let i = 0; i < Math.abs(clicks); i++) await button.click()
}

/** Pick a zoom from the canvas zoom menu (designer and viewers). */
async function zoomTo(page: Page, percent: number) {
  await page.getByRole('button', { name: /^Zoom level/ }).first().click()
  await page.getByRole('menuitem', { name: new RegExp(`^${percent}%`) }).click()
  await page.waitForTimeout(400)
}

/** A step card on the canvas by its label. */
const card = (page: Page, label: string) => page.locator('[aria-label^="Workflow canvas"], [data-runtime-canvas]').first().getByText(label, { exact: true }).first()

/**
 * Scroll the canvas so `xLabel`'s card is centred horizontally and `yLabel`'s
 * card sits at `yFrac` of the canvas height (wheel = pan on the canvas).
 */
async function centreCanvas(page: Page, xLabel: string, yLabel = xLabel, yFrac = 0.5) {
  const canvas = page.locator('[aria-label^="Workflow canvas"]').first()
  const cb = await canvas.boundingBox()
  const xb = await card(page, xLabel).boundingBox()
  const yb = await card(page, yLabel).boundingBox()
  if (!cb || !xb || !yb) throw new Error(`centreCanvas: "${xLabel}" / "${yLabel}" not on the canvas`)
  // The label sits at the card's top-left; a card is about 224 × 88 at 100%.
  const zoom = await page.getByRole('button', { name: /^Zoom level/ }).first().getAttribute('aria-label').then((l: string | null) => Number(/(\d+)%/.exec(l ?? '')?.[1] ?? 100) / 100)
  const cardCx = xb.x - 30 * zoom + (224 * zoom) / 2
  const cardCy = yb.y - 14 * zoom + (88 * zoom) / 2
  await page.mouse.move(cb.x + cb.width / 2, cb.y + cb.height / 2)
  await page.mouse.wheel(cardCx - (cb.x + cb.width / 2), cardCy - (cb.y + cb.height * yFrac))
  await page.waitForTimeout(600)
}

/**
 * Detail image (593 × 621 CSS px, like the earlier hand-made crops): the step
 * card (canvas at 75%) top left and its settings beside it, composed on the
 * canvas background. The inspector is scrolled to `panelFrom` first.
 */
async function stepDetail(page: Page, label: string, panelFrom: string, scale: number): Promise<Buffer> {
  await zoomTo(page, 75)
  await card(page, label).click()
  await page.waitForTimeout(500)
  await centreCanvas(page, label, label, 0.4)
  await page.evaluate((text: string) => {
    const el = [...document.querySelectorAll('[data-inspector] *')].find((e) => e.childElementCount === 0 && e.textContent?.trim() === text) as HTMLElement | undefined
    let pane = el?.parentElement ?? null
    while (pane && !(pane.scrollHeight > pane.clientHeight + 20 && getComputedStyle(pane).overflowY !== 'visible')) pane = pane.parentElement
    if (el && pane) pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top - 8
  }, panelFrom)
  await page.mouse.move(5, 895)
  await page.waitForTimeout(400)
  const W = 593, H = 621
  const lb = await card(page, label).boundingBox()
  const insp = await page.locator('[data-inspector]').first().boundingBox()
  const from = await page.locator('[data-inspector]').getByText(panelFrom, { exact: true }).first().boundingBox()
  if (!lb || !insp || !from) throw new Error(`stepDetail: ${label} / ${panelFrom} not found`)
  // The card: 168 × ~100 CSS px at 75% (label ~22 px right / 10 px below its top-left).
  const cardBox = { x: lb.x - 36, y: lb.y - 16, width: 200, height: 120 }
  const panelW = Math.min(insp.width - 8, W - 200)
  const panelBox = { x: insp.x + insp.width - panelW - 4, y: from.y - 8, width: panelW, height: Math.min(H - 12, insp.y + insp.height - (from.y - 8) - 4) }
  const shotOf = (b: { x: number; y: number; width: number; height: number }) => page.screenshot({ type: 'png', clip: b })
  const [cardPng, panelPng] = await Promise.all([shotOf(cardBox), shotOf(panelBox)])
  // The canvas colour behind the card (its crop's top-left pixel), so the card sits on the canvas.
  const corner = await sharp(cardPng).extract({ left: 1, top: 1, width: 1, height: 1 }).raw().toBuffer()
  const canvasBg = { r: corner[0], g: corner[1], b: corner[2], alpha: 1 }
  const px = (v: number) => Math.round(v * scale)
  return sharp({ create: { width: px(W), height: px(H), channels: 4, background: canvasBg } })
    .composite([
      { input: cardPng, left: px(4), top: px(24) },
      { input: await sharp(panelPng).extend({ top: 0, bottom: 0, left: 0, right: 0 }).toBuffer(), left: px(W - panelW - 6), top: px(6) },
    ])
    .png().toBuffer()
}

/** Open or close a config panel section (Task, Assignment, Outcomes, …) in the inspector. */
async function setSection(page: Page, title: string, open: boolean) {
  const button = page.locator('[data-inspector]').getByRole('button', { name: title, exact: true }).first()
  if ((await button.getAttribute('aria-expanded')) !== String(open)) await button.click()
  await page.waitForTimeout(300)
}

/** Open the live instances panel (and the migration wizard up to `step`) on a workflow page. */
async function openMigration(page: Page, step: 'panel' | 'nodes' | 'review') {
  // The designer shows a "Migrate…" banner for instances on older versions; otherwise the ⋯ menu lists them.
  const migrate = page.getByRole('button', { name: 'Migrate…' })
  if (await migrate.count()) await migrate.first().click()
  else {
    await page.getByRole('button', { name: 'More workflow actions' }).click()
    await page.getByRole('menuitem', { name: /live instances?…/ }).click()
  }
  await page.getByRole('checkbox', { name: 'Select all' }).waitFor({ timeout: 15_000 })
  await page.getByRole('checkbox', { name: 'Select all' }).check()
  if (step === 'panel') return
  await page.getByRole('button', { name: /Migrate to version/ }).click()
  await page.getByRole('button', { name: 'Next', exact: true }).click()
  await page.waitForTimeout(400)
  if (step === 'nodes') return
  await page.getByRole('button', { name: /Review plan/ }).click()
  await page.getByRole('button', { name: /^Migrate \d+ instance/ }).waitFor({ timeout: 15_000 })
}

/** Open the Run dialog of the "Customer welcome pack" workflow from the workflow list and fill the required input. */
async function openRunDialog(page: Page) {
  // The list pages (and opens as a table past 12 workflows): search so the row is on screen.
  await page.getByRole('searchbox', { name: 'Search workflows' }).or(page.getByLabel('Search workflows')).first().fill('Customer welcome pack')
  await page.waitForTimeout(1200)
  await page.getByRole('button', { name: 'Run Customer welcome pack' }).first().click()
  await page.getByLabel(/^Customer name/).waitFor({ timeout: 15_000 })
  await page.getByLabel(/^Customer name/).fill('Harbourside Traders Ltd')
  await page.waitForTimeout(300)
}

const SHOTS_LIST: Shot[] = [
  {
    // Homepage → Apps tab: the gallery's Revenue CRM app (seed-demo installs the package), Pipeline page:
    // the app's grouped menu, action buttons, KPI tiles and the deal board with lane totals.
    name: 'apps-revenue-crm',
    path: `/apps/${state.crm_app_slug ?? 'revenue-crm'}/pipeline`,
    ready: async (page) => {
      await page.getByText('Deals by stage', { exact: true }).first().waitFor({ timeout: 30_000 })
      await page.getByText('Open pipeline', { exact: true }).first().waitFor({ timeout: 30_000 })
    },
  },
  {
    // Docs → Getting started: the invoice flow with the User Task's sectioned settings.
    name: 'designer',
    path: `/automations/${state.workflow_id}`,
    collapseSidebar: true,
    ready: (page) => card(page, 'Approve invoice').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await zoomTo(page, 75)
      await card(page, 'Approve invoice').click()
      await page.locator('[data-user-task-config]').waitFor({ timeout: 15_000 })
      // Task folds to its summary line, so Assignment, Outcomes and the typed Form fields show.
      await setSection(page, 'Task', false)
      await centreCanvas(page, 'Auto-approve?', 'Approve invoice', 0.45)
    },
  },
  {
    // /workflows hero + landing inset: swimlanes per team, two sections, parallel checks,
    // a loop and the Finance approval User Task open in the new config panel.
    name: 'workflows-designer',
    path: `/automations/${state.purchase_workflow_id}`,
    collapseSidebar: true,
    ready: (page) => card(page, 'Finance approval').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await zoomTo(page, 50)
      await card(page, 'Finance approval').click()
      await page.locator('[data-user-task-config]').waitFor({ timeout: 15_000 })
      await centreCanvas(page, 'Over USD 5,000?', 'Run finance checks', 0.5)
      // Keep the trigger band's label on screen (the flow is about one canvas tall at 50%).
      await page.mouse.wheel(0, -40)
      await page.waitForTimeout(400)
    },
  },
  {
    // Docs → Designer: the canvas with its swimlanes and sections, nothing selected.
    name: 'workflows-swimlanes',
    path: `/automations/${state.purchase_workflow_id}`,
    collapseSidebar: true,
    viewport: { width: 1440, height: 1100 },
    ready: (page) => card(page, 'Finance approval').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await zoomTo(page, 50)
      await centreCanvas(page, 'Over USD 5,000?', 'Run finance checks', 0.5)
    },
  },
  {
    // Docs → Designer: the same canvas with "Check the request" collapsed to its header.
    name: 'workflows-section-collapsed',
    path: `/automations/${state.purchase_workflow_id}`,
    collapseSidebar: true,
    viewport: { width: 1440, height: 1100 },
    ready: (page) => card(page, 'Finance approval').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await page.locator('button[aria-label="Collapse section Check the request"]').click()
      await page.locator('button[aria-label="Expand section Check the request"]').waitFor({ timeout: 5_000 })
      await page.waitForTimeout(500)
      await zoomTo(page, 50)
      await centreCanvas(page, 'Over USD 5,000?', 'Run finance checks', 0.5)
    },
  },
  {
    // /workflows + landing: the completed Purchase request run on its own canvas.
    name: 'workflows-process-viewer',
    path: `/automations/runs/${state.purchase_run_id}`,
    ready: 'Completed',
    clip: '[aria-label$="(full screen)"] [aria-label*="plus wheel to zoom"]',
    async prepare(page) {
      // Canvas only (full screen), like the earlier shot: the whole run incl. the greyed-out rejection path.
      await page.getByRole('button', { name: 'Full screen', exact: true }).first().click()
      await page.waitForTimeout(600)
      await zoomTo(page, 50)
      await page.mouse.move(720, 450)
      await page.mouse.wheel(0, 130)
      await page.waitForTimeout(500)
      await page.mouse.move(1439, 899)
    },
  },
  {
    // /workflows Save & Test: a test run of Purchase request waiting on the Finance approval task (test mode).
    name: 'workflows-save-test',
    path: `/automations/${state.purchase_workflow_id}`,
    collapseSidebar: true,
    running: true,
    ready: 'Test mode',
    async prepare(page) {
      await page.getByRole('button', { name: /Save & test/ }).first().click()
      const field = (placeholder: string) => page.getByPlaceholder(placeholder, { exact: true }).first()
      await field('Purchase request number (PR-…)').fill('PR-2057')
      await field('ERP vendor id (V-1001…)').fill('V-1001')
      await field('What is being bought').fill('Ergonomic chairs for the support team')
      await field('Who raised the request').fill('Nina Patel')
      await field('Requester email').fill('nina@northwind.example')
      // amount and line_items have values, not placeholders: tag the test form's boxes (top of the dialog).
      await page.evaluate(() => {
        for (const el of document.querySelectorAll('input, textarea')) {
          const r = el.getBoundingClientRect()
          if (r.y > 320 || r.width === 0) continue
          const v = (el as HTMLInputElement).value
          if (v === '0') el.setAttribute('data-shot', 'amount')
          if (v === '[]') el.setAttribute('data-shot', 'lines')
        }
      })
      await page.locator('[data-shot=amount]').fill('3480')
      await page.locator('[data-shot=lines]').fill('[{"sku":"CHAIR-ERGO","qty":12,"unit_price":290}]')
      await page.getByRole('button', { name: /Run selected/ }).click()
      await page.getByText('Test mode', { exact: false }).first().waitFor({ timeout: 60_000 })
      await page.getByRole('button', { name: /Hide inputs/ }).click()
      await page.getByRole('combobox').filter({ hasText: 'Select…' }).first().selectOption({ label: 'CC-400 Facilities' }).catch(async () => {
        await page.getByText('Select…', { exact: true }).last().click()
        await page.getByText('CC-400 Facilities', { exact: true }).last().click()
      })
      await page.getByPlaceholder('Reason for approving or rejecting').last().fill('Within the facilities budget; quote QT-5521 attached.')
      // The run so far, smaller, under the task.
      await page.getByRole('button', { name: /^Zoom level/ }).last().click()
      await page.getByRole('menuitem', { name: /^50%/ }).click()
      await page.waitForTimeout(500)
      // Down to the waiting Finance approval step.
      await page.mouse.move(800, 720)
      await page.mouse.wheel(0, 300)
      await page.waitForTimeout(500)
      await page.mouse.move(300, 600)
    },
  },
  {
    // /documents hero: document actions in the palette, Read Document's settings.
    name: 'documents-read',
    path: `/automations/${state.orders_workflow_id}`,
    collapseSidebar: true,
    ready: (page) => card(page, 'Read the orders workbook').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await page.getByRole('button', { name: 'Expand the node sidebar' }).click().catch(() => {})
      await page.getByRole('searchbox', { name: 'Search nodes' }).or(page.getByLabel('Search nodes')).first().fill('document')
      await page.waitForTimeout(400)
      await zoomTo(page, 75)
      await card(page, 'Read the orders workbook').click()
      await page.waitForTimeout(500)
      await centreCanvas(page, 'Read the orders workbook', 'Each order', 0.45)
    },
  },
  {
    // /documents: the Data panel at a later step lists Read Document's outputs.
    name: 'documents-data-picker',
    path: `/automations/${state.orders_workflow_id}`,
    collapseSidebar: true,
    ready: (page) => card(page, 'Log the order').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await zoomTo(page, 75)
      await card(page, 'Log the order').click()
      await page.waitForTimeout(400)
      await page.locator('[data-inspector]').getByRole('button', { name: 'Data', exact: true }).first().click()
      await page.waitForTimeout(600)
      await centreCanvas(page, 'Each order', 'Each order', 0.45)
    },
  },
  {
    // /documents: Compare Documents settings (original, revised, words, Word redline).
    name: 'documents-compare',
    path: `/automations/${state.compare_workflow_id}`,
    collapseSidebar: true,
    ready: (page) => card(page, 'Compare contract versions').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await zoomTo(page, 75)
      await card(page, 'Compare contract versions').click()
      await page.waitForTimeout(500)
      await centreCanvas(page, 'Compare contract versions', 'Compare contract versions', 0.4)
    },
  },
  {
    // /media hero + docs: Analyze Image → Redact Image (Gemini, faces + sensitive text) → Send Email.
    name: 'media-designer',
    path: `/automations/${state.photo_workflow_id}`,
    collapseSidebar: true,
    ready: (page) => card(page, 'Blur face and ID numbers').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await zoomTo(page, 75)
      await card(page, 'Blur face and ID numbers').click()
      await page.waitForTimeout(500)
      await centreCanvas(page, 'Analyze the photo', 'Blur face and ID numbers', 0.45)
    },
  },
  {
    // Docs → Media: Redact Image's sensitive-text settings (information types, regions).
    name: 'media-redact-settings',
    path: `/automations/${state.photo_workflow_id}`,
    collapseSidebar: true,
    ready: (page) => card(page, 'Blur face and ID numbers').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await zoomTo(page, 75)
      await card(page, 'Blur face and ID numbers').click()
      await page.waitForTimeout(500)
      await centreCanvas(page, 'Analyze the photo', 'Blur face and ID numbers', 0.45)
      // Open the Sensitive text section (information types, regions, categories).
      await page.evaluate(() => {
        const summary = [...document.querySelectorAll('[data-inspector] summary')].find((e) => e.textContent?.trim() === 'Sensitive text')
        if (summary?.parentElement) (summary.parentElement as HTMLDetailsElement).open = true
      })
      await page.waitForTimeout(300)
      await page.evaluate(() => {
        const el = [...document.querySelectorAll('[data-inspector] *')].find((e) => e.childElementCount === 0 && /^Action$/.test(e.textContent?.trim() ?? '')) as HTMLElement | undefined
        let pane = el?.parentElement ?? null
        while (pane && !(pane.scrollHeight > pane.clientHeight + 20 && getComputedStyle(pane).overflowY !== 'visible')) pane = pane.parentElement
        if (el && pane) pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12
      })
    },
  },
  {
    // /use-cases + docs: the support call flow with Transcribe selected.
    name: 'media-transcribe',
    path: `/automations/${state.call_workflow_id}`,
    collapseSidebar: true,
    ready: (page) => card(page, 'Transcribe the call').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await zoomTo(page, 75)
      await card(page, 'Transcribe the call').click()
      await page.waitForTimeout(500)
      await centreCanvas(page, 'Bleep card numbers', 'Bleep card numbers', 0.45)
    },
  },
  {
    name: 'media-transcribe-detail',
    path: `/automations/${state.call_workflow_id}`,
    collapseSidebar: true,
    ready: (page) => card(page, 'Transcribe the call').waitFor({ timeout: 30_000 }),
    render: (page, scale) => stepDetail(page, 'Transcribe the call', 'AI provider', scale),
  },
  {
    name: 'media-bleep-detail',
    path: `/automations/${state.call_workflow_id}`,
    collapseSidebar: true,
    ready: (page) => card(page, 'Bleep card numbers').waitFor({ timeout: 30_000 }),
    render: (page, scale) => stepDetail(page, 'Bleep card numbers', 'Sensitive speech', scale),
  },
  {
    // /documents: Save & Test of Orders import on a real workbook (served by mock-services), logs with Read Document's output.
    name: 'documents-test-run',
    path: `/automations/${state.orders_workflow_id}`,
    collapseSidebar: true,
    ready: 'Executed: Read the orders workbook',
    async prepare(page) {
      await page.getByRole('button', { name: /Save & test/ }).first().click()
      await page.getByPlaceholder('Orders workbook (.xlsx)', { exact: true }).first().fill(`${process.env.MOCK_URL ?? 'http://127.0.0.1:4010'}/files/demo-orders.xlsx`)
      await page.getByRole('button', { name: /Run selected/ }).click()
      await page.getByText(/Workflow (finished|completed)|\d+ passed/).first().waitFor({ timeout: 60_000 })
      await page.getByRole('button', { name: /Hide inputs/ }).click().catch(() => {})
      await page.getByText(/^Logs\s*\(\d+\)$/).first().click()
      await page.waitForTimeout(500)
      await page.getByText('Executed: Read the orders workbook', { exact: false }).first().click()
      await page.waitForTimeout(500)
      await page.mouse.move(300, 600)
    },
  },
  {
    name: 'run-detail',
    path: `/automations/runs/${state.failed_run_id}`,
    async prepare(page) {
      await scrollMain(page, 'Process view', 230)
      await zoomTo(page, 50)
      // The failed step and the steps around it, not the empty canvas above the trigger band.
      await page.mouse.move(800, 700)
      await page.mouse.wheel(0, 120)
      await page.waitForTimeout(400)
      await page.mouse.move(700, 140)
    },
  },


  {
    name: 'task-detail',
    path: `/tasks/${state.task_id}`,
    viewport: { width: 1440, height: 1240 },
    async prepare(page) {
      // Fill the typed fields as an approver would (not submitted).
      await page.getByText('Select…', { exact: true }).first().click().catch(() => {})
      await page.waitForTimeout(300)
      await page.getByText('CC-200 Sales', { exact: true }).first().click().catch(() => {})
      await page.getByPlaceholder('Reason for approving or rejecting').fill('PO-8812 matched; consulting hours agreed with Tailspin.').catch(() => {})
      await page.mouse.click(5, 300)
      await page.waitForTimeout(300)
    },
  },
  {
    name: 'integrations',
    path: `/integrations/${state.integration_id}`,
    async prepare(page) {
      await page.getByText('References', { exact: true }).first().click()
      await page.waitForTimeout(1200)
    },
  },
  { name: 'decision-table', path: `/automations/rules/${state.decision_table_id}` },
  { name: 'log-export', path: '/settings/log-export' },
  { name: 'reports', path: `/reports/${state.report_id}` },
  {
    // Homepage → Data and reports tab and /data-and-reports: "Sales performance 2026", a saved report
    // over the Sales orders data table with number cards, a monthly area chart, revenue by region and by
    // product line, and the grouped table below.
    name: 'reports-dashboard',
    path: `/reports/${state.sales_report_id}`,
    // The icon rail, like apps-revenue-crm and workflows-designer (more room for the charts).
    collapseSidebar: true,
    ready: async (page) => {
      await page.locator('[data-chart-id="by_month"] .recharts-surface').first().waitFor({ timeout: 30_000 })
      await page.locator('[data-chart-id="by_line"] .recharts-surface').first().waitFor({ timeout: 30_000 })
    },
  },
  // Nice to have
  { name: 'tasks-queue', path: '/tasks' },
  {
    name: 'email-template',
    path: '/automations/email-templates',
    async prepare(page) {
      await page.locator('button[title*="Edit" i], button[aria-label*="Edit" i]').first().click().catch(async () => {
        await page.getByText('Invoice approved', { exact: true }).first().click()
      })
      await page.waitForTimeout(1200)
    },
  },
  { name: 'data-table', path: `/data/${state.data_table_id}` },
  { name: 'custom-step', path: '/extensibility' },
  {
    name: 'roles',
    path: '/settings/governance',
    async prepare(page) {
      await scrollMain(page, 'Custom roles', 120)
    },
  },
  { name: 'api-keys', path: '/settings/api-keys' },
  // Run dialog for a workflow with three typed inputs (nothing is started).
  { name: 'run-workflow', path: '/automations', prepare: openRunDialog },
  // Live instance migration: Vendor onboarding runs wait on v1, v2 is published.
  // Nothing is migrated (the wizard stops at the plan).
  { name: 'live-instances', path: `/automations/${state.onboarding_workflow_id}`, collapseSidebar: true, prepare: (page) => openMigration(page, 'panel') },
  { name: 'migrate-instances', path: `/automations/${state.onboarding_workflow_id}`, collapseSidebar: true, prepare: (page) => openMigration(page, 'nodes') },
  { name: 'migrate-instances-review', path: `/automations/${state.onboarding_workflow_id}`, collapseSidebar: true, prepare: (page) => openMigration(page, 'review') },
  // Theme designer with an unsaved custom theme (the demo workspace keeps its own theme).
  { name: 'theme-designer', path: '/settings/theme', viewport: { width: 1440, height: 1100 }, waitUntil: 'load', prepare: (page) => customiseTheme(page, 'light') },
  { name: 'theme-designer-dark', path: '/settings/theme', viewport: { width: 1440, height: 1100 }, waitUntil: 'load', prepare: (page) => customiseTheme(page, 'dark') },

  // ── Agent (the in-app panel), answered by the scripted demo model in mock-agent.mjs ──
  {
    // /ai-assistants hero: the Agent proposes values for the Expense claim (nothing applied).
    name: 'assistant-form',
    path: `/fill/${state.expense_form_id}`,
    ready: 'Apply all',
    prepare: (page) => askAgent(page, EXPENSE_PROMPT, "that's your click"),
  },
  {
    // /ai-assistants: the same on a phone (full-height sheet), scrolled to the suggestions.
    name: 'assistant-form-phone',
    path: `/fill/${state.expense_form_id}`,
    viewport: { width: 390, height: 844 },
    ready: 'Apply all',
    async prepare(page) {
      await askAgent(page, EXPENSE_PROMPT, "that's your click")
      await page.getByText('Apply all', { exact: true }).last().scrollIntoViewIfNeeded()
    },
  },
  {
    // /ai-assistants: a task summarised, an outcome suggested and a note drafted (the person decides).
    name: 'assistant-task',
    path: `/tasks/${state.task_id}`,
    ready: 'Suggested outcome',
    prepare: (page) => askAgent(page, 'Summarise this request and suggest an outcome.', 'The decision is yours'),
  },
  {
    // /ai-assistants: the Agent beside the form designer, a confirmation card for the change (not confirmed).
    name: 'assistant-designer',
    path: `/automations/forms/${state.expense_form_id}`,
    collapseSidebar: true,
    ready: 'Confirm',
    prepare: (page) => askAgent(page, 'Add a work phone field with validation to this form.', 'Confirm'),
  },
  {
    // /ai-assistants: a build plan from a process description (Build all not pressed).
    name: 'assistant-plan',
    path: '/home',
    ready: 'Build all',
    async prepare(page) {
      await removeLeaveItems()
      await askAgent(page, LEAVE_PROMPT, 'Build all')
    },
  },
  {
    // /ai-assistants + docs: Build all → the build report (built items, checks, tests, what is not live yet).
    // The built items are removed again afterwards.
    name: 'assistant-build-report',
    path: '/home',
    ready: 'What needs your attention',
    async prepare(page) {
      await removeLeaveItems()
      await askAgent(page, LEAVE_PROMPT, 'Build all')
      await page.getByRole('button', { name: /^Build (all|it)$/ }).last().click()
      await page.getByText('Not live yet', { exact: false }).last().waitFor({ timeout: 120_000 })
      await page.getByText('Open the workflow to test it', { exact: false }).last().waitFor({ timeout: 30_000 })
    },
  },

  // ── Features shipped since the last refresh ──
  {
    // /connectors + docs → GitHub connector: the setup dialog (placeholder token, masked).
    name: 'connector-github',
    path: '/integrations?tab=connectors',
    ready: 'Default owner',
    async prepare(page) {
      await page.getByPlaceholder('Search connectors...').fill('GitHub')
      await page.waitForTimeout(800)
      await page.getByText('GitHub', { exact: true }).last().click()
      await page.getByText('Default owner', { exact: true }).waitFor({ timeout: 15_000 })
    },
  },
  {
    // Docs → GitHub / AWS connectors: an agent's GitHub tools with their risk (write, destructive = always approved).
    name: 'agent-connector-tools',
    path: `/agents/${state.github_agent_id}`,
    ready: 'delete_branch',
    async prepare(page) {
      await page.getByRole('tab', { name: /^Tools/ }).or(page.getByText(/^Tools$/)).first().click()
      await page.getByText('list_issues', { exact: true }).first().waitFor({ timeout: 15_000 })
      await scrollMain(page, 'list_issues', 150)
    },
  },
  {
    // Docs → Limits: Settings → Limits (instance administrators).
    name: 'settings-limits',
    path: '/settings/limits',
    ready: 'Largest attachment',
  },
  {
    // Docs → Data tables / governance: the Vendors table shared with two teams (Access tab).
    name: 'data-table-access',
    path: `/data/${state.data_table_id}?tab=access`,
    ready: async (page) => {
      await page.getByText('Procurement', { exact: true }).first().waitFor({ timeout: 30_000 })
      await page.getByText(/\d+ rows ·/).first().waitFor({ timeout: 15_000 }).catch(() => {})
    },
  },
  {
    // Docs → Task rules: the User Task step going to several people, decided by task rules.
    name: 'task-rules-designer',
    path: `/automations/${state.capex_workflow_id}`,
    collapseSidebar: true,
    viewport: { width: 1440, height: 1100 },
    ready: (page) => card(page, 'Finance leads approve').waitFor({ timeout: 30_000 }),
    async prepare(page) {
      await zoomTo(page, 75)
      await card(page, 'Finance leads approve').click()
      await page.locator('[data-user-task-config]').waitFor({ timeout: 15_000 })
      await setSection(page, 'Task', false)
      await page.evaluate(() => {
        const el = [...document.querySelectorAll('[data-inspector] *')].find((e) => e.childElementCount === 0 && e.textContent?.trim() === 'Assign to') as HTMLElement | undefined
        let pane = el?.parentElement ?? null
        while (pane && !(pane.scrollHeight > pane.clientHeight + 20 && getComputedStyle(pane).overflowY !== 'visible')) pane = pane.parentElement
        if (el && pane) pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12
      })
      await centreCanvas(page, 'Finance leads approve', 'Finance leads approve', 0.4)
    },
  },
  {
    // Docs → Task rules: where the rule stands on the task (Priya approved, one more lead needed).
    name: 'task-rules-progress',
    path: `/tasks/${state.capex_task_id}`,
    ready: 'Finance leads',
  },
  {
    // Docs → Tasks → My team: the manager's view of their reports' open tasks, by reporting line.
    name: 'tasks-my-team',
    path: '/tasks/team',
    ready: 'Priya Shah',
    async prepare(page) {
      // Open one person in the reporting-line tree: their own tasks show under them.
      await page.getByText('Accounts payable specialist', { exact: true }).first().click()
      await page.getByText('Remittance advice for INV-24018', { exact: false }).first().waitFor({ timeout: 15_000 })
    },
  },
  {
    // Docs → Teams: reporting lines on the Team page (who manages whom).
    name: 'team-reporting-lines',
    path: '/team',
    ready: 'Reporting lines',
  },
  {
    // Docs → Objects: Test on the "Vendors with invoices" object (joined rows).
    name: 'integrations-object-test',
    path: '/integrations?tab=objects',
    ready: 'Run again',
    async prepare(page) {
      await page.getByRole('button', { name: 'Test' }).first().click()
      const run = page.getByRole('button', { name: /^Run/ }).last()
      await run.waitFor({ timeout: 15_000 })
      if (!(await page.getByText('Run again').count())) await run.click()
      await page.getByText(/\d+ rows/).first().waitFor({ timeout: 30_000 })
      // Across to the vendor name and the joined invoice columns.
      await page.evaluate(() => {
        const th = [...document.querySelectorAll('th')].find((e) => e.textContent?.trim() === 'vendors.name') as HTMLElement | undefined
        let box = th?.parentElement ?? null
        while (box && !(box.scrollWidth > box.clientWidth + 20)) box = box.parentElement
        if (th && box) box.scrollLeft = th.offsetLeft - 8
      })
    },
  },
  {
    // Docs → Forms (lookups): a lookup on the Vendors table with Allow free text.
    name: 'forms-lookup-free-text',
    path: `/automations/forms/${state.expense_form_id}`,
    collapseSidebar: true,
    ready: 'Allow free text',
    async prepare(page) {
      await page.getByText('Merchant', { exact: true }).first().click()
      await page.locator('[data-testid="lookup-allow-free-text"]').waitFor({ timeout: 15_000 })
      await page.locator('[data-testid="lookup-allow-free-text"]').scrollIntoViewIfNeeded()
    },
  },
  {
    // /use-cases (training) : the attestation step of the gallery's training quiz, signed with a typed name (not submitted).
    name: 'forms-training-quiz',
    path: `/f/${state.training_form_id}`,
    viewport: { width: 1024, height: 640 },
    // "Signed" is inside the signature control's frame.
    ready: (page) => page.frames().find((f: any) => f.url().includes('ut-signature'))!.getByText('Signed', { exact: true }).waitFor({ timeout: 30_000 }),
    prepare: fillTrainingQuiz,
  },
  {
    // Docs → Forms (rules) + tutorial: the designer's Rules tab, one rule open (When / If / Then).
    name: 'forms-rules',
    path: `/automations/forms/${state.expense_form_id}`,
    collapseSidebar: true,
    viewport: { width: 1440, height: 1250 },
    ready: 'Receipt only for USD 75 or more',
    async prepare(page) {
      await page.getByRole('tab', { name: /^Rules/ }).first().click()
      await page.getByText('Training needs the course name', { exact: true }).first().click()
      await page.waitForTimeout(800)
    },
  },
]

/** Steps 1-3 of the training quiz (course lookup, ratings, Likert matrix, six answers), then the attestation, typed signature. */
async function fillTrainingQuiz(page: Page) {
  await page.getByLabel(/^Course/).first().click()
  await page.keyboard.type('sec', { delay: 50 })
  await page.waitForTimeout(1500)
  await page.getByRole('option').first().click()
  await page.waitForTimeout(800)
  await page.getByLabel(/^Your name/).fill('Jordan Lee')
  await page.getByLabel(/^Training completed on/).fill('2026-11-27')
  await page.getByRole('button', { name: /^Next/ }).click()
  await page.waitForTimeout(2000)
  for (const f of page.frames().slice(1)) {
    if (f.url().includes('ut-rating')) await f.getByRole('radio').nth(4).click()
    else if (f.url().includes('ut-likert')) {
      const groups = f.getByRole('radiogroup')
      for (let i = 0; i < (await groups.count()); i++) { const rs = groups.nth(i).getByRole('radio'); await rs.nth(Math.max(0, (await rs.count()) - 2)).click() }
    }
  }
  await page.getByRole('button', { name: /^Next/ }).click()
  await page.waitForTimeout(1200)
  for (const a of ['Report it as phishing and delete it', 'A long passphrase of four or more random words', 'Hand it to IT or security without plugging it in', 'Whenever you leave your desk', 'Deny it and report it to IT or security', 'Only in approved company systems']) {
    await page.getByText(a, { exact: true }).click()
  }
  await page.getByRole('button', { name: /^Next/ }).click()
  await page.waitForTimeout(2000)
  await page.getByText(/^I completed this training/).click()
  const sig = page.frames().find((f: any) => f.url().includes('ut-signature'))
  if (!sig) throw new Error('no signature control')
  await sig.getByRole('button', { name: 'Type your name instead' }).click()
  await page.waitForTimeout(500)
  await sig.getByRole('textbox').first().fill('Jordan Lee')
  await page.waitForTimeout(300)
  await sig.getByRole('button', { name: 'Use this signature' }).click()
  await page.waitForTimeout(1200)
}

const EXPENSE_PROMPT = 'Fill in this expense claim: a taxi from Seattle-Tacoma airport to the client meeting at Contoso on 5 November, $64.20.'
const LEAVE_PROMPT = 'Build this process: an employee requests leave with start and end dates and a reason. Their manager approves or declines it, and HR records the leave.'

/** Open the Agent, start a new conversation, send `prompt` and wait for `until` in the panel. */
async function askAgent(page: Page, prompt: string, until: string) {
  const open = page.getByRole('button', { name: /^(Open the Agent|Agent)$/ }).first()
  if (await open.count()) await open.click()
  const box = page.getByPlaceholder('Ask the Agent…').last()
  await box.waitFor({ timeout: 15_000 })
  const fresh = page.getByRole('button', { name: 'New conversation' }).last()
  if (await fresh.isEnabled().catch(() => false)) { await fresh.click(); await page.waitForTimeout(400) }
  await box.fill(prompt)
  await box.press('Enter')
  await page.getByText(until, { exact: false }).last().waitFor({ timeout: 90_000 })
  await page.waitForTimeout(800)
}

/** The Agent's build-plan shots create these: remove them so every capture builds afresh. */
async function removeLeaveItems() {
  const api = makeApi(readApiKey())
  const list = async (path: string) => {
    const data = await api('GET', `${path}${path.includes('?') ? '&' : '?'}limit=200`)
    return (Array.isArray(data) ? data : Object.values(data ?? {}).find(Array.isArray) ?? []) as any[]
  }
  for (const [path, names] of [['/workflows?active=false', ['Leave request']], ['/forms', ['Leave request', 'Leave approval']], ['/data-tables', ['Leave records']]] as const) {
    for (const item of await list(path)) if ((names as readonly string[]).includes(item.name)) await api('DELETE', `${path.split('?')[0]}/${item.id}`).catch(() => {})
  }
}

/** Start from a template, rebrand it (colours, fonts, shape) and show the Colours section. */
async function customiseTheme(page: Page, mode: 'light' | 'dark') {
  await page.getByText('Live preview', { exact: false }).first().waitFor({ timeout: 30_000 })
  await page.getByRole('button', { name: /^Midnight Blue/ }).first().click()
  await page.getByRole('textbox', { name: 'Theme name', exact: true }).fill('Northwind brand')
  // Collapse the template list, open Colours, Typography stays closed.
  await page.getByRole('button', { name: /^Start from template/ }).click()
  await page.getByRole('button', { name: /^Colours/ }).click()
  if (mode === 'dark') await page.getByRole('radio', { name: 'Dark', exact: true }).first().click()
  const colour = async (label: string, value: string) => page.getByRole('textbox', { name: label, exact: true }).fill(value)
  if (mode === 'light') {
    await colour('Primary', '#1D4ED8')
    await colour('Primary hover', '#1E40AF')
    await colour('Primary tint', '#DBEAFE')
    await colour('Accent', '#7C3AED')
  } else {
    await colour('Primary', '#60A5FA')
    await colour('Primary hover', '#93C5FD')
    await colour('Accent', '#A78BFA')
  }
  await page.getByRole('button', { name: /^Typography/ }).click()
  // Font pickers: a button that opens a searchable list (components/fonts/font-picker.tsx).
  const pickFont = async (slot: string, family: string) => {
    await page.locator(`button[data-font-picker][aria-label^="${slot}:"]`).first().click()
    await page.locator('input[data-font-search]').last().fill(family)
    await page.locator(`[data-font-option="google:${family}"]`).first().click()
    await page.waitForTimeout(300)
  }
  await pickFont('Body & UI', 'Plus Jakarta Sans')
  await pickFont('Display (headings)', 'Fraunces')
  await page.getByRole('radio', { name: 'Display font', exact: true }).first().click()
  await page.getByRole('button', { name: /^Typography/ }).click()
  await page.getByRole('radiogroup', { name: 'Preview mode' }).getByRole('radio', { name: mode === 'dark' ? 'Dark' : 'Light', exact: true }).click()
  // Settings pane back to the top of Colours (the page itself stays at the top).
  await page.evaluate(() => {
    const heading = [...document.querySelectorAll('button[aria-expanded]')].find((b) => b.textContent?.trim().startsWith('Colours')) as HTMLElement | undefined
    let pane = heading?.parentElement ?? null
    while (pane && getComputedStyle(pane).overflowY !== 'auto') pane = pane.parentElement
    if (heading && pane) pane.scrollTop += heading.getBoundingClientRect().top - pane.getBoundingClientRect().top - 120
  })
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(1500)
}

async function login(browser: any) {
  const context = await browser.newContext({ viewport: VIEWPORT, colorScheme: 'light' })
  const page = await context.newPage()
  await page.goto(`${APP_URL}/login`, { waitUntil: 'load' })
  await page.waitForTimeout(800)
  // A single-workspace instance fixes the organisation (no #tenant box).
  await page.locator('#email').waitFor({ timeout: 30_000 })
  if (await page.locator('#tenant').isVisible()) await page.fill('#tenant', DEMO.slug)
  await page.fill('#email', DEMO.email)
  await page.fill('#password', DEMO.password)
  await page.click('button[type=submit]')
  await page.waitForURL((url: URL) => !url.pathname.startsWith('/login'), { timeout: 30_000 })
  if (new URL(page.url()).pathname.startsWith('/onboarding')) {
    throw new Error('Demo owner landed on /onboarding: finish onboarding once in a browser (or mark it complete) and re-run.')
  }
  await page.waitForLoadState('networkidle')
  await context.storageState({ path: STATE_FILE })
  await context.close()
}

async function encode(png: Buffer): Promise<{ data: Buffer; quality: number; width: number; height: number }> {
  let last: Buffer = png
  for (const quality of [80, 76, 72, 68, 64, 60]) {
    last = await sharp(png).webp({ quality, effort: 6, smartSubsample: true }).toBuffer()
    if (last.length <= MAX_BYTES) {
      const meta = await sharp(last).metadata()
      return { data: last, quality, width: meta.width, height: meta.height }
    }
  }
  const meta = await sharp(last).metadata()
  return { data: last, quality: 60, width: meta.width, height: meta.height }
}

async function capture(browser: any, shot: Shot, scale: number) {
  const viewport = shot.viewport ?? VIEWPORT
  const context = await browser.newContext({ viewport, deviceScaleFactor: scale, colorScheme: 'light', storageState: STATE_FILE, reducedMotion: 'reduce' })
  await context.addInitScript((css: string) => {
    try { localStorage.setItem('theme', 'light') } catch { /* ignore */ }
    const add = () => { const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style) }
    if (document.head) add(); else document.addEventListener('DOMContentLoaded', add)
  }, CLEAN_CSS)
  const page = await context.newPage()
  const errors: string[] = []
  page.on('response', (r: any) => { if (r.status() >= 500) errors.push(`${r.status()} ${r.url()}`) })
  await page.goto(`${APP_URL}${shot.path}`, { waitUntil: 'load', timeout: 60_000 })
  // Live updates keep a connection open, so networkidle is only a short best effort.
  await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {})
  if (new URL(page.url()).pathname.startsWith('/login')) throw new Error('Session expired: delete scripts/screenshots/.out/browser-state.json and re-run.')
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(1200)
  await hideByText(page, 'Build with AI', 4)
  // The Agent's floating button only in the Agent shots.
  if (!shot.name.startsWith('assistant-')) await page.addStyleTag({ content: '[aria-label="Open the Agent"] { display: none !important; }' })
  if (shot.collapseSidebar) {
    await page.getByRole('button', { name: 'Collapse sidebar' }).first().click()
    await page.waitForTimeout(400)
  }
  if (shot.prepare) await shot.prepare(page)
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {})
  await page.waitForTimeout(800)
  await assertReady(page, shot)
  // No focus rings or tooltips left over from the steps above (zoom menu, clicks).
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
  const canvasEl = page.locator('[aria-label^="Workflow canvas"]').first()
  const canvasBox = (await canvasEl.count()) ? await canvasEl.boundingBox() : null
  if (canvasBox) await page.mouse.move(canvasBox.x + canvasBox.width - 6, canvasBox.y + 6)
  await page.waitForTimeout(300)
  // A dev server's Next.js badge lives in a shadow root that CLEAN_CSS can't reach.
  await page.evaluate(() => document.querySelectorAll('nextjs-portal').forEach((el) => el.remove()))
  let png: Buffer
  if (shot.render) {
    png = await shot.render(page, scale)
  } else if (shot.clip) {
    const box = await page.locator(shot.clip).first().boundingBox()
    if (!box) throw new Error(`clip element ${shot.clip} not found`)
    const raw: Buffer = await page.screenshot({ type: 'png', clip: { x: box.x + 1, y: box.y + 1, width: box.width - 2, height: box.height - 2 } })
    png = await sharp(raw).resize(Math.round(viewport.width * scale), Math.round(viewport.height * scale), { fit: 'cover', position: 'centre' }).png().toBuffer()
  } else {
    png = await page.screenshot({ type: 'png' })
  }
  await context.close()
  return { png, errors }
}

async function main() {
  ensureDir(SHOTS)
  const only = process.argv.slice(2)
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    if (!existsSync(STATE_FILE) || process.env.FRESH_LOGIN) await login(browser)
    // Drain the log shipper so Log Export shows caught-up destinations.
    if (process.env.CRON_SECRET) {
      for (let i = 0; i < 2; i++) {
        await fetch(`${APP_URL}/api/cron/ship-events?budget_ms=4000`, { method: 'POST', headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }).catch(() => null)
      }
    }
    const failed: string[] = []
    for (const shot of SHOTS_LIST) {
      if (only.length && !only.includes(shot.name)) continue
      try {
      let scale = 2
      let { png, errors } = await capture(browser, shot, scale)
      let out = await encode(png)
      if (out.data.length > MAX_BYTES) {
        scale = 1.5
        ;({ png, errors } = await capture(browser, shot, scale))
        out = await encode(png)
      }
      const file = join(SHOTS, `${shot.name}.webp`)
      writeFileSync(file, out.data)
      if (process.env.SCREENSHOT_DEBUG_DIR) writeFileSync(join(process.env.SCREENSHOT_DEBUG_DIR, `${shot.name}.png`), png)
      console.log(`${shot.name.padEnd(22)} ${String(out.width)}×${out.height}  ${(out.data.length / 1024).toFixed(0)} KB  q${out.quality} @${scale}x  ${shot.path}${errors.length ? `  (5xx: ${errors.join(', ')})` : ''}`)
      } catch (error) {
        // The previous image is kept; the run fails at the end.
        failed.push(shot.name)
        console.error(`${shot.name.padEnd(22)} FAILED (image not written): ${(error as Error).message.split('\n').slice(0, 3).join(' | ')}`)
      }
    }
    // assistant-build-report builds a leave process: never leave it in the demo workspace.
    await removeLeaveItems().catch((e) => console.error(`cleanup: ${(e as Error).message}`))
    if (failed.length) throw new Error(`${failed.length} shot(s) failed: ${failed.join(', ')}`)
  } finally {
    await browser.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

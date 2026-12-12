"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { AlertTriangle, Puzzle } from "lucide-react"
import { serverRead } from "@/lib/server-read"
import { acceptFrameMessage, clampFrameHeight, eventRateLimiter, hostMessage, newChannelId } from "@/lib/forms/custom-controls/bridge"
import { BRIDGE_LIMITS, type ControlState, type FormControlManifest, type FrameMessage } from "@/lib/forms/custom-controls/contract"
import { frameUrl } from "@/lib/forms/custom-controls/frame"
import { reservedHeight } from "@/lib/forms/custom-controls/loading"
import {
  appComponentCapabilities, appEventNames, componentEventEffects, componentEventPayload, resolveComponentContext, resolveComponentProps,
  type CustomComponentConfig,
} from "@/lib/apps/custom-component"
import type { ValueContext } from "@/lib/apps/params"
import type { AppWidget } from "@/lib/apps/schema"
import { readControlTheme, useControlTheme } from "@/components/forms/custom-control-field"
import { useAppRuntime } from "../runtime"
import { Empty, type WidgetContext } from "./kit"

/**
 * The Custom component widget (lib/apps/custom-component.ts): a web
 * component from the workspace library on an app page. It runs exactly as a
 * custom form control does — never inline, always in an
 * `<iframe sandbox="allow-scripts">` (opaque origin, no cookies, storage or
 * DOM of the app) served by /form-controls/frame/<tag>/<version> under its
 * own CSP (lib/forms/custom-controls/frame.ts) — and talks to the page only
 * through the bridge: every message is checked for source window, origin,
 * channel, shape, size, capability and (events) a declared event name before
 * it touches the page (lib/forms/custom-controls/bridge.ts).
 *
 * What it gets: its props (fixed or bound to variables / parameters /
 * filters / system values), its declared context, the app theme as --ut-*
 * tokens, the app / page / role in `context.app`, and its value from the
 * bound variable. What it can do: report its height (the card follows it),
 * change its value (sets the bound variable), and raise declared events —
 * the widget's reactions set variables / filters, then the rule trigger
 * "Custom component event" runs any rules. Missing, disabled or form-only
 * components degrade to a note; a component that navigates its frame away
 * is torn down.
 */

type ManifestRead = { tag: string; name: string; version: string; manifest: FormControlManifest }

function useComponentManifest(app: string, tag: string, version: string) {
  return useQuery({
    queryKey: ["apps", "component", app, tag, version],
    enabled: !!app && !!tag && !!version,
    staleTime: 60_000,
    retry: false,
    queryFn: async (): Promise<ManifestRead> => {
      const { data, error } = await serverRead("apps.component", { app, tag, version })
      if (error || !data) throw new Error(typeof error === "string" ? error : (error as { message?: string } | null)?.message ?? "The component is not available")
      return data as ManifestRead
    },
  })
}

function Problem({ text }: { text: string }) {
  return <Empty text={text} icon={<AlertTriangle className="size-5 text-warning" aria-hidden />} />
}

export function CustomComponentWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const c = widget.config as CustomComponentConfig
  const read = useComponentManifest(context.app, c.tag, c.version)
  if (!c.tag || !c.version) return <Empty text="Choose a plugin in the widget settings (Extensibility → Form controls)." icon={<Puzzle className="size-5 text-fg-subtle" aria-hidden />} />
  if (read.isPending) return <div className="h-full min-h-12 animate-pulse rounded-lg bg-subtle" aria-label={`Loading ${c.name ?? c.tag}`} data-custom-component-loading />
  if (read.isError || !read.data) {
    const reason = read.error instanceof Error ? read.error.message : ""
    return <Problem text={`${c.name ?? c.tag} isn’t available${reason ? `: ${reason}` : ""}.${context.preview ? " Check Extensibility → Form controls (enabled, and not marked form-only)." : ""}`} />
  }
  return <ComponentFrame widget={widget} context={context} config={c} loaded={read.data} />
}

function ComponentFrame({ widget, context, config, loaded }: { widget: AppWidget; context: WidgetContext; config: CustomComponentConfig; loaded: ManifestRead }) {
  const { manifest } = loaded
  const runtime = useAppRuntime()
  const anchor = useRef<HTMLDivElement>(null)
  const iframe = useRef<HTMLIFrameElement>(null)
  const channel = useMemo(() => newChannelId(), [])
  const theme = useControlTheme(anchor)
  const events = useMemo(() => appEventNames(manifest), [manifest])
  const capabilities = useMemo(() => appComponentCapabilities(manifest), [manifest])
  const [ready, setReady] = useState(false)
  const [connected, setConnected] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [plainDocument, setPlainDocument] = useState(false)
  const [height, setHeight] = useState(() => reservedHeight(manifest.size, null))
  const [srcMode, setSrcMode] = useState<"light" | "dark" | null>(null)
  const sent = useRef("")
  const loads = useRef(0)
  const greeted = useRef(false)
  const fromControl = useRef<Array<{ json: string; at: number }>>([])
  const allow = useRef(eventRateLimiter())

  // Everything the component is told, from the page as it is now.
  const scope = runtime?.scope
  const filters = runtime?.filters ?? context.filters
  const valueCtx = useMemo<ValueContext>(() => ({ filters: filters as Record<string, unknown>, ...(scope ? { scope, variables: scope.var } : {}), app: context.appSlug, page: scope?.sys.page.slug ?? undefined }), [filters, scope, context.appSlug])
  const props = useMemo(() => resolveComponentProps(manifest.props, config, valueCtx), [manifest.props, config, valueCtx])
  const contextFields = useMemo(() => resolveComponentContext(manifest.context, config.context_map, valueCtx), [manifest.context, config.context_map, valueCtx])
  const value = config.value_variable ? (scope?.var as Record<string, unknown> | undefined)?.[config.value_variable] ?? null : manifest.value.default ?? null
  const state = useMemo<ControlState>(() => ({
    value,
    disabled: false,
    readonly: false,
    required: false,
    invalid: false,
    error: null,
    props,
    theme,
    locale: typeof navigator !== "undefined" ? navigator.language : "en",
    context: {
      fields: contextFields,
      field_key: widget.id,
      form_id: null,
      task_id: null,
      workflow_id: null,
      app: { id: context.app, slug: context.appSlug ?? "", page: scope?.sys.page.slug ?? context.page, role: context.role ?? null },
    },
    label: widget.title?.trim() || manifest.name,
    description: manifest.description ?? null,
    capabilities,
  }), [value, props, theme, contextFields, widget.id, widget.title, context.app, context.appSlug, context.page, context.role, scope, manifest.name, manifest.description, capabilities])
  const stateRef = useRef(state)
  const runtimeRef = useRef(runtime)
  const configRef = useRef(config)
  const setFilterRef = useRef(context.setFilter)
  useEffect(() => { stateRef.current = state; runtimeRef.current = runtime; configRef.current = config; setFilterRef.current = context.setFilter })

  useLayoutEffect(() => { setSrcMode((prev) => prev ?? readControlTheme(anchor.current).mode) }, [])
  const src = srcMode ? `${frameUrl(loaded.tag, loaded.version, { target: "app" })}#c=${channel}&m=${srcMode}` : null

  const post = useCallback((message: Parameters<typeof hostMessage>[1]) => {
    // Opaque-origin frame: the target origin can only be '*'; the frame checks the source (its parent) and the channel.
    iframe.current?.contentWindow?.postMessage(hostMessage(channel, message), "*")
  }, [channel])

  useEffect(() => {
    function sendInit() {
      greeted.current = true
      if (sent.current) return
      sent.current = JSON.stringify(stateRef.current)
      post({ type: "init", state: stateRef.current })
      setConnected(true)
    }
    function onEvent(name: string, detail: unknown) {
      if (!allow.current()) { console.warn(`[custom component ${loaded.tag}] event dropped: more than ${BRIDGE_LIMITS.eventsPerSecond} a second`); return }
      const rt = runtimeRef.current
      for (const effect of componentEventEffects(configRef.current.on_event, name, detail)) {
        if (effect.kind === "set_variable") { const problem = rt?.setVariable(effect.name, effect.value); if (problem) console.warn(`[custom component ${loaded.tag}] ${problem}`) }
        else setFilterRef.current?.(effect.filter, effect.value)
      }
      if (rt?.listens("component_event", widget.id)) void rt.raise({ type: "component_event", widget: widget.id, event: name, payload: componentEventPayload(widget.id, name, detail) })
    }
    function handle(message: FrameMessage) {
      switch (message.type) {
        case "hello": sendInit(); break
        case "ready": sendInit(); setReady(true); setFailure(null); break
        case "resize": setHeight(clampFrameHeight(message.height, manifest.size)); break
        case "error": setFailure(message.message); break
        case "change": {
          const name = configRef.current.value_variable
          if (!name) break
          fromControl.current = [...fromControl.current.filter((r) => Date.now() - r.at < 1500).slice(-9), { json: JSON.stringify(message.value), at: Date.now() }]
          const problem = runtimeRef.current?.setVariable(name, message.value)
          if (problem) console.warn(`[custom component ${loaded.tag}] ${problem}`)
          break
        }
        case "event": onEvent(message.name, message.detail); break
        case "request": {
          // Apps grant `network` only: map tiles through the server (approved hosts checked there too).
          if (message.kind === "tile") {
            const { z, x, y } = message.payload as { z: number; x: number; y: number }
            fetch(`/form-controls/tiles/${encodeURIComponent(loaded.tag)}/${z}/${x}/${y}.png`, { credentials: "same-origin" })
              .then(async (res) => { if (!res.ok) throw new Error(res.status === 403 ? "Map tiles are not approved for this component" : "The map tile is not available"); return { type: res.headers.get("content-type")?.split(";")[0] || "image/png", bytes: await res.arrayBuffer() } })
              .then((result) => post({ type: "response", request_id: message.request_id, ok: true, result }))
              .catch((error: unknown) => post({ type: "response", request_id: message.request_id, ok: false, error: error instanceof Error ? error.message : "Request failed" }))
          } else post({ type: "response", request_id: message.request_id, ok: false, error: "Not available in apps" })
          break
        }
        default: break
      }
    }
    function onMessage(event: MessageEvent) {
      const result = acceptFrameMessage({ source: event.source, origin: event.origin, data: event.data }, { frameWindow: iframe.current?.contentWindow, channel, capabilities: stateRef.current.capabilities, events })
      if (!result.ok) {
        if (result.reason === "capability" || result.reason === "size" || result.reason === "event") console.warn(`[custom component ${loaded.tag}] message refused: ${result.reason}${result.detail ? ` (${result.detail})` : ""}`)
        return
      }
      handle(result.message)
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [channel, events, loaded.tag, manifest.size, post, widget.id])

  // After the init: send what changed (never the component's own value straight back).
  useEffect(() => {
    if (!connected) return
    const json = JSON.stringify(state)
    if (json === sent.current) return
    const before = JSON.parse(sent.current || "{}") as Record<string, unknown>
    const changed: Partial<ControlState> = {}
    for (const [key, v] of Object.entries(state) as Array<[keyof ControlState, unknown]>) {
      if (JSON.stringify(before[key]) === JSON.stringify(v)) continue
      if (key === "value" && fromControl.current.some((r) => r.json === JSON.stringify(v) && Date.now() - r.at < 1500)) continue
      ;(changed as Record<string, unknown>)[key] = v
    }
    sent.current = json
    if (Object.keys(changed).length) post({ type: "update", state: changed })
  }, [state, connected, post])

  const shown = ready || plainDocument
  const fixed = widget.height === "fixed"
  return (
    <div ref={anchor} className={fixed ? "relative h-full overflow-auto" : "relative"} data-custom-component={loaded.tag} data-component-version={loaded.version} data-component-ready={ready ? "true" : "false"}>
      {!shown && !failure && <div className="absolute inset-0 animate-pulse rounded-lg bg-subtle" aria-hidden />}
      {src && !failure && <iframe
        ref={iframe}
        src={src}
        title={widget.title?.trim() || manifest.name}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        allow=""
        className="relative block w-full"
        style={{ height, border: 0, colorScheme: theme.mode, background: "transparent", opacity: shown ? 1 : 0, transition: "opacity var(--fm-gate-dur, 100ms) var(--ds-ease-out)" }}
        onLoad={() => {
          loads.current += 1
          // A second load is the component navigating its own frame away: stop talking to it.
          if (loads.current > 1) {
            setReady(false)
            setFailure("The component tried to navigate away and was stopped")
            if (iframe.current) iframe.current.src = "about:blank"
            return
          }
          // No bridge in the document (the server answered with an error page — disabled, missing): show that page.
          window.setTimeout(() => { if (!greeted.current) setPlainDocument(true) }, 400)
        }}
        data-custom-component-frame
      />}
      {failure && <Problem text={`${manifest.name}: ${failure}`} />}
    </div>
  )
}

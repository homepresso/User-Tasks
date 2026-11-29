/**
 * Runs once when a Next.js server instance starts (Node.js runtime only).
 *
 * 1. Sources ENCRYPTION_KEY from the secret store when it isn't a plain env
 *    value (lib/providers/secrets/bootstrap.ts). Awaited: requests must not
 *    be served before stored secrets can be decrypted; a failure is fatal.
 * 2. Loads the KMS-wrapped data keys (lib/providers/kms/bootstrap.ts), also
 *    awaited: with KMS_PROVIDER=env and no data keys (the default) this is
 *    one lookup and nothing else; any other KMS provider fails closed.
 * 2b. Registers the processing provider lookup (lib/processing/provider-registry):
 *    the processing add-on's mode decides whether the web app runs queued work.
 * 3. Starts the in-process scheduler worker when SCHEDULER_PROVIDER=worker
 *    (lib/scheduler/runtime.ts), in the background. Never on Vercel:
 *    serverless functions don't stay up between requests, so Vercel
 *    deployments use pg_cron or Vercel Cron (external) instead.
 *
 * 4. Self-hosted only: when the install has no workspaces and no users yet,
 *    logs the first-run setup code (lib/setup/state.ts), in the background.
 *
 * Neither runs during `next build`.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  if (process.env.NEXT_PHASE === 'phase-production-build') return
  const { bootstrapEncryptionKey } = await import('./lib/providers/secrets/bootstrap')
  await bootstrapEncryptionKey()
  const { bootstrapKms } = await import('./lib/providers/kms/bootstrap')
  await bootstrapKms()
  // Where queued work runs: the processing add-on's provider, when installed and licensed.
  const { registerProcessingProviderResolver } = await import('./lib/processing/provider-registry')
  registerProcessingProviderResolver()
  // Instance limits (lib/limits): register the background refresher synchronous limit reads use, and load them once.
  void import('./lib/limits/server').then((m) => m.primeLimits()).catch(() => undefined)
  // Self-hosted, brand-new install: print the setup code (never blocks
  // startup; cloud never checks). Inline, after the runtime check above, so
  // the edge build drops it.
  void (async () => {
    const { setupDb, setupNeeded } = await import('./lib/setup/server')
    if (!(await setupNeeded({ fresh: true }))) return
    const { announceSetupCode } = await import('./lib/setup/state')
    await announceSetupCode(setupDb(), { startup: true })
  })().catch((error: Error) => console.warn(`[setup] ${error.message}`))
  // Identity providers' sign-in origins for embeddable pages' frame-src (automatic sign-in in a frame).
  void import('./lib/providers/auth/sso/auto-server').then((m) => m.warmSsoFrameSources()).catch(() => undefined)
  if (process.env.VERCEL) return
  const { startSchedulerWorker } = await import('./lib/scheduler/runtime')
  void startSchedulerWorker().catch((error: Error) => console.error(`[scheduler] worker failed to start: ${error.message}`))
}


/**
 * Every server error (render, route handler, server action, proxy) as one
 * JSON line with its digest and request id (lib/request-error-log.ts).
 */
export async function onRequestError(
  error: unknown,
  request: { path: string; method: string; headers: Record<string, string | string[] | undefined> },
  context: { routerKind?: string; routePath?: string; routeType?: string; renderSource?: string },
) {
  try {
    const { requestErrorLine } = await import('./lib/request-error-log')
    console.error(requestErrorLine(error, request, context))
  } catch {
    // Never let error reporting throw.
  }
}

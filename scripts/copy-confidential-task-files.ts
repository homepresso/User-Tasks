/**
 * One-off: move confidential workspace files out of the public task-files
 * bucket (pen test 2026-12-09, F-1 follow-up). Idempotent; safe to re-run.
 * NOT run automatically: the owner decides when, after the deploy that
 * creates task-files-private (migration 20270216100400).
 *
 * Usage:
 *   npx tsx scripts/copy-confidential-task-files.ts [--apply] [--copy] [--backfill] [--delete-source]
 *
 *   (no flags)        dry run of --copy and --backfill: reports what would change
 *   --apply           actually write (without it nothing is changed)
 *   --copy            copy data-tables/, agent-knowledge/, workflow-files/ objects
 *                     from task-files to task-files-private (same keys; existing
 *                     private copies are skipped)
 *   --backfill        rewrite stored links (data-table cells and history, agent
 *                     knowledge, workflow / agent run values, task metadata) to
 *                     the private object
 *   --delete-source   with --copy: remove each public copy once its private copy
 *                     exists with the same size (this is what finally kills the
 *                     old public URLs; run it after checking the copy)
 *
 * Reads the same environment as the app (.env.local / .env in the current
 * folder, then the shell): storage provider settings and the service-role
 * database credentials. Links resolve to the authorised route before and
 * after this runs (lib/storage/refs.ts), and /files falls back to the public
 * copy until it is deleted, so the steps can run in any order. Updating a
 * data-table row's JSON here does not fire data-table workflows (those are
 * started by the app's row services, not by the database).
 */
import { loadLocalEnv } from '../packages/admin/src/local-env'

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`)
}

async function main() {
  loadLocalEnv(process.cwd())
  const apply = flag('apply')
  const explicit = flag('copy') || flag('backfill')
  const doCopy = explicit ? flag('copy') : true
  const doBackfill = explicit ? flag('backfill') : true
  const deleteSource = flag('delete-source')
  const dryRun = !apply
  const log = (line: string) => console.log(line)
  console.log(`copy-confidential-task-files: ${dryRun ? 'DRY RUN (add --apply to write)' : 'applying'}`)

  const { getStorageProvider } = await import('../lib/providers/storage')
  const { copyConfidentialObjects, backfillConfidentialLinks } = await import('../lib/storage/confidential-migration')
  const { writesStorageRefs } = await import('../lib/storage/persist')
  const storage = await getStorageProvider()

  if (doCopy) {
    const report = await copyConfidentialObjects(storage, { dryRun, deleteSource, log })
    console.log(`copy: scanned ${report.scanned}, ${dryRun ? 'would copy' : 'copied'} ${report.copied}, already private ${report.alreadyPrivate}, public copies ${dryRun ? 'that would be ' : ''}deleted ${report.deletedSource}, failed ${report.failed.length}`)
    for (const f of report.failed) console.error(`  failed ${f.key}: ${f.error}`)
  }

  if (doBackfill) {
    const { requireServiceDb } = await import('../lib/providers/db')
    const reports = await backfillConfidentialLinks(requireServiceDb(), { refs: writesStorageRefs(storage.id), dryRun, log })
    for (const r of reports) console.log(`backfill ${r.table}: scanned ${r.scanned}, ${dryRun ? 'would rewrite' : 'rewrote'} ${r.rewritten}, failed ${r.failed}`)
  }
}

main().catch((error) => {
  console.error(`copy-confidential-task-files: ${(error as Error).message}`)
  process.exit(1)
})

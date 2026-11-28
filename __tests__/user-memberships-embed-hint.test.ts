/**
 * user_memberships has two foreign keys to users (user_id and, since
 * 20261118000000, manager_user_id). An embed written as `users(...)` from
 * user_memberships is ambiguous: the data API answers PGRST201 ("more than
 * one relationship") and the read fails. Every such embed must name the
 * member key: `users!user_memberships_user_id_fkey(...)`.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) files(p, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}

describe('user_memberships → users embeds name their foreign key', () => {
  it('has no ambiguous users(...) embed on a user_memberships select', () => {
    const offenders: string[] = []
    const re = /from\(\s*['"]user_memberships['"]\s*\)\s*\.select\(\s*(['"`])([^'"`]*)\1/g
    for (const root of ['lib', 'app', 'components']) {
      for (const f of files(root)) {
        const src = readFileSync(f, 'utf8')
        for (const m of src.matchAll(re)) {
          if (/(^|[\s,:(])users(!inner)?\(/.test(m[2])) offenders.push(`${f}: ${m[2]}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })
})

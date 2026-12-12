import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { keyFingerprint, packPackage, publicKeyBase64, unpackPackage } from '@/lib/packages/format'
import { readZip, writeZip } from '@/lib/packages/zip'
import { toPackageFiles, type PackageContents } from '@/lib/packages/build'
import { signerTrust, workspaceTag, SIGNER_TRUSTS } from '@/lib/packages/signing'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Pen test 2026-12-09 SURF-GX-2: one instance key signs every workspace's
// packages, so "signed by this instance" must only be shown to the workspace
// that built the package (or a caller who manages packages there too).

const TENANT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function key() {
  const { privateKey } = generateKeyPairSync('ed25519')
  return { pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), fingerprint: keyFingerprint(publicKeyBase64(privateKey)) }
}

function contents(): PackageContents {
  return {
    header: { id: '11111111-1111-4111-8111-111111111111', name: 'P', slug: 'p', version: '1.0.0', description: '', author: 'x', created_at: '2026-12-10T00:00:00.000Z', readme: '' },
    assets: {},
    data: {},
    requirements: [],
    dependencies: [],
  } as unknown as PackageContents
}

describe('workspaceTag / signerTrust', () => {
  it('is stable, case-insensitive on the fingerprint and differs per workspace', () => {
    expect(workspaceTag('AB:CD', TENANT_A)).toBe(workspaceTag('ab:cd', TENANT_A))
    expect(workspaceTag('ab:cd', TENANT_A)).not.toBe(workspaceTag('ab:cd', TENANT_B))
    expect(workspaceTag('ab:cd', TENANT_A)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('shows instance trust only to the building workspace (or one the caller manages)', () => {
    const fp = 'ab:cd'
    const tag = workspaceTag(fp, TENANT_A)
    expect(signerTrust(fp, fp, { sourceWorkspace: tag, tenantIds: [TENANT_A] })).toBe('instance')
    expect(signerTrust(fp, fp, { sourceWorkspace: tag.toUpperCase(), tenantIds: [TENANT_A] })).toBe('instance')
    expect(signerTrust(fp, fp, { sourceWorkspace: tag, tenantIds: [TENANT_B] })).toBe('instance_other_workspace')
    expect(signerTrust(fp, fp, { sourceWorkspace: tag, tenantIds: [TENANT_B, TENANT_A] })).toBe('instance')
    // Legacy package with no tag: no longer claims to be this workspace's.
    expect(signerTrust(fp, fp, { sourceWorkspace: null, tenantIds: [TENANT_A] })).toBe('instance_other_workspace')
    expect(signerTrust(null, fp, { sourceWorkspace: tag, tenantIds: [TENANT_A] })).toBe('unsigned')
    expect(signerTrust('ee:ff', fp, { sourceWorkspace: tag, tenantIds: [TENANT_A] })).toBe('untrusted')
  })

  it('the API schema accepts every trust value', () => {
    const src = readFileSync(join(__dirname, '..', 'lib/api-schemas/packages.ts'), 'utf8')
    const enumSrc = src.match(/trust: z\.enum\(\[([^\]]*)\]\)/)?.[1] ?? ''
    expect(enumSrc.match(/'[a-z_]+'/g)?.map((t) => t.slice(1, -1)).sort()).toEqual([...SIGNER_TRUSTS].sort())
  })
})

describe('source_workspace is signed', () => {
  it('a re-tagged package fails its checksum', () => {
    const k = key()
    const header = { ...toPackageFiles(contents()).header, source_workspace: workspaceTag(k.fingerprint, TENANT_B) }
    const { bytes } = packPackage({ ...toPackageFiles(contents()), header, signingKeyPem: k.pem })
    const ok = unpackPackage(bytes)
    expect(ok.verification).toMatchObject({ valid: true, signature_ok: true })
    expect(ok.manifest.source_workspace).toBe(workspaceTag(k.fingerprint, TENANT_B))
    expect(signerTrust(ok.verification.fingerprint, k.fingerprint, { sourceWorkspace: ok.manifest.source_workspace, tenantIds: [TENANT_A] })).toBe('instance_other_workspace')

    // Attacker in workspace B rewrites the tag to workspace A's.
    const forged = writeZip(readZip(bytes).map((e) => e.path === 'manifest.json'
      ? { path: e.path, data: Buffer.from(Buffer.from(e.data).toString('utf8').replace(workspaceTag(k.fingerprint, TENANT_B), workspaceTag(k.fingerprint, TENANT_A))) }
      : e))
    expect(unpackPackage(forged).verification).toMatchObject({ valid: false, checksum_ok: false })
  })
})

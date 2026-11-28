import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { blake2b, encryptGitHubSecret, hsalsa20, openSealedBox, poly1305, sealedBox } from '@/lib/connectors/github/sealed-box'

/**
 * libsodium crypto_box_seal compatibility. The vectors were produced with
 * libsodium 1.0.20 (crypto_box_seed_keypair over bytes 0..31,
 * crypto_box_seal, crypto_generichash); a box sealed by this module was also
 * opened by libsodium's crypto_box_seal_open when the module was written.
 */
const V = {
  pk: 'RwHQhIhFH1RaQJ+1iuPlhYHKQKw/fxFGmM1x3qxzygE=',
  sk: 'PZTupJxYCu+BaTV2K+BJVZ1tFEDe3hLmoSXxhB//jm8=',
  msg: 'aGVsbG8gc2VhbGVkIHdvcmxkIOKckyBoZWxsbyBzZWFsZWQgd29ybGQg4pyTIGhlbGxvIHNlYWxlZCB3b3JsZCDinJMgaGVsbG8gc2VhbGVkIHdvcmxkIOKckyBoZWxsbyBzZWFsZWQgd29ybGQg4pyTIA==',
  sealed: 'Om/dYYOiS++xHeV7F5KsCLu9iUBhauI57lS4PmPEvTFe8kTgXMb8AMLp3b0Anc0bkMqu8qgLaz008HJ98Z38JNRsCTmooawrNPPET7lGbkrVrcogu6WITTA+aidUeVDC0N6sSDyqK+s4z0rA0GbEJffbctncrGn8EaKXyaiKJJG9MY/7KJwxCUIXzfi3BKH0LsSsqMX5OK54aiAvlkn7mTgS7g==',
  // A box this module sealed for "my secret value" (opened by libsodium).
  mine: 'PquJ6XdyXFOOM1fs+zTM81r2ABbImlokuPh8bqZwKDH1hY7Fhp6m0LIzd+Gvi4KdUM17UMfDaSN1WT+SawCQ',
  b2: { abc24: '56a17e38cc371a46b12c32f18e0c61de2a84e9c2555b114e', empty24: 'ab3b5331a7135ed50d0f182d026e60abdb3646fd51bcf8a3', big24: 'bf619430e2a6ef0ba481d4219ca9164298be668bdfe90dcd', block24: '9ff4abe3fc3c8006f8a2922a9ded93c51fcf063f0eccf365' },
}
const b64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'))
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const big = new Uint8Array(300).map((_, i) => (i * 7) % 256)

describe('BLAKE2b', () => {
  it('matches libsodium crypto_generichash (24-byte digests) and Node blake2b512', async () => {
    expect(hex(blake2b(Buffer.from('abc'), 24))).toBe(V.b2.abc24)
    expect(hex(blake2b(new Uint8Array(0), 24))).toBe(V.b2.empty24)
    expect(hex(blake2b(big, 24))).toBe(V.b2.big24)
    expect(hex(blake2b(new Uint8Array(128), 24))).toBe(V.b2.block24)
    const { createHash } = await import('node:crypto')
    for (const len of [0, 1, 127, 128, 129, 300]) {
      const input = big.subarray(0, len)
      expect(hex(blake2b(input, 64))).toBe(createHash('blake2b512').update(input).digest('hex'))
    }
  })
})

describe('Poly1305 / HSalsa20', () => {
  it('Poly1305 matches RFC 8439 §2.5.2', () => {
    const key = Buffer.from('85d6be7857556d337f4452fe42d506a80103808afb0db2fd4abff6af4149f51b', 'hex')
    expect(hex(poly1305(Buffer.from('Cryptographic Forum Research Group'), key))).toBe('a8061dc1305136c6c22b8baf0c0127a9')
  })
  it('HSalsa20 matches the NaCl test vector (crypto_core_hsalsa20)', () => {
    // From the NaCl "core1" test: shared secret → first-level key.
    const shared = Buffer.from('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742', 'hex')
    expect(hex(hsalsa20(shared, new Uint8Array(16)))).toBe('1b27556473e985d462cd51197a9a46c76009549eac6474f206c4ee0844f68389')
  })
})

describe('sealed boxes', () => {
  it('opens a box sealed by libsodium', () => {
    const opened = openSealedBox(b64(V.sealed), b64(V.pk), b64(V.sk))
    expect(opened && Buffer.from(opened).toString('base64')).toBe(V.msg)
  })
  it('opens its own libsodium-verified box', () => {
    expect(Buffer.from(openSealedBox(b64(V.mine), b64(V.pk), b64(V.sk))!).toString()).toBe('my secret value')
  })
  it('round-trips any length and rejects tampering or the wrong key', () => {
    const { publicKey, privateKey } = generateKeyPairSync('x25519')
    const pk = new Uint8Array(Buffer.from(String(publicKey.export({ format: 'jwk' }).x), 'base64url'))
    const sk = new Uint8Array(Buffer.from(String(privateKey.export({ format: 'jwk' }).d), 'base64url'))
    for (const len of [0, 1, 31, 32, 64, 65, 1000]) {
      const msg = big.slice(0, Math.min(len, 300)).length === len ? big.slice(0, len) : new Uint8Array(len).fill(7)
      const sealed = sealedBox(msg, pk)
      expect(sealed.length).toBe(48 + len)
      expect(hex(openSealedBox(sealed, pk, sk)!)).toBe(hex(msg))
    }
    const sealed = sealedBox(Buffer.from('x'), pk)
    sealed[sealed.length - 1] ^= 1
    expect(openSealedBox(sealed, pk, sk)).toBeNull()
    expect(openSealedBox(sealedBox(Buffer.from('x'), pk), b64(V.pk), b64(V.sk))).toBeNull()
  })
  it('encryptGitHubSecret is base64 of a fresh box each time', () => {
    const a = encryptGitHubSecret('value', V.pk)
    const b = encryptGitHubSecret('value', V.pk)
    expect(a).not.toBe(b)
    expect(Buffer.from(openSealedBox(b64(a), b64(V.pk), b64(V.sk))!).toString()).toBe('value')
    expect(() => encryptGitHubSecret('v', Buffer.from('short').toString('base64'))).toThrow(/32 bytes/)
  })
})

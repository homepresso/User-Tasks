/**
 * libsodium sealed boxes (crypto_box_seal), as GitHub requires for Actions,
 * Dependabot and Codespaces secrets: the value is encrypted to the
 * repository / organization / environment public key, so only GitHub can
 * read it.
 *
 *   sealed = epk || XSalsa20-Poly1305(m, nonce = BLAKE2b-192(epk || pk), key = HSalsa20(X25519(esk, pk)))
 *
 * Node's crypto does the X25519 key agreement; it has no XSalsa20, HSalsa20,
 * standalone Poly1305 or BLAKE2b with a 24-byte digest (blake2b512 only), so
 * those small primitives are implemented here rather than adding a
 * dependency. Secrets are small (GitHub caps them at 48 KB), so the BigInt
 * Poly1305 / BLAKE2b are fast enough. Verified against libsodium output in
 * __tests__/github-sealed-box.test.ts.
 */

import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from 'node:crypto'

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')

/* ── Salsa20 / HSalsa20 / XSalsa20 ── */

const SIGMA = Buffer.from('expand 32-byte k', 'ascii')

function u32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
}

function rotl(v: number, c: number): number {
  return ((v << c) | (v >>> (32 - c))) >>> 0
}

/** The Salsa20 state for key (32), 16 bytes of input (nonce||counter or HSalsa20 input). */
function salsaState(key: Uint8Array, input: Uint8Array): Uint32Array {
  const s = new Uint32Array(16)
  s[0] = u32(SIGMA, 0); s[5] = u32(SIGMA, 4); s[10] = u32(SIGMA, 8); s[15] = u32(SIGMA, 12)
  for (let i = 0; i < 4; i++) s[1 + i] = u32(key, i * 4)
  for (let i = 0; i < 4; i++) s[11 + i] = u32(key, 16 + i * 4)
  for (let i = 0; i < 4; i++) s[6 + i] = u32(input, i * 4)
  return s
}

function salsaRounds(x: Uint32Array): void {
  for (let i = 0; i < 20; i += 2) {
    x[4] ^= rotl((x[0] + x[12]) >>> 0, 7); x[8] ^= rotl((x[4] + x[0]) >>> 0, 9)
    x[12] ^= rotl((x[8] + x[4]) >>> 0, 13); x[0] ^= rotl((x[12] + x[8]) >>> 0, 18)
    x[9] ^= rotl((x[5] + x[1]) >>> 0, 7); x[13] ^= rotl((x[9] + x[5]) >>> 0, 9)
    x[1] ^= rotl((x[13] + x[9]) >>> 0, 13); x[5] ^= rotl((x[1] + x[13]) >>> 0, 18)
    x[14] ^= rotl((x[10] + x[6]) >>> 0, 7); x[2] ^= rotl((x[14] + x[10]) >>> 0, 9)
    x[6] ^= rotl((x[2] + x[14]) >>> 0, 13); x[10] ^= rotl((x[6] + x[2]) >>> 0, 18)
    x[3] ^= rotl((x[15] + x[11]) >>> 0, 7); x[7] ^= rotl((x[3] + x[15]) >>> 0, 9)
    x[11] ^= rotl((x[7] + x[3]) >>> 0, 13); x[15] ^= rotl((x[11] + x[7]) >>> 0, 18)
    x[1] ^= rotl((x[0] + x[3]) >>> 0, 7); x[2] ^= rotl((x[1] + x[0]) >>> 0, 9)
    x[3] ^= rotl((x[2] + x[1]) >>> 0, 13); x[0] ^= rotl((x[3] + x[2]) >>> 0, 18)
    x[6] ^= rotl((x[5] + x[4]) >>> 0, 7); x[7] ^= rotl((x[6] + x[5]) >>> 0, 9)
    x[4] ^= rotl((x[7] + x[6]) >>> 0, 13); x[5] ^= rotl((x[4] + x[7]) >>> 0, 18)
    x[11] ^= rotl((x[10] + x[9]) >>> 0, 7); x[8] ^= rotl((x[11] + x[10]) >>> 0, 9)
    x[9] ^= rotl((x[8] + x[11]) >>> 0, 13); x[10] ^= rotl((x[9] + x[8]) >>> 0, 18)
    x[12] ^= rotl((x[15] + x[14]) >>> 0, 7); x[13] ^= rotl((x[12] + x[15]) >>> 0, 9)
    x[14] ^= rotl((x[13] + x[12]) >>> 0, 13); x[15] ^= rotl((x[14] + x[13]) >>> 0, 18)
  }
}

function putU32(out: Uint8Array, offset: number, v: number): void {
  out[offset] = v & 0xff; out[offset + 1] = (v >>> 8) & 0xff; out[offset + 2] = (v >>> 16) & 0xff; out[offset + 3] = (v >>> 24) & 0xff
}

export function hsalsa20(key: Uint8Array, input16: Uint8Array): Uint8Array {
  const x = salsaState(key, input16)
  salsaRounds(x)
  const out = new Uint8Array(32)
  const idx = [0, 5, 10, 15, 6, 7, 8, 9]
  idx.forEach((w, i) => putU32(out, i * 4, x[w]))
  return out
}

/** Salsa20 keystream XOR (8-byte nonce, counter from 0). */
function salsa20Xor(key: Uint8Array, nonce8: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length)
  const input = new Uint8Array(16)
  input.set(nonce8, 0)
  const block = new Uint8Array(64)
  for (let offset = 0, counter = 0; offset < data.length; offset += 64, counter++) {
    // 64-bit little-endian block counter (secrets never pass 2^32 blocks).
    putU32(input, 8, counter >>> 0)
    putU32(input, 12, Math.floor(counter / 0x100000000) >>> 0)
    const s = salsaState(key, input)
    const x = new Uint32Array(s)
    salsaRounds(x)
    for (let i = 0; i < 16; i++) putU32(block, i * 4, (x[i] + s[i]) >>> 0)
    const n = Math.min(64, data.length - offset)
    for (let i = 0; i < n; i++) out[offset + i] = data[offset + i] ^ block[i]
  }
  return out
}

/* ── Poly1305 ── */

const P1305 = (BigInt('1') << BigInt('130')) - BigInt('5')

function leBig(bytes: Uint8Array): bigint {
  let n = BigInt('0')
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << BigInt('8')) | BigInt(bytes[i])
  return n
}

export function poly1305(message: Uint8Array, key32: Uint8Array): Uint8Array {
  const r = leBig(key32.subarray(0, 16)) & BigInt('0x0ffffffc0ffffffc0ffffffc0fffffff')
  const s = leBig(key32.subarray(16, 32))
  let acc = BigInt('0')
  for (let i = 0; i < message.length; i += 16) {
    const chunk = message.subarray(i, Math.min(i + 16, message.length))
    const n = leBig(chunk) + (BigInt('1') << BigInt(8 * chunk.length))
    acc = ((acc + n) * r) % P1305
  }
  acc = (acc + s) & ((BigInt('1') << BigInt('128')) - BigInt('1'))
  const tag = new Uint8Array(16)
  for (let i = 0; i < 16; i++) { tag[i] = Number(acc & BigInt('0xff')); acc >>= BigInt('8') }
  return tag
}

/* ── BLAKE2b (variable digest length, unkeyed) ── */

const M64 = (BigInt('1') << BigInt('64')) - BigInt('1')
const B2B_IV = [
  BigInt('0x6a09e667f3bcc908'), BigInt('0xbb67ae8584caa73b'), BigInt('0x3c6ef372fe94f82b'), BigInt('0xa54ff53a5f1d36f1'),
  BigInt('0x510e527fade682d1'), BigInt('0x9b05688c2b3e6c1f'), BigInt('0x1f83d9abfb41bd6b'), BigInt('0x5be0cd19137e2179'),
]
const B2B_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4], [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13], [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11], [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5], [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
]

const rotr64 = (x: bigint, n: bigint) => ((x >> n) | (x << (BigInt('64') - n))) & M64

function b2bCompress(h: bigint[], block: Uint8Array, t: bigint, last: boolean): void {
  const m: bigint[] = []
  for (let i = 0; i < 16; i++) m.push(leBig(block.subarray(i * 8, i * 8 + 8)))
  const v = [...h, ...B2B_IV]
  v[12] ^= t & M64
  v[13] ^= (t >> BigInt('64')) & M64
  if (last) v[14] ^= M64
  const g = (a: number, b: number, c: number, d: number, x: bigint, y: bigint) => {
    v[a] = (v[a] + v[b] + x) & M64; v[d] = rotr64(v[d] ^ v[a], BigInt('32'))
    v[c] = (v[c] + v[d]) & M64; v[b] = rotr64(v[b] ^ v[c], BigInt('24'))
    v[a] = (v[a] + v[b] + y) & M64; v[d] = rotr64(v[d] ^ v[a], BigInt('16'))
    v[c] = (v[c] + v[d]) & M64; v[b] = rotr64(v[b] ^ v[c], BigInt('63'))
  }
  for (let r = 0; r < 12; r++) {
    const s = B2B_SIGMA[r % 10]
    g(0, 4, 8, 12, m[s[0]], m[s[1]]); g(1, 5, 9, 13, m[s[2]], m[s[3]])
    g(2, 6, 10, 14, m[s[4]], m[s[5]]); g(3, 7, 11, 15, m[s[6]], m[s[7]])
    g(0, 5, 10, 15, m[s[8]], m[s[9]]); g(1, 6, 11, 12, m[s[10]], m[s[11]])
    g(2, 7, 8, 13, m[s[12]], m[s[13]]); g(3, 4, 9, 14, m[s[14]], m[s[15]])
  }
  for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8]
}

export function blake2b(input: Uint8Array, outlen = 64): Uint8Array {
  if (outlen < 1 || outlen > 64) throw new Error('BLAKE2b digest length must be 1-64 bytes')
  const h = [...B2B_IV]
  h[0] ^= BigInt('0x01010000') ^ BigInt(outlen)
  const blocks = Math.max(1, Math.ceil(input.length / 128))
  for (let i = 0; i < blocks; i++) {
    const block = new Uint8Array(128)
    const chunk = input.subarray(i * 128, Math.min((i + 1) * 128, input.length))
    block.set(chunk)
    const last = i === blocks - 1
    b2bCompress(h, block, last ? BigInt(input.length) : BigInt((i + 1) * 128), last)
  }
  const out = new Uint8Array(64)
  h.forEach((word, i) => { for (let j = 0; j < 8; j++) out[i * 8 + j] = Number((word >> BigInt(8 * j)) & BigInt('0xff')) })
  return out.slice(0, outlen)
}

/* ── crypto_box_seal ── */

function x25519Public(raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new Error('The public key must be 32 bytes (base64 of a Curve25519 key)')
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: b64url(raw) }, format: 'jwk' })
}

function sharedKey(privateKey: KeyObject, publicRaw: Uint8Array): Uint8Array {
  const shared = new Uint8Array(diffieHellman({ privateKey, publicKey: x25519Public(publicRaw) }))
  // crypto_box_beforenm: HSalsa20(shared, 0^16).
  return hsalsa20(shared, new Uint8Array(16))
}

function secretboxSeal(message: Uint8Array, nonce24: Uint8Array, key: Uint8Array): Uint8Array {
  const subkey = hsalsa20(key, nonce24.subarray(0, 16))
  const padded = new Uint8Array(32 + message.length)
  padded.set(message, 32)
  const stream = salsa20Xor(subkey, nonce24.subarray(16, 24), padded)
  const ciphertext = stream.subarray(32)
  const tag = poly1305(ciphertext, stream.subarray(0, 32))
  const out = new Uint8Array(16 + ciphertext.length)
  out.set(tag, 0)
  out.set(ciphertext, 16)
  return out
}

function secretboxOpen(boxed: Uint8Array, nonce24: Uint8Array, key: Uint8Array): Uint8Array | null {
  if (boxed.length < 16) return null
  const subkey = hsalsa20(key, nonce24.subarray(0, 16))
  const ciphertext = boxed.subarray(16)
  const padded = new Uint8Array(32 + ciphertext.length)
  padded.set(ciphertext, 32)
  const stream = salsa20Xor(subkey, nonce24.subarray(16, 24), padded)
  const polyKey = salsa20Xor(subkey, nonce24.subarray(16, 24), new Uint8Array(32))
  const expected = poly1305(ciphertext, polyKey)
  let diff = 0
  for (let i = 0; i < 16; i++) diff |= expected[i] ^ boxed[i]
  if (diff !== 0) return null
  return stream.slice(32)
}

function sealNonce(epk: Uint8Array, pk: Uint8Array): Uint8Array {
  const input = new Uint8Array(64)
  input.set(epk, 0)
  input.set(pk, 32)
  return blake2b(input, 24)
}

/** crypto_box_seal(message, recipientPublicKey). Returns epk || tag || ciphertext. */
export function sealedBox(message: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const epk = new Uint8Array(Buffer.from(String(publicKey.export({ format: 'jwk' }).x), 'base64url'))
  const boxed = secretboxSeal(message, sealNonce(epk, recipientPublicKey), sharedKey(privateKey, recipientPublicKey))
  const out = new Uint8Array(32 + boxed.length)
  out.set(epk, 0)
  out.set(boxed, 32)
  return out
}

/** crypto_box_seal_open (tests and tooling): null when the box does not verify. */
export function openSealedBox(sealed: Uint8Array, recipientPublicKey: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array | null {
  if (sealed.length < 48) return null
  const epk = sealed.subarray(0, 32)
  const privateKey = createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', x: b64url(recipientPublicKey), d: b64url(recipientSecretKey) }, format: 'jwk' })
  return secretboxOpen(sealed.subarray(32), sealNonce(epk, recipientPublicKey), sharedKey(privateKey, epk))
}

/** The value GitHub's secrets endpoints take: base64(sealed box of the UTF-8 secret). */
export function encryptGitHubSecret(value: string, publicKeyBase64: string): string {
  const pk = new Uint8Array(Buffer.from(publicKeyBase64, 'base64'))
  return Buffer.from(sealedBox(new Uint8Array(Buffer.from(value, 'utf8')), pk)).toString('base64')
}

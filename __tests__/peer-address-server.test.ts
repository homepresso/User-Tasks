import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * The image's server.js (scripts/peer-address-server.cjs, pen test SURF-FM-2):
 * every request reaches Next with x-usertasks-peer = the TCP peer, whatever
 * the client sent, and the process is marked USERTASKS_PEER_HEADER=1.
 */
let child: ChildProcess | null = null
let dir = ''
afterEach(() => {
  child?.kill()
  child = null
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('peer-address server launcher', () => {
  it('overwrites a forged peer header with the socket address', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'ut-peer-'))
    copyFileSync(path.join(process.cwd(), 'scripts/peer-address-server.cjs'), path.join(dir, 'server.js'))
    // Stand-in for Next's standalone server: echoes what the app would see.
    writeFileSync(path.join(dir, 'next-server.js'), `
      const http = require('node:http')
      const server = http.createServer((req, res) => {
        res.end(JSON.stringify({ peer: req.headers['x-usertasks-peer'], marked: process.env.USERTASKS_PEER_HEADER }))
      })
      server.listen(0, '127.0.0.1', () => console.log('PORT ' + server.address().port))
    `)
    child = spawn(process.execPath, [path.join(dir, 'server.js')], { stdio: ['ignore', 'pipe', 'inherit'] })
    const port = await new Promise<number>((resolve, reject) => {
      child!.stdout!.on('data', (chunk: Buffer) => {
        const m = /PORT (\d+)/.exec(chunk.toString())
        if (m) resolve(Number(m[1]))
      })
      child!.on('exit', (code) => reject(new Error(`exited ${code}`)))
    })
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers: { 'x-usertasks-peer': '6.6.6.6', 'x-forwarded-for': '6.6.6.6' } })
    expect(await res.json()).toEqual({ peer: '127.0.0.1', marked: '1' })
  })
})

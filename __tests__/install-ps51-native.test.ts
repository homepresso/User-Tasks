/**
 * Windows PowerShell 5.1: with $ErrorActionPreference = 'Stop', anything a
 * native program writes to stderr becomes a TERMINATING error when the call
 * redirects its output (*> $null, 2>&1, 2>$null). A fresh Windows install died
 * on `docker image inspect … *> $null` ("No such image", the normal probe
 * answer) and on `docker … 2>&1` ("Wrote /work/.env.profile"). Both scripts
 * route every `& docker …` through a `docker` function that runs the real
 * program with 'Continue' (a function wins over the program of the same name).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (name: string) => readFileSync(path.join(__dirname, '..', 'deploy/install', name), 'utf8')

describe.each(['usertasks.ps1', 'install.ps1'])('%s survives Windows PowerShell 5.1 native stderr', (name) => {
  const src = read(name)
  const wrapperAt = src.search(/^\s*function docker \{/m)

  it('defines a docker function that runs the real program with Continue and restores the preference', () => {
    expect(wrapperAt).toBeGreaterThan(-1)
    const body = src.slice(wrapperAt, src.indexOf('\n}', wrapperAt) + 2)
    expect(body).toMatch(/\$ErrorActionPreference = 'Continue'/)
    expect(body).toMatch(/finally \{ \$ErrorActionPreference = \$eap \}/)
    expect(body).toMatch(/Get-Command docker -CommandType Application/)
    expect(body).toMatch(/ExpectingInput\) \{ \$input \| & \$script:DockerExe @args \}/)
  })

  it('every docker call comes after the wrapper (so none reaches docker.exe directly under Stop)', () => {
    // Code only: skip comment lines (the wrapper's own explanation mentions `& docker`).
    const isComment = (at: number) => /^\s*#/.test(src.slice(src.lastIndexOf('\n', at) + 1, at))
    const calls = [...src.matchAll(/&\s+docker\b/g)].map((m) => m.index ?? 0).filter((at) => !isComment(at))
    expect(calls.length).toBeGreaterThan(0)
    for (const at of calls) expect(at, src.slice(at, at + 80)).toBeGreaterThan(wrapperAt)
  })

  it('no call uses docker.exe by name, which would bypass the wrapper', () => {
    expect(src).not.toMatch(/&\s+docker\.exe\b/i)
  })
})

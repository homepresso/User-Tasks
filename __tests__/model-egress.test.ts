/**
 * AI model calls (agents, agent eval judges, the assistant, the assistant's
 * connection test, the PDF importer) go to a base URL a workspace admin
 * configured. They used plain fetch(): no egress check at request time, so an
 * agent connector with base_url http://127.0.0.1:<port> or a name resolving
 * to a private / metadata address had the server POST to it (and the error
 * body came back in the run's error). Integration traffic has always been
 * guarded (connectorFetch); model calls now use the same policy through
 * modelFetch (egress check + connection-pinned transport). 2026-11-28 pass.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { executeAgent, type AgentConfig } from '@/lib/agent-executor'
import { testConnection } from '@/lib/assistants/settings'
import { EgressBlockedError, modelFetch } from '@/lib/egress-guard'
import { setEgressResolver } from '@/lib/egress-transport'

let server: http.Server
let port = 0
let hits = 0
beforeAll(async () => {
  server = http.createServer((_req, res) => {
    hits++
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'internal secret' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  port = (server.address() as AddressInfo).port
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))
afterEach(() => {
  hits = 0
  setEgressResolver(null)
  delete process.env.ALLOW_PRIVATE_EGRESS
})

// The real pinned transport (a resolver installed opts out of the Vitest global-fetch shortcut).
const realTransport = () => setEgressResolver(async () => [{ address: '127.0.0.1', family: 4 }])

const config = (baseUrl: string): AgentConfig => ({
  baseUrl, apiKey: 'k', model: 'm', systemPrompt: 's', temperature: 0, maxTokens: 16, maxIterations: 1, tools: [],
})

describe('AI model calls obey the egress policy', () => {
  it('an agent whose base URL is a loopback address does not reach it', async () => {
    realTransport()
    const result = await executeAgent(config(`http://127.0.0.1:${port}/v1`), 'hi', { sleep: async () => {}, maxRetries: 0 })
    expect(hits).toBe(0)
    expect(result.status).toBe('failed')
    expect(result.response).not.toContain('internal secret')
  })

  it('an agent whose base URL name resolves to a loopback address does not reach it', async () => {
    realTransport()
    const result = await executeAgent(config(`http://model.example.test:${port}/v1`), 'hi', { sleep: async () => {}, maxRetries: 0 })
    expect(hits).toBe(0)
    expect(result.status).toBe('failed')
  })

  it("the assistant's connection test does not reach a loopback address", async () => {
    realTransport()
    const out = await testConnection({ provider: 'openai', model: 'm', url: `http://127.0.0.1:${port}/v1/chat/completions`, headers: {} } as never)
    expect(hits).toBe(0)
    expect(out.ok).toBe(false)
  })

  it('modelFetch refuses metadata and private targets before connecting', async () => {
    realTransport()
    await expect(modelFetch('http://169.254.169.254/latest/meta-data/')).rejects.toBeInstanceOf(EgressBlockedError)
    await expect(modelFetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST' })).rejects.toBeInstanceOf(EgressBlockedError)
    expect(hits).toBe(0)
  })

  it('a self-hosted instance that allows private egress still reaches its local model server', async () => {
    realTransport()
    process.env.ALLOW_PRIVATE_EGRESS = 'true'
    const result = await executeAgent(config(`http://127.0.0.1:${port}/v1`), 'hi', { sleep: async () => {}, maxRetries: 0 })
    expect(hits).toBe(1)
    expect(result.status).toBe('completed')
  })
})

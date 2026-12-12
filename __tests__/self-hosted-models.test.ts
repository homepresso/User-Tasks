/**
 * Self-hosted / on-prem model servers: the "Self-hosted model
 * (OpenAI-compatible)" connector, model discovery (connection test and the
 * agent / Agent model suggestions), plain egress refusal messages on both
 * editions, and agent runs against a fake OpenAI-compatible server with and
 * without tool calling (ALLOW_PRIVATE_EGRESS set, real pinned transport).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { executeAgent, type AgentConfig } from '@/lib/agent-executor'
import { BUILTIN_TOOL_DEFS } from '@/lib/agent-tool-defs'
import { discoverModels, modelsUrlFor, ollamaTagsUrl, parseModelList } from '@/lib/agents/model-discovery'
import { modelEgressMessage, suggestedAllowEntry } from '@/lib/agents/model-egress'
import { AI_PROVIDER_TYPES, agentProviderKind, isAiProviderIntegration, providerAllowsNoKey, resolveAgentEndpoint } from '@/lib/agents/provider'
import { classifyFailure, describeFailure } from '@/lib/agents/errors'
import { capToConnection } from '@/lib/agents/prepare'
import { testConnection } from '@/lib/assistants/settings'
import { PROVIDER_PRESETS } from '@/lib/assistants/types'
import { CONNECTOR_CATALOG, getConnectorDefinition } from '@/lib/connectors/registry'
import { normalizeModelServerBaseUrl } from '@/lib/connectors/definitions/openai-compatible'
import { runConnectorProbe } from '@/lib/connectors/test-probes'
import { buildConnectorTestResult } from '@/lib/connectors/test-diagnostics'
import { EgressBlockedError } from '@/lib/egress-guard'
import { setEgressResolver } from '@/lib/egress-transport'

/* ── A fake OpenAI-compatible server ── */

type Mode = 'tools' | 'vllm_no_tools' | 'llamacpp_no_tools' | 'no_stream' | 'unauthorized' | 'no_models' | 'ollama_old'
let mode: Mode = 'tools'
let server: http.Server
let port = 0
let requests: Array<{ method: string; url: string; body: any; auth: string | undefined }> = []

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(body))
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null
      requests.push({ method: String(req.method), url: String(req.url), body, auth: req.headers.authorization })
      if (mode === 'unauthorized') return json(res, 401, { error: { message: 'Invalid API key' } })
      if (req.method === 'GET' && req.url === '/v1/models') {
        if (mode === 'no_models' || mode === 'ollama_old') return json(res, 404, { error: 'not found' })
        return json(res, 200, { object: 'list', data: [{ id: 'qwen2.5-7b-instruct', object: 'model' }, { id: 'llama-3.1-8b', object: 'model' }] })
      }
      if (req.method === 'GET' && req.url === '/api/tags') {
        return json(res, 200, { models: [{ name: 'llama3.1:latest' }, { name: 'mistral:7b' }] })
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        if (body?.stream && mode === 'no_stream') return json(res, 400, { error: { message: 'streaming is not available on this server' } })
        if (body?.tools && mode === 'vllm_no_tools') return json(res, 400, { object: 'error', message: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set', type: 'BadRequestError', code: 400 })
        if (body?.tools && mode === 'llamacpp_no_tools') return json(res, 500, { error: { code: 500, message: 'tools param requires --jinja flag', type: 'server_error' } })
        const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        const toolResult = (body?.messages ?? []).find((m: any) => m.role === 'tool')
        if (body?.tools && !toolResult) {
          return json(res, 200, { choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'calculate', arguments: '{"expression":"6*7"}' } }] } }], usage })
        }
        const content = toolResult ? `The answer is ${String(toolResult.content).match(/result\\*"?:\s*(\d+)/)?.[1] ?? '?'}` : 'Hello from the local model'
        return json(res, 200, { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }], usage })
      }
      json(res, 404, { error: 'no route' })
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  port = (server.address() as AddressInfo).port
})
afterAll(() => new Promise<void>((r) => server.close(() => r())))

const savedEnv = { ...process.env }
beforeEach(() => {
  mode = 'tools'
  requests = []
  // The real pinned transport (a resolver installed opts out of the Vitest global-fetch shortcut).
  setEgressResolver(async (host) => (host === 'models.corp.example' ? [{ address: '10.0.0.5', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]))
})
afterEach(() => {
  setEgressResolver(null)
  for (const k of ['ALLOW_PRIVATE_EGRESS', 'EGRESS_PRIVATE_ALLOW', 'DEPLOYMENT_MODE']) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

const base = () => `http://127.0.0.1:${port}/v1`
const calculate = BUILTIN_TOOL_DEFS.find((t) => t.name === 'calculate')!

function agentConfig(tools = [calculate]): AgentConfig {
  const endpoint = resolveAgentEndpoint({ type: 'openai_compatible', config: { base_url: base(), auth_type: 'none', auth_config: {} } })
  return {
    baseUrl: base(), apiKey: '', model: 'qwen2.5-7b-instruct', systemPrompt: 'You help.', temperature: null, maxTokens: 256, maxIterations: 4,
    tools, provider: endpoint.kind, endpoint: { url: endpoint.url, headers: endpoint.headers },
  }
}

/* ── Connector ── */

describe('Self-hosted model (OpenAI-compatible) connector', () => {
  it('is registered under AI, separate from Ollama, with a generic icon', () => {
    const def = getConnectorDefinition('openai_compatible')!
    expect(def).toBeTruthy()
    expect(def.name).toBe('Self-hosted model (OpenAI-compatible)')
    expect(def.category).toBe('ai')
    expect(def.icon).toBe('ServerCog')
    expect(CONNECTOR_CATALOG.filter((c) => c.category === 'ai').map((c) => c.key)).toEqual(expect.arrayContaining(['openai_compatible', 'ollama']))
    for (const name of ['vLLM', 'LM Studio', 'LocalAI', 'llama.cpp', 'TGI', 'LiteLLM']) expect(def.description).toContain(name)
    expect(def.fields.map((f) => f.key)).toEqual(['base_url', 'default_model', 'max_output_tokens'])
    expect(def.credentialFields.map((f) => [f.key, Boolean(f.required)])).toEqual([['api_key', false]])
    expect(def.fields[0].placeholder).toBe('http://10.0.0.5:8000/v1')
  })

  it('builds an integration agents and the Agent can use: kind other, keyless allowed, model and output limit kept', () => {
    const def = getConnectorDefinition('openai_compatible')!
    const keyless = def.buildIntegrationConfig({ base_url: 'http://10.0.0.5:8000', default_model: 'llama-3.1-8b', max_output_tokens: '2048' }, {})
    expect(keyless).toMatchObject({ base_url: 'http://10.0.0.5:8000/v1', auth_type: 'none', default_model: 'llama-3.1-8b', max_output_tokens: 2048 })
    const integration = { type: 'openai_compatible', config: keyless }
    expect(AI_PROVIDER_TYPES.openai_compatible).toBe('other')
    expect(isAiProviderIntegration(integration)).toBe(true)
    expect(providerAllowsNoKey(integration)).toBe(true)
    expect(resolveAgentEndpoint(integration)).toMatchObject({ kind: 'other', url: 'http://10.0.0.5:8000/v1/chat/completions', apiKey: '' })
    const keyed = def.buildIntegrationConfig({ base_url: 'https://llm.example.com/v1/', default_model: 'm' }, { api_key: 'sk-local' })
    expect(resolveAgentEndpoint({ type: 'openai_compatible', config: keyed }).headers.Authorization).toBe('Bearer sk-local')
    // A pasted full endpoint is trimmed back to the API root.
    expect(normalizeModelServerBaseUrl('http://h:1234/v1/chat/completions')).toBe('http://h:1234/v1')
  })

  it('appears in the pickers: an AI provider for agents and an Integrations connection for the Agent', () => {
    // The agent designer and Settings → Agent list integrations with isAiProviderIntegration (lib/services/ui-reads/agents.ts, lib/services/assistants.ts).
    expect(isAiProviderIntegration({ type: 'openai_compatible', config: { base_url: 'http://10.0.0.5:8000/v1' } })).toBe(true)
    expect(agentProviderKind('openai_compatible', 'http://10.0.0.5:8000/v1')).toBe('other')
    expect(PROVIDER_PRESETS.other.help).toMatch(/vLLM.*LM Studio.*LocalAI.*llama\.cpp.*TGI.*LiteLLM/)
  })

  it("caps the agent's max tokens at the connection's output limit", () => {
    expect(capToConnection(4096, 2048)).toBe(2048)
    expect(capToConnection(1024, 2048)).toBe(1024)
    expect(capToConnection(4096, undefined)).toBe(4096)
    expect(capToConnection(4096, '')).toBe(4096)
  })
})

/* ── Discovery ── */

describe('model discovery', () => {
  it('derives the models URL from the chat URL agents call', () => {
    expect(modelsUrlFor('http://h:8000/v1/chat/completions')).toBe('http://h:8000/v1/models')
    expect(ollamaTagsUrl('http://h:11434/v1/chat/completions')).toBe('http://h:11434/api/tags')
    expect(parseModelList({ data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }] })).toEqual(['a', 'b'])
    expect(parseModelList({ models: [{ name: 'llama3.1:latest' }] })).toEqual(['llama3.1:latest'])
    expect(parseModelList(['x'])).toEqual(['x'])
  })

  it('lists the models of an allowed private server (connection test of the new connector)', async () => {
    process.env.ALLOW_PRIVATE_EGRESS = 'true'
    const def = getConnectorDefinition('openai_compatible')!
    const config = { base_url: base(), default_model: 'llama-3.1-8b' }
    const credentials = { api_key: 'sk-local' }
    const probe = await runConnectorProbe('openai_compatible', config, credentials, def.buildIntegrationConfig(config, credentials) as never)
    expect(probe.ok).toBe(true)
    expect(probe.models).toEqual(['llama-3.1-8b', 'qwen2.5-7b-instruct'])
    expect(probe.message).toMatch(/found 2 models: llama-3\.1-8b, qwen2\.5-7b-instruct/)
    expect(requests).toEqual([expect.objectContaining({ method: 'GET', url: '/v1/models', auth: 'Bearer sk-local' })])
  })

  it('Ollama: /v1/models, falling back to /api/tags on older servers', async () => {
    process.env.ALLOW_PRIVATE_EGRESS = 'true'
    const def = getConnectorDefinition('ollama')!
    const config = { base_url: `http://127.0.0.1:${port}`, default_model: 'llama3.1' }
    let probe = await runConnectorProbe('ollama', config, {}, def.buildIntegrationConfig(config, {}) as never)
    expect(probe).toMatchObject({ ok: true, models: ['llama-3.1-8b', 'qwen2.5-7b-instruct'] })
    mode = 'ollama_old'
    requests = []
    probe = await runConnectorProbe('ollama', config, {}, def.buildIntegrationConfig(config, {}) as never)
    expect(probe).toMatchObject({ ok: true, models: ['llama3.1:latest', 'mistral:7b'] })
    expect(requests.map((r) => r.url)).toEqual(['/v1/models', '/api/tags'])
    expect(probe.message).toMatch(/^Connected to Ollama — found 2 models/)
  })

  it('a rejected key, a missing models list and a stopped server say what to fix', async () => {
    process.env.ALLOW_PRIVATE_EGRESS = 'true'
    const integration = { type: 'openai_compatible', config: { base_url: base(), auth_type: 'none', auth_config: {} } }
    mode = 'unauthorized'
    let found = await discoverModels(integration)
    expect(found).toMatchObject({ ok: false, status: 401 })
    expect(found.message).toMatch(/rejected the API key/)
    mode = 'no_models'
    found = await discoverModels(integration)
    expect(found.message).toMatch(/no models list at \/v1\/models.*\/v1 at the end/)
    // A port nobody listens on.
    const closed = http.createServer()
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', () => r()))
    const closedPort = (closed.address() as AddressInfo).port
    await new Promise<void>((r) => closed.close(() => r()))
    found = await discoverModels({ type: 'openai_compatible', config: { base_url: `http://127.0.0.1:${closedPort}/v1`, auth_type: 'none', auth_config: {} } })
    expect(found.ok).toBe(false)
    expect(found.message).toMatch(/connection refused by 127\.0\.0\.1:\d+ — check the server is running/)
    expect(found.message).not.toMatch(/fetch failed/)
  })
})

/* ── Egress refusals ── */

describe('egress refusal messages', () => {
  it('self-hosted: names the private server and the setting to allow it, never a generic fetch error', async () => {
    const found = await discoverModels({ type: 'openai_compatible', config: { base_url: 'http://models.corp.example:8000/v1', auth_type: 'none', auth_config: {} } })
    expect(found.ok).toBe(false)
    expect(found.message).toBe('This server is on a private network (models.corp.example:8000). Allow it with EGRESS_PRIVATE_ALLOW=models.corp.example (or ALLOW_PRIVATE_EGRESS=true) and restart. Entries are hosts, addresses or CIDRs, without the port.')
    expect(requests).toHaveLength(0)
    // Loopback needs an address entry (a hostname does not cover loopback).
    const loop = await discoverModels({ type: 'openai_compatible', config: { base_url: base(), auth_type: 'none', auth_config: {} } })
    expect(loop.message).toContain(`private network (127.0.0.1:${port}). Allow it with EGRESS_PRIVATE_ALLOW=127.0.0.1 (or ALLOW_PRIVATE_EGRESS=true) and restart`)
    expect(suggestedAllowEntry('localhost', { category: 'internal_name' })).toBe('127.0.0.1')
    expect(suggestedAllowEntry('localhost', { category: 'loopback', address: '::1' })).toBe('::1')
    // The connector test shows no misleading "publicly accessible" hint under it.
    expect(buildConnectorTestResult('openai_compatible', found.message).hint).toBeUndefined()
  })

  it('cloud: private addresses are not reachable; expose the server over HTTPS', async () => {
    process.env.DEPLOYMENT_MODE = 'cloud'
    process.env.EGRESS_PRIVATE_ALLOW = 'models.corp.example' // ignored by the cloud edition
    const found = await discoverModels({ type: 'openai_compatible', config: { base_url: 'http://models.corp.example:8000/v1', auth_type: 'none', auth_config: {} } })
    expect(found.message).toMatch(/^This server is on a private network \(models\.corp\.example:8000\)\. Private, loopback and internal addresses aren't reachable from the hosted sandbox: expose the model server over HTTPS/)
    expect(found.message).not.toMatch(/EGRESS_PRIVATE_ALLOW/)
  })

  it('metadata addresses stay blocked even with ALLOW_PRIVATE_EGRESS', async () => {
    process.env.ALLOW_PRIVATE_EGRESS = 'true'
    const found = await discoverModels({ type: 'openai_compatible', config: { base_url: 'http://169.254.169.254/v1', auth_type: 'none', auth_config: {} } })
    expect(found.ok).toBe(false)
    expect(found.message).toMatch(/cloud metadata address, which is always blocked/)
    expect(modelEgressMessage('http://h/v1', { category: 'other' }, 'fallback')).toBe('fallback')
  })

  it("an agent run against a refused server fails at once with the plain message (no retries)", async () => {
    const result = await executeAgent(agentConfig([]), 'hi', { sleep: async () => {} })
    expect(requests).toHaveLength(0)
    expect(result.status).toBe('failed')
    expect(result.error_kind).toBe('egress_blocked')
    expect(result.error).toContain('EGRESS_PRIVATE_ALLOW=127.0.0.1 (or ALLOW_PRIVATE_EGRESS=true) and restart')
    expect(result.failure).toMatchObject({ code: 'egress_blocked', retryable: false, admin_fix: true })
    expect(result.steps.find((s) => s.type === 'llm')).toMatchObject({ attempts: 1 })
  })

  it("the Agent's (assistant's) connection test says the same", async () => {
    const out = await testConnection({ provider: 'other', model: 'm', url: `${base()}/chat/completions`, headers: {}, baseUrl: base() })
    expect(out.ok).toBe(false)
    expect(out.message).toContain('This server is on a private network')
    process.env.DEPLOYMENT_MODE = 'cloud'
    const cloud = await testConnection({ provider: 'other', model: 'm', url: `${base()}/chat/completions`, headers: {}, baseUrl: base() })
    expect(cloud.message).toContain("aren't reachable from the hosted sandbox")
  })

  it('the person-facing view hides the internal address from people who cannot change the settings', () => {
    const view = describeFailure({ kind: 'egress_blocked', status: null, message: 'This server is on a private network (10.0.0.5:8000). Allow it with EGRESS_PRIVATE_ALLOW=10.0.0.5', attempts: 1, provider: 'other' })
    expect(view.code).toBe('egress_blocked')
    expect(view.message).not.toContain('10.0.0.5')
    expect(view.admin_message).toContain('EGRESS_PRIVATE_ALLOW=10.0.0.5')
  })

  it('EgressBlockedError carries why it refused', async () => {
    const { assertSafeEgressUrl } = await import('@/lib/egress-guard')
    const error = await assertSafeEgressUrl('http://10.1.2.3:8000/v1').catch((e) => e)
    expect(error).toBeInstanceOf(EgressBlockedError)
    expect(error.refusal).toMatchObject({ category: 'private', address: '10.1.2.3', mode: 'self_hosted' })
  })
})

/* ── Agent runs against a local fake server ── */

describe('agents on a self-hosted server (ALLOW_PRIVATE_EGRESS=true)', () => {
  beforeEach(() => { process.env.ALLOW_PRIVATE_EGRESS = 'true' })

  it('with tool calling: the agent calls a tool and answers', async () => {
    const result = await executeAgent(agentConfig(), 'What is 6 times 7?', { sleep: async () => {}, maxRetries: 0 })
    expect(result.status).toBe('completed')
    expect(result.toolCalls.map((t) => [t.toolName, t.result])).toEqual([['calculate', { result: 42 }]])
    expect(result.response).toBe('The answer is 42')
    const posts = requests.filter((r) => r.method === 'POST')
    expect(posts).toHaveLength(2)
    expect(posts[0].body.tools[0].function.name).toBe('calculate')
    expect(posts[0].body.max_tokens).toBe(256)
    expect(posts[0].auth).toBeUndefined()
  })

  it('without tool calling (vLLM without --enable-auto-tool-choice): a clear error naming the missing capability', async () => {
    mode = 'vllm_no_tools'
    const result = await executeAgent(agentConfig(), 'What is 6 times 7?', { sleep: async () => {} })
    expect(result.status).toBe('failed')
    expect(result.failure?.code).toBe('tools_unsupported')
    expect(result.error).toMatch(/tool calling is not supported/)
    expect(result.error).toMatch(/--enable-auto-tool-choice/)
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1)
  })

  it('without tool calling (llama.cpp server without --jinja answers 500): not retried, same clear error', async () => {
    mode = 'llamacpp_no_tools'
    const result = await executeAgent(agentConfig(), 'What is 6 times 7?', { sleep: async () => {} })
    expect(result.status).toBe('failed')
    expect(result.failure?.code).toBe('tools_unsupported')
    expect(result.error).toMatch(/--jinja/)
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1)
    expect(classifyFailure({ kind: 'bad_request', status: 500, body: '{"error":{"message":"tools param requires --jinja flag"}}', message: '' })).toBe('tools_unsupported')
  })

  it('an agent without tools works on a server without tool calling', async () => {
    mode = 'vllm_no_tools'
    const result = await executeAgent(agentConfig([]), 'Say hello', { sleep: async () => {}, maxRetries: 0 })
    expect(result.status).toBe('completed')
    expect(result.response).toBe('Hello from the local model')
  })

  it('a server that rejects streaming: the run falls back to a normal request', async () => {
    mode = 'no_stream'
    const events: string[] = []
    const result = await executeAgent(agentConfig([]), 'Say hello', { sleep: async () => {}, maxRetries: 0, stream: true, onEvent: (e) => { events.push(e.type) } })
    expect(result.status).toBe('completed')
    expect(result.response).toBe('Hello from the local model')
    const posts = requests.filter((r) => r.method === 'POST')
    expect(posts.map((p) => Boolean(p.body.stream))).toEqual([true, false])
  })
})

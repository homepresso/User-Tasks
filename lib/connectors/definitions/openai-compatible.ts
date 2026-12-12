import type { ConnectorDefinition } from '../registry'

/**
 * A model server of your own that speaks the OpenAI Chat Completions API:
 * vLLM, LM Studio, LocalAI, llama.cpp server, Hugging Face TGI, LiteLLM and
 * other gateways. Agents and the Agent (assistant) use it as provider kind
 * `other` (lib/agents/provider.ts): {base_url}/chat/completions, Bearer auth
 * when a key is set. The connection test lists the server's models
 * (GET {base_url}/models, lib/agents/model-discovery.ts).
 *
 * Private / loopback base URLs are reached only when the instance allows
 * them (EGRESS_PRIVATE_ALLOW or ALLOW_PRIVATE_EGRESS, self-hosted only).
 */

/** Base URL as stored: no trailing slash, `/v1` added to a bare host (every listed server serves the API there). */
export function normalizeModelServerBaseUrl(raw: unknown): string {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '')
  if (!trimmed) return ''
  try {
    const url = new URL(trimmed)
    if (url.pathname === '' || url.pathname === '/') return `${trimmed}/v1`
  } catch { /* the field validation reports a malformed URL */ }
  return trimmed
}

/** A positive whole number from a form value, else undefined. */
function positiveInt(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n > 0 ? n : undefined
}

export const openaiCompatibleConnector: ConnectorDefinition = {
  key: 'openai_compatible',
  name: 'Self-hosted model (OpenAI-compatible)',
  description: 'Your own model server with an OpenAI-compatible API — vLLM, LM Studio, LocalAI, llama.cpp server, Hugging Face TGI, LiteLLM and similar gateways',
  category: 'ai',
  icon: 'ServerCog',
  color: '#475569',
  docsUrl: '/docs/integrations/connectors#use-your-own-model-server',
  fields: [
    {
      key: 'base_url',
      label: 'Base URL',
      type: 'text',
      required: true,
      placeholder: 'http://10.0.0.5:8000/v1',
      validation: { type: 'url', message: 'Enter the server\'s address, e.g. http://10.0.0.5:8000/v1' },
      helpText: 'The server\'s OpenAI-compatible API root, usually ending in /v1 (added when you give only the host). vLLM / TGI: http://<host>:8000/v1 · LM Studio: http://<host>:1234/v1 · LocalAI: http://<host>:8080/v1 · llama.cpp server: http://<host>:8080/v1 · LiteLLM: http://<host>:4000/v1.',
      setupHint: 'A server on a private or loopback address is reachable only on a self-hosted install that allows it: EGRESS_PRIVATE_ALLOW=<host or address> (or ALLOW_PRIVATE_EGRESS=true), then restart. The hosted sandbox reaches only public HTTPS addresses.',
    },
    {
      key: 'default_model',
      label: 'Default model',
      type: 'text',
      required: true,
      placeholder: 'meta-llama/Llama-3.1-8B-Instruct',
      helpText: 'The model name the server serves (vLLM: the --served-model-name or model path; LM Studio / LocalAI / LiteLLM: the model id). Test the connection to list them. Agents use it when they name no model.',
    },
    {
      key: 'max_output_tokens',
      label: 'Max output tokens (optional)',
      type: 'number',
      placeholder: '4096',
      helpText: 'Upper limit for each answer. Set it when the server has a small context window (llama.cpp, a small vLLM --max-model-len): agents and the Agent never ask for more than this.',
    },
  ],
  credentialFields: [
    { key: 'api_key', label: 'API key (optional)', type: 'password', required: false, helpText: 'Bearer token, when the server or gateway requires one (vLLM --api-key, LiteLLM master or virtual key). Leave empty for a server without auth.' },
  ],
  referenceTemplates: [
    {
      key: 'chat_completion', risk: 'read', name: 'Chat Completion', description: 'Generate a chat completion', method: 'POST', pathTemplate: '/chat/completions',
      headers: { 'Content-Type': 'application/json' },
      bodyTemplate: '{"model":"{{model}}","messages":[{"role":"system","content":"{{system_prompt}}"},{"role":"user","content":"{{user_message}}"}],"max_tokens":{{max_tokens}},"temperature":{{temperature}},"stream":false}',
      inputs: [
        { name: 'model', type: 'string', required: true, description: 'Model name the server serves' },
        { name: 'system_prompt', type: 'string', required: false, description: 'System prompt', defaultValue: 'You are a helpful assistant.' },
        { name: 'user_message', type: 'string', required: true, description: 'User message' },
        { name: 'max_tokens', type: 'number', required: false, description: 'Max tokens (empty = server default)' },
        { name: 'temperature', type: 'number', required: false, description: 'Temperature (empty = server default)' },
      ],
      outputs: [{ name: 'choices.0.message.content', type: 'string' }, { name: 'usage', type: 'object' }],
    },
    {
      key: 'list_models', risk: 'read', name: 'List Models', description: 'The models the server serves', method: 'GET', pathTemplate: '/models',
      inputs: [],
      outputs: [{ name: 'data', type: 'array' }],
    },
  ],
  buildIntegrationConfig: (config, credentials) => {
    const baseUrl = normalizeModelServerBaseUrl(config.base_url)
    const maxOutput = positiveInt(config.max_output_tokens)
    const extra = {
      // Read by agents (lib/agents/prepare.ts) and the Agent (lib/assistants/settings.ts).
      ...(String(config.default_model ?? '').trim() ? { default_model: String(config.default_model).trim() } : {}),
      ...(maxOutput ? { max_output_tokens: maxOutput } : {}),
    }
    return credentials?.api_key
      ? { base_url: baseUrl, auth_type: 'bearer', auth_config: { token: credentials.api_key }, ...extra }
      : { base_url: baseUrl, auth_type: 'none', auth_config: {}, ...extra }
  },
}

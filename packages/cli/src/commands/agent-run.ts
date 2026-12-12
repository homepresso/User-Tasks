/**
 * Hand-written `agents start`: run an agent with its typed parameters
 * (`agents run` is the generated GET of a run's trace).
 *
 *   usertasks agents start <id> [--message <text>] [--param key=value …] [--param-file key=@path …] [-f params.json] [--async]
 *
 * Reads the agent's declared parameters (GET /agents/{id} →
 * output_config.parameters), merges -f (a JSON/YAML object of parameters, or
 * an execute body with `parameters`), then --param (wins), then
 * --param-file. Values are converted by the declared type: numbers,
 * booleans, JSON for objects and collections. --param-file sends a file
 * parameter's bytes inline (name, MIME type, base64) and any other
 * parameter's file text (parsed as JSON for objects / collections). Unknown
 * names are refused here, before anything runs; the server validates again.
 * Then POST /agents/{id}/execute (sync, or queued with --async). The
 * generated `agents execute` (the raw endpoint) is unchanged.
 */

import { readFileSync } from 'node:fs'
import { basename, extname } from 'node:path'
import type { Command } from 'commander'
import { CliExit, CliUsageError, EXIT } from '../exit-codes'
import { collect, readBodyFile } from '../input'
import type { Runtime } from '../runtime'

export interface CliAgentParameter {
  name: string
  label?: string
  description?: string
  type: string
  required?: boolean
  default?: unknown
  options?: string[]
}

const FILE_TYPES = new Set(['file', 'files'])
const JSON_TYPES = new Set(['object', 'collection'])
/** The server's inline limit (lib/agents/parameters.ts AGENT_PARAMETER_LIMITS.inlineFileBytes). */
export const INLINE_FILE_BYTES = 10 * 1024 * 1024

export const DEFAULT_MESSAGE = 'Run with these parameters.'

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json', '.html': 'text/html', '.xml': 'application/xml',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}
export const mimeOf = (path: string) => MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'

/** `key=value` → [key, value]. */
function splitPair(flag: string, pair: string): [string, string] {
  const eq = pair.indexOf('=')
  if (eq <= 0) throw new CliUsageError(`${flag} expects key=value, got "${pair}"`)
  return [pair.slice(0, eq).trim(), pair.slice(eq + 1)]
}

function declared(specs: readonly CliAgentParameter[], name: string, flag: string): CliAgentParameter {
  const spec = specs.find((s) => s.name === name)
  if (!spec) throw new CliUsageError(specs.length
    ? `${flag} ${name}: this agent has no parameter "${name}" (it takes ${specs.map((s) => s.name).join(', ')})`
    : `${flag} ${name}: this agent takes no parameters`)
  return spec
}

/** A command-line string → the parameter's type (the server validates again). */
export function coerceParam(spec: CliAgentParameter, raw: string): unknown {
  const text = raw.trim()
  switch (spec.type) {
    case 'number':
      if (text === '' || !Number.isFinite(Number(text))) throw new CliUsageError(`${spec.name}: "${raw}" is not a number`)
      return Number(text)
    case 'boolean': {
      const lower = text.toLowerCase()
      if (['true', '1', 'yes', 'y', 'on'].includes(lower)) return true
      if (['false', '0', 'no', 'n', 'off'].includes(lower)) return false
      throw new CliUsageError(`${spec.name}: "${raw}" is not true or false`)
    }
    case 'choice':
      if (spec.options?.length && !spec.options.includes(raw)) throw new CliUsageError(`${spec.name}: "${raw}" is not one of ${spec.options.join(', ')}`)
      return raw
    case 'object':
    case 'collection':
      try { return JSON.parse(raw) } catch { throw new CliUsageError(`${spec.name}: not valid JSON (use --param-file ${spec.name}=@file.json for a file)`) }
    case 'files':
      // A comma-separated list of uploaded file ids / URLs.
      return text.split(',').map((s) => s.trim()).filter(Boolean)
    default:
      return raw
  }
}

/** Repeated --param key=value → values. */
export function parseParamPairs(pairs: readonly string[], specs: readonly CliAgentParameter[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const pair of pairs) {
    const [key, value] = splitPair('--param', pair)
    out[key] = coerceParam(declared(specs, key, '--param'), value)
  }
  return out
}

/**
 * Repeated --param-file key=@path (the @ is optional) → values: a file
 * parameter's bytes inline (several for `files`, repeat the flag), any
 * other parameter's file text (JSON for objects / collections).
 */
export function parseParamFiles(pairs: readonly string[], specs: readonly CliAgentParameter[], read: (path: string) => Uint8Array = (p) => new Uint8Array(readFileSync(p))): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const pair of pairs) {
    const [key, rawPath] = splitPair('--param-file', pair)
    const path = rawPath.startsWith('@') ? rawPath.slice(1) : rawPath
    if (!path) throw new CliUsageError(`--param-file ${key}: no file path`)
    const spec = declared(specs, key, '--param-file')
    let bytes: Uint8Array
    try { bytes = read(path) } catch (error) { throw new CliUsageError(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`) }
    if (FILE_TYPES.has(spec.type)) {
      if (bytes.byteLength > INLINE_FILE_BYTES) throw new CliUsageError(`${path} is larger than ${INLINE_FILE_BYTES / 1024 / 1024} MB — upload it (usertasks files upload) and pass its id with --param ${key}=<id>`)
      const file = { name: basename(path), mime_type: mimeOf(path), content_base64: Buffer.from(bytes).toString('base64') }
      if (spec.type === 'file') out[key] = file
      else out[key] = [...(Array.isArray(out[key]) ? out[key] as unknown[] : []), file]
      continue
    }
    const text = Buffer.from(bytes).toString('utf8')
    out[key] = JSON_TYPES.has(spec.type) ? coerceParam(spec, text) : spec.type === 'text' || spec.type === 'string' ? text : coerceParam(spec, text)
  }
  return out
}

/** Required parameters with neither a value nor a default. */
export function missingParams(specs: readonly CliAgentParameter[], values: Record<string, unknown>): CliAgentParameter[] {
  return specs.filter((s) => s.required && s.default === undefined && (values[s.name] === undefined || values[s.name] === null || values[s.name] === ''))
}

/** The parameters of an agent as GET /agents/{id} returns it. */
export function agentParams(agent: unknown): CliAgentParameter[] {
  const list = (agent as { output_config?: { parameters?: unknown } } | null)?.output_config?.parameters
  return Array.isArray(list) ? list.filter((p): p is CliAgentParameter => !!p && typeof p === 'object' && typeof (p as CliAgentParameter).name === 'string') : []
}

interface ExecuteResult {
  status?: string
  run_id?: string | null
  job_id?: string
  response?: string
  outputs?: Record<string, unknown> | null
  error?: string
}

export function registerAgentRunCommand(program: Command, runtime: Runtime) {
  const agents = program.commands.find((command) => command.name() === 'agents') ?? program.command('agents')
  agents
    .command('start')
    .argument('<id>', 'Agent id')
    .description('Run an agent with its typed parameters')
    .option('-m, --message <text>', `The message (default: "${DEFAULT_MESSAGE}")`)
    .option('--param <key=value>', 'Parameter value, converted by its declared type (repeatable)', collect, [])
    .option('--param-file <key=@path>', 'Parameter from a file: a file parameter\'s bytes, or text / JSON (repeatable)', collect, [])
    .option('--async', 'Queue the run (prints the job; follow it with `usertasks agents job <job-id>`)')
    .addHelpText('after', [
      '',
      'Parameters: -f <file> (JSON/YAML object of parameters, - for stdin), then --param, then --param-file.',
      'See them with `usertasks agents get <id>` (output_config.parameters). Unknown names are refused.',
      '',
      'Examples:',
      '  usertasks agents start <id> -m "Review this claim" --param amount=1250.50 --param currency=USD',
      '  usertasks agents start <id> --param-file invoice=@./invoice.pdf --param-file lines=@./lines.json',
      '  usertasks agents start <id> --param \'orders={"table_id":"<table id>","view_id":"<view id>"}\' --async',
      '',
      'API: GET /api/v1/agents/{id}, POST /api/v1/agents/{id}/execute  (permission: agents.test)',
    ].join('\n'))
    .action(async (id: string, opts: { message?: string; param: string[]; paramFile: string[]; async?: boolean }, self: Command) => {
      const flags = runtime.flags(self) as { file?: string }
      const client = runtime.client(self)
      const agent = await client.request('GET', '/agents/{id}', { path: { id } }) as { name?: string; agent?: unknown }
      const record = (agent && typeof agent === 'object' && 'agent' in agent ? (agent as { agent: unknown }).agent : agent) as { name?: string }
      const specs = agentParams(record)

      let fromFile: Record<string, unknown> = {}
      if (flags.file) {
        const doc = await readBodyFile(flags.file, () => runtime.io.readStdin())
        if (doc !== undefined && (typeof doc !== 'object' || doc === null || Array.isArray(doc))) throw new CliUsageError(`${flags.file} must hold an object of parameters`)
        const object = (doc ?? {}) as Record<string, unknown>
        fromFile = object.parameters && typeof object.parameters === 'object' && !specs.some((s) => s.name === 'parameters') ? object.parameters as Record<string, unknown> : object
      }
      const values = { ...fromFile, ...parseParamPairs(opts.param, specs), ...parseParamFiles(opts.paramFile, specs) }
      for (const key of Object.keys(fromFile)) declared(specs, key, '-f')

      const missing = missingParams(specs, values)
      if (missing.length) {
        runtime.io.stderr.write(`error: missing required parameter${missing.length === 1 ? '' : 's'} for "${record?.name ?? id}":\n${missing.map((s) => `  - ${s.name} (${s.type})${s.description ? ` — ${s.description}` : ''}`).join('\n')}\n  pass them with --param key=value, --param-file key=@path or -f params.json\n`)
        throw new CliExit(EXIT.usage)
      }

      const result = await client.request('POST', '/agents/{id}/execute', {
        path: { id },
        body: { message: opts.message?.trim() || DEFAULT_MESSAGE, ...(Object.keys(values).length ? { parameters: values } : {}), ...(opts.async ? { async: true } : {}) },
      }) as ExecuteResult

      if (['json', 'yaml'].includes(runtime.settings(self).output)) { runtime.print(self, result); return }
      if (opts.async) { runtime.io.stdout.write(`Queued "${record?.name ?? id}": job ${result.job_id ?? '-'}\n`); return }
      const lines = [`Run ${result.run_id ?? '-'}: ${result.status ?? 'done'}`]
      if (result.response) lines.push('', result.response)
      if (result.outputs && Object.keys(result.outputs).length) lines.push('', JSON.stringify(result.outputs, null, 2))
      runtime.io.stdout.write(`${lines.join('\n')}\n`)
    })
}

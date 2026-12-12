import { describe, expect, it } from 'vitest'
import { appMaxBodyBytes, bodyTooLargeJson, defaultRouteMaxBodyBytes, oversizedBody, requestBodyLimit, SIGNED_OUT_ACTION_MAX_BYTES } from '@/lib/request-body-guard'

/** Early per-route body caps in proxy.ts (pen test SC-F12). */
const MB = 1024 * 1024
const env = {}
const req = (pathname: string, length: number, extra: Partial<{ serverAction: boolean; hasSessionCookie: boolean; method: string }> = {}) => ({
  method: extra.method ?? 'POST', pathname, contentLength: String(length), serverAction: extra.serverAction ?? false, hasSessionCookie: extra.hasSessionCookie ?? false,
})

describe('request body guard', () => {
  it('caps ordinary routes at 5 MB by default and REQUEST_MAX_BODY_MB when set', () => {
    expect(defaultRouteMaxBodyBytes(env)).toBe(5 * MB)
    expect(oversizedBody(req('/api/workflows/process', 6 * MB), env)).toBe(5 * MB)
    expect(oversizedBody(req('/api/workflows/process', 4 * MB), env)).toBeNull()
    expect(oversizedBody(req('/api/workflows/process', 2 * MB), { REQUEST_MAX_BODY_MB: '1' })).toBe(1 * MB)
    // Never above the app-wide maximum.
    expect(defaultRouteMaxBodyBytes({ REQUEST_MAX_BODY_MB: '500', FORM_UPLOAD_MAX_BODY_MB: '20' })).toBe(20 * MB)
  })

  it('lets upload routes (which apply their own caps) use the app-wide maximum', () => {
    for (const path of ['/api/public/forms/tok/files', '/api/internal/tasks/t1/attachments', '/api/v1/packages/install', '/api/mcp', '/api/webhooks/github/i1', '/api/internal/importers/pdf']) {
      expect(oversizedBody(req(path, 40 * MB), env), path).toBeNull()
      expect(oversizedBody(req(path, 60 * MB), env), path).toBe(appMaxBodyBytes(env))
    }
    // Look-alike paths are ordinary routes.
    expect(oversizedBody(req('/api/public/forms/tok/files/extra', 40 * MB), env)).toBe(5 * MB)
    expect(oversizedBody(req('/api/v1x', 40 * MB), env)).toBe(5 * MB)
  })

  it('server actions: the app maximum with a session, 1 MB signed out', () => {
    expect(requestBodyLimit({ method: 'POST', pathname: '/tables/x', serverAction: true, hasSessionCookie: true }, env)).toBe(50 * MB)
    expect(oversizedBody(req('/login', 2 * MB, { serverAction: true }), env)).toBe(SIGNED_OUT_ACTION_MAX_BYTES)
    expect(oversizedBody(req('/tables/x', 40 * MB, { serverAction: true, hasSessionCookie: true }), env)).toBeNull()
  })

  it('ignores bodiless methods and requests without a declared length', () => {
    expect(oversizedBody(req('/x', 60 * MB, { method: 'GET' }), env)).toBeNull()
    expect(oversizedBody({ ...req('/x', 0), contentLength: null }, env)).toBeNull()
    expect(oversizedBody({ ...req('/x', 0), contentLength: 'abc' }, env)).toBeNull()
  })

  it('answers with a JSON error naming the cap', () => {
    expect(bodyTooLargeJson(5 * MB)).toEqual({ success: false, error: 'Request body is larger than 5 MB for this address', code: 'payload_too_large' })
  })
})

/**
 * Owner-only HTTP management API for the reverse execution host trust list.
 *
 * This module is the server half of the Settings page: it registers exactly
 * one exact-path route on the DSH Web server and maps it onto the read-only
 * `Management` contract (contracts.ts). The browser page is a separate
 * bundle (client.tsx) that cannot import this module, so `MANAGEMENT_PATH`,
 * `ACTION_HEADER`, and the response envelope are a cross-artifact contract:
 * test/management.test.ts pins them as literals.
 *
 * Security posture:
 * - the route is registered with `auth: 'required'`, so an unauthenticated
 *   request never reaches this handler, and a missing or non-owner Peer is
 *   refused here as well;
 * - state changes accept only strict JSON (`application/json`, a custom
 *   header no cross-site form can set without a preflight this server never
 *   grants), reject explicit cross-site markers, and answer no CORS headers;
 * - bodies, fingerprint text, methods, and per-peer request rates are
 *   bounded so the route cannot be used to wedge the Host.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Decision, Management, TrustView } from './contracts.ts'

/** Exact route path of the owner-only management API. */
export const MANAGEMENT_PATH = '/reverse-host/devices'

/** Custom request header every state-changing request must carry. */
export const ACTION_HEADER = 'x-reverse-host-action'

/** Value of {@link ACTION_HEADER}; absent or different values are refused. */
export const ACTION_HEADER_VALUE = '1'

const MAX_BODY_BYTES = 2_048
const MIN_FINGERPRINT_CHARS = 8
const MAX_FINGERPRINT_CHARS = 128
const RATE_WINDOW_MS = 10_000
const MAX_READS_PER_WINDOW = 120
const MAX_WRITES_PER_WINDOW = 12
const MAX_TRACKED_PEERS = 1_024

const DECISIONS: readonly Decision[] = ['trust', 'ignore', 'block', 'revoke', 'unblock']

/** Fingerprints are printable transport identifiers such as `SHA256:…`. */
const FINGERPRINT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:+/\-=_.]{7,127}$/

/**
 * The authenticated Peer facts this route consumes. The running Web server
 * passes a richer `PeerScope`; only these members are read.
 */
export interface ManagementPeer {
  readonly id?: string
  readonly principal?: { readonly kind?: string }
}

/** One named route as this module registers it. */
export interface ManagementRoute {
  readonly kind: 'exact'
  readonly path: string
  readonly auth: 'required'
  readonly handler: (req: IncomingMessage, res: ServerResponse, peer?: ManagementPeer) => void | Promise<void>
}

/** Structural face of the Host Web server service. */
export interface ManagementWebServer {
  register(route: ManagementRoute): () => void
}

/** Structural plugin context carrying only the Web server dependency. */
export interface ManagementContext {
  readonly webServer: ManagementWebServer
}

interface Bucket {
  readonly reads: number[]
  readonly writes: number[]
}

type Validated = { readonly fingerprint: string; readonly action: Decision } | { readonly message: string }

/** Body larger than {@link MAX_BODY_BYTES}; mapped to 413. */
class BodyTooLarge extends Error {}

/**
 * Register the owner-only management route.
 * @param ctx - plugin context whose Web server owns the route lifetime.
 * @param api - trust state read by GET and mutated by POST.
 * @returns the disposer that removes the route.
 */
export function registerManagement(ctx: ManagementContext, api: Management): () => void {
  const buckets = new Map<string, Bucket>()
  return ctx.webServer.register({
    kind: 'exact',
    path: MANAGEMENT_PATH,
    auth: 'required',
    handler: (req, res, peer) => handle(api, buckets, req, res, peer),
  })
}

async function handle(
  api: Management,
  buckets: Map<string, Bucket>,
  req: IncomingMessage,
  res: ServerResponse,
  peer: ManagementPeer | undefined,
): Promise<void> {
  if (peer === undefined) {
    drain(req)
    fail(res, 401, 'unauthorized', 'owner authentication is required')
    return
  }
  if (peer.principal?.kind !== 'owner') {
    drain(req)
    fail(res, 403, 'forbidden', 'owner authentication is required')
    return
  }
  const method = req.method ?? ''
  if (method !== 'GET' && method !== 'POST') {
    drain(req)
    fail(res, 405, 'method-not-allowed', 'use GET or POST', { allow: 'GET, POST' })
    return
  }
  const peerKey = peer.id ?? 'owner'
  const now = Date.now()
  if (method === 'GET') {
    if (!admit(buckets, peerKey, 'read', now)) {
      drain(req)
      fail(res, 429, 'rate-limited', 'too many management requests', { 'retry-after': '10' })
      return
    }
    list(api, res)
    return
  }
  if (!admit(buckets, peerKey, 'write', now)) {
    drain(req)
    fail(res, 429, 'rate-limited', 'too many management requests', { 'retry-after': '10' })
    return
  }
  if (header(req, 'sec-fetch-site') === 'cross-site') {
    drain(req)
    fail(res, 403, 'csrf', 'cross-site request rejected')
    return
  }
  if (header(req, ACTION_HEADER) !== ACTION_HEADER_VALUE) {
    drain(req)
    fail(res, 403, 'csrf', `missing ${ACTION_HEADER} header`)
    return
  }
  if (!isJsonContentType(header(req, 'content-type'))) {
    drain(req)
    fail(res, 415, 'invalid-content-type', 'expected application/json')
    return
  }
  const declaredLength = Number(header(req, 'content-length') ?? '')
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    drain(req)
    fail(res, 413, 'too-large', `request body must not exceed ${MAX_BODY_BYTES} bytes`, {
      connection: 'close',
    })
    return
  }
  let text: string
  try {
    text = await readBody(req)
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      fail(res, 413, 'too-large', `request body must not exceed ${MAX_BODY_BYTES} bytes`, {
        connection: 'close',
      })
      return
    }
    fail(res, 400, 'invalid-request', 'could not read the request body')
    return
  }
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    fail(res, 400, 'invalid-json', 'request body must be a JSON object')
    return
  }
  const checked = validate(payload)
  if ('message' in checked) {
    fail(res, 400, 'invalid-request', checked.message)
    return
  }
  try {
    await api.decide(checked.fingerprint, checked.action)
  } catch (error) {
    fail(res, 409, 'decision-failed', errorMessage(error))
    return
  }
  list(api, res)
}

function list(api: Management, res: ServerResponse): void {
  let view: TrustView
  try {
    view = api.snapshot()
  } catch {
    fail(res, 500, 'internal', 'management state is unavailable')
    return
  }
  try {
    send(res, 200, { ok: true, view })
  } catch {
    fail(res, 500, 'internal', 'management state is unavailable')
  }
}

function validate(payload: unknown): Validated {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { message: 'request body must be a JSON object' }
  }
  const record = payload as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== 2 || !keys.includes('fingerprint') || !keys.includes('action')) {
    return { message: 'request body must contain exactly fingerprint and action' }
  }
  const fingerprint = record.fingerprint
  if (
    typeof fingerprint !== 'string' ||
    fingerprint.length < MIN_FINGERPRINT_CHARS ||
    fingerprint.length > MAX_FINGERPRINT_CHARS ||
    !FINGERPRINT_PATTERN.test(fingerprint)
  ) {
    return {
      message: `fingerprint must be ${MIN_FINGERPRINT_CHARS} to ${MAX_FINGERPRINT_CHARS} safe characters`,
    }
  }
  const action = record.action
  if (typeof action !== 'string' || !DECISIONS.includes(action as Decision)) {
    return { message: `action must be one of ${DECISIONS.join(', ')}` }
  }
  return { fingerprint, action: action as Decision }
}

function admit(buckets: Map<string, Bucket>, peer: string, kind: 'read' | 'write', now: number): boolean {
  let bucket = buckets.get(peer)
  if (bucket === undefined) {
    if (buckets.size >= MAX_TRACKED_PEERS) {
      const oldest = buckets.keys().next()
      if (!oldest.done) buckets.delete(oldest.value)
    }
    bucket = { reads: [], writes: [] }
    buckets.set(peer, bucket)
  }
  const hits = kind === 'read' ? bucket.reads : bucket.writes
  const limit = kind === 'read' ? MAX_READS_PER_WINDOW : MAX_WRITES_PER_WINDOW
  while (hits.length > 0 && now - hits[0]! >= RATE_WINDOW_MS) hits.shift()
  if (hits.length >= limit) return false
  hits.push(now)
  return true
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.length === 1 ? value[0] : value.join(', ')
  return undefined
}

function isJsonContentType(value: string | undefined): boolean {
  if (value === undefined) return false
  const parts = value.split(';').map((part) => part.trim())
  if ((parts[0] ?? '').toLowerCase() !== 'application/json') return false
  return parts.slice(1).every((part) => part === '' || /^charset\s*=\s*utf-8$/i.test(part))
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge()
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function drain(req: IncomingMessage): void {
  try {
    req.resume()
  } catch {
    // The request may already be consumed or destroyed.
  }
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const trimmed = text.trim()
  return trimmed === '' ? 'the device decision was refused' : trimmed.slice(0, 300)
}

function fail(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): void {
  send(res, status, { ok: false, error: { code, message } }, headers)
}

function send(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': String(Buffer.byteLength(body)),
    ...headers,
  })
  res.end(body)
}

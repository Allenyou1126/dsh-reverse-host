/**
 * Owner-only HTTP management API contract.
 *
 * The route path, the action header, and the response shape are consumed by
 * `packages/provider/src/client.tsx` (a separately bundled artifact that
 * cannot import this module), so they are pinned here as literals.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import type { Decision, Management, TrustView } from '../packages/provider/src/contracts.ts'
import {
  ACTION_HEADER,
  ACTION_HEADER_VALUE,
  MANAGEMENT_PATH,
  registerManagement,
} from '../packages/provider/src/management.ts'

const VIEW: TrustView = {
  serverFingerprint: 'SHA256:serverFingerprint',
  devices: [
    {
      fingerprint: 'SHA256:deviceFingerprint',
      status: 'pending',
      lastDisplayName: 'Laptop',
      online: true,
      firstSeenAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_100_000,
      lastConnectedAt: 1_700_000_050_000,
    },
  ],
}

const OWNER = { id: 'peer-owner', principal: { kind: 'owner' } } as const
const OTHER = { id: 'peer-other', principal: { kind: 'user' } } as const

interface RouteLike {
  kind: 'exact' | 'prefix'
  path: string
  auth?: 'anonymous' | 'required' | 'deny'
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    peer?: { readonly id?: string; readonly principal?: { readonly kind?: string } },
  ) => void | Promise<void>
}

type Registered = {
  route: RouteLike
  dispose: () => void
  disposed: () => number
  snapshotCalls: () => number
  decisions: () => Array<[string, Decision]>
}

function register(options: { view?: TrustView; failSnapshot?: Error; failDecide?: Error } = {}): Registered {
  const routes: RouteLike[] = []
  let disposed = 0
  let snapshotCalls = 0
  const decisions: Array<[string, Decision]> = []
  let view = options.view ?? VIEW
  const api: Management = {
    snapshot() {
      snapshotCalls += 1
      if (options.failSnapshot) throw options.failSnapshot
      return view
    },
    async decide(fingerprint, action) {
      if (options.failDecide) throw options.failDecide
      decisions.push([fingerprint, action])
      view = { ...view, devices: view.devices.map(device => device.fingerprint === fingerprint
        ? { ...device, status: action === 'trust' || action === 'unblock' ? 'trusted' : 'blocked' }
        : device) }
    },
  }
  const ctx = {
    webServer: {
      register(route: RouteLike) {
        routes.push(route)
        return () => { disposed += 1 }
      },
    },
  }
  const dispose = registerManagement(ctx as never, api)
  assert.equal(routes.length, 1, 'registers exactly one route')
  return {
    route: routes[0]!,
    dispose,
    disposed: () => disposed,
    snapshotCalls: () => snapshotCalls,
    decisions: () => decisions,
  }
}

class FakeResponse {
  statusCode = 0
  readonly headers: Record<string, string> = {}
  readonly chunks: Buffer[] = []
  ended = false
  destroyed = false
  finished = false

  writeHead(status: number, headers: Record<string, string | number | string[]> = {}): this {
    this.statusCode = status
    for (const [name, value] of Object.entries(headers)) this.headers[name.toLowerCase()] = String(value)
    return this
  }

  setHeader(name: string, value: string | number | string[]): this {
    this.headers[name.toLowerCase()] = String(value)
    return this
  }

  end(chunk?: Buffer | string): void {
    if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    this.ended = true
    this.finished = true
  }

  body(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }

  json(): Record<string, any> {
    assert.equal(this.headers['content-type']?.startsWith('application/json; charset=utf-8'), true,
      `expected JSON response, got ${this.headers['content-type']} body ${this.body()}`)
    return JSON.parse(this.body()) as Record<string, any>
  }
}

function request(method: string, init: { headers?: Record<string, string>; body?: string } = {}): IncomingMessage {
  const req = new Readable({ read() {} }) as Readable & { method?: string; url?: string; headers: Record<string, string>; socket: object }
  req.method = method
  req.url = MANAGEMENT_PATH
  req.headers = init.headers ?? {}
  req.socket = { remoteAddress: '127.0.0.1' }
  if (init.body !== undefined) req.push(init.body)
  req.push(null)
  return req as unknown as IncomingMessage
}

/** Sentinel for "no authenticated Peer at all", distinct from the default owner. */
const ANONYMOUS = Symbol('anonymous')

type Peer = typeof OWNER | typeof OTHER | typeof ANONYMOUS

async function call(
  route: RouteLike,
  method: string,
  init: { headers?: Record<string, string>; body?: string } = {},
  peer: Peer = OWNER,
): Promise<FakeResponse> {
  const res = new FakeResponse()
  const actualPeer = peer === ANONYMOUS ? undefined : peer
  await route.handler(request(method, init), res as unknown as ServerResponse, actualPeer)
  assert.equal(res.ended, true, 'handler ends the response')
  return res
}

/** Run a valid POST: JSON body, content type, and the custom action header. */
function post(body: unknown, extraHeaders: Record<string, string> = {}): { headers: Record<string, string>; body: string } {
  return {
    headers: { 'content-type': 'application/json', [ACTION_HEADER]: ACTION_HEADER_VALUE, ...extraHeaders },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }
}

const BODY_LIMIT = 2_048

test('registers the exact owner-only route and forwards disposal', () => {
  const registered = register()
  assert.equal(registered.route.kind, 'exact')
  assert.equal(registered.route.path, '/reverse-host/devices')
  assert.equal(registered.route.auth, 'required')
  assert.equal(registered.route.path, MANAGEMENT_PATH)
  assert.equal(ACTION_HEADER, 'x-reverse-host-action')
  assert.equal(ACTION_HEADER_VALUE, '1')
  registered.dispose()
  assert.equal(registered.disposed(), 1)
})

test('never lists state without an owner peer', async () => {
  const registered = register()
  const anonymous = await call(registered.route, 'GET', {}, ANONYMOUS)
  assert.equal(anonymous.statusCode, 401)
  assert.equal(anonymous.json().error.code, 'unauthorized')
  const other = await call(registered.route, 'GET', {}, OTHER)
  assert.equal(other.statusCode, 403)
  assert.equal(other.json().error.code, 'forbidden')
  assert.equal(registered.snapshotCalls(), 0)
  assert.equal(registered.decisions().length, 0)
})

test('never applies an action without an owner peer', async () => {
  const registered = register()
  const peers: Peer[] = [ANONYMOUS, OTHER]
  for (const peer of peers) {
    const response = await call(registered.route, 'POST', post({ fingerprint: 'SHA256:deviceFingerprint', action: 'trust' }), peer)
    assert.equal(response.statusCode, peer === ANONYMOUS ? 401 : 403)
  }
  assert.equal(registered.decisions().length, 0)
})

test('GET returns the trust view with hardened response headers', async () => {
  const registered = register()
  const response = await call(registered.route, 'GET')
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { ok: true, view: VIEW })
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  assert.equal(response.headers['access-control-allow-origin'], undefined)
  assert.equal(registered.snapshotCalls(), 1)
})

test('GET reports an unavailable snapshot without leaking the failure', async () => {
  const registered = register({ failSnapshot: new Error('secret path /srv/key') })
  const response = await call(registered.route, 'GET')
  assert.equal(response.statusCode, 500)
  assert.equal(response.json().error.code, 'internal')
  assert.doesNotMatch(response.body(), /secret path/)
})

test('serves the contract over a real HTTP exchange', async (t) => {
  const registered = register()
  const server = createServer((req, res) => {
    void registered.route.handler(req, res, OWNER)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const base = `http://127.0.0.1:${port}${MANAGEMENT_PATH}`
  const listed = await fetch(base, { headers: { accept: 'application/json' } })
  assert.equal(listed.status, 200)
  assert.deepEqual((await listed.json() as { view: TrustView }).view, VIEW)
  const decision = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [ACTION_HEADER]: ACTION_HEADER_VALUE },
    body: JSON.stringify({ fingerprint: 'SHA256:deviceFingerprint', action: 'block' }),
  })
  assert.equal(decision.status, 200)
  assert.deepEqual(registered.decisions(), [['SHA256:deviceFingerprint', 'block']])
  const unprotected = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fingerprint: 'SHA256:deviceFingerprint', action: 'unblock' }),
  })
  assert.equal(unprotected.status, 403)
  const oversized = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [ACTION_HEADER]: ACTION_HEADER_VALUE },
    body: 'x'.repeat(BODY_LIMIT + 1),
  })
  assert.equal(oversized.status, 413)
  assert.equal(registered.decisions().length, 1)
})

test('POST rejects requests without the custom action header', async () => {
  const registered = register()
  const init = post({ fingerprint: 'SHA256:deviceFingerprint', action: 'trust' })
  delete init.headers[ACTION_HEADER]
  const response = await call(registered.route, 'POST', init)
  assert.equal(response.statusCode, 403)
  assert.equal(response.json().error.code, 'csrf')
  assert.equal(registered.decisions().length, 0)
})

test('POST rejects non-JSON content types and cross-site markers', async () => {
  const registered = register()
  const wrongType = await call(registered.route, 'POST', {
    headers: { 'content-type': 'text/plain', [ACTION_HEADER]: ACTION_HEADER_VALUE },
    body: JSON.stringify({ fingerprint: 'SHA256:deviceFingerprint', action: 'trust' }),
  })
  assert.equal(wrongType.statusCode, 415)
  assert.equal(wrongType.json().error.code, 'invalid-content-type')
  const crossSite = await call(registered.route, 'POST', post(
    { fingerprint: 'SHA256:deviceFingerprint', action: 'trust' },
    { 'sec-fetch-site': 'cross-site' },
  ))
  assert.equal(crossSite.statusCode, 403)
  assert.equal(crossSite.json().error.code, 'csrf')
  assert.equal(registered.decisions().length, 0)
})

test('POST rejects malformed and non-strict JSON bodies', async () => {
  const registered = register()
  const cases: Array<[string, string?]> = [
    ['{ not json', undefined],
    ['[]', undefined],
    ['null', undefined],
    ['{}', undefined],
    ['{"fingerprint":"SHA256:deviceFingerprint"}', undefined],
    ['{"fingerprint":"SHA256:deviceFingerprint","action":"delete"}', undefined],
    ['{"fingerprint":"SHA256:deviceFingerprint","action":"trust","extra":1}', undefined],
    ['{"fingerprint":7,"action":"trust"}', undefined],
    ['{"fingerprint":"","action":"trust"}', undefined],
    [`{"fingerprint":"${'a'.repeat(129)}","action":"trust"}`, undefined],
  ]
  for (const [body] of cases) {
    const response = await call(registered.route, 'POST', post(body))
    assert.equal(response.statusCode, 400, body)
    const error = response.json().error
    assert.equal(typeof error.message, 'string')
    assert.equal(['invalid-json', 'invalid-request'].includes(error.code), true)
  }
  assert.equal(registered.decisions().length, 0)
})

test('POST applies a decision and returns the refreshed view', async () => {
  const registered = register()
  const response = await call(registered.route, 'POST', post({ fingerprint: 'SHA256:deviceFingerprint', action: 'trust' }))
  assert.equal(response.statusCode, 200)
  assert.deepEqual(registered.decisions(), [['SHA256:deviceFingerprint', 'trust']])
  const body = response.json()
  assert.equal(body.ok, true)
  assert.equal(body.view.devices[0].status, 'trusted')
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers['access-control-allow-origin'], undefined)
})

test('POST accepts every decision the contract declares', async () => {
  const actions: Decision[] = ['trust', 'ignore', 'block', 'revoke', 'unblock']
  for (const action of actions) {
    const registered = register()
    const response = await call(registered.route, 'POST', post({ fingerprint: 'SHA256:deviceFingerprint', action }))
    assert.equal(response.statusCode, 200, action)
    assert.deepEqual(registered.decisions(), [['SHA256:deviceFingerprint', action]])
  }
})

test('POST surfaces a rejected decision with its reason', async () => {
  const registered = register({ failDecide: new Error('unknown fingerprint') })
  const response = await call(registered.route, 'POST', post({ fingerprint: 'SHA256:deviceFingerprint', action: 'trust' }))
  assert.equal(response.statusCode, 409)
  assert.equal(response.json().error.code, 'decision-failed')
  assert.match(response.json().error.message, /unknown fingerprint/)
})

test('POST rejects oversized bodies without deciding', async () => {
  const registered = register()
  const response = await call(registered.route, 'POST', post('x'.repeat(BODY_LIMIT + 1)))
  assert.equal(response.statusCode, 413)
  assert.equal(response.json().error.code, 'too-large')
  assert.equal(registered.decisions().length, 0)
})

test('POST is rate limited per peer', async () => {
  const registered = register()
  const payload = post({ fingerprint: 'SHA256:deviceFingerprint', action: 'trust' })
  let last = 0
  for (let attempt = 0; attempt < 13; attempt += 1) {
    last = (await call(registered.route, 'POST', payload)).statusCode
    if (attempt < 12) assert.equal(last, 200, `attempt ${attempt + 1}`)
  }
  assert.equal(last, 429)
  assert.equal(registered.decisions().length, 12)
  const retry = await call(registered.route, 'POST', payload)
  assert.equal(retry.statusCode, 429)
  assert.equal(retry.json().error.code, 'rate-limited')
  assert.notEqual(retry.headers['retry-after'], undefined)
  // The GET budget is separate, so a throttled action does not blind the page.
  assert.equal((await call(registered.route, 'GET')).statusCode, 200)
})

test('unsupported methods answer 405 without CORS grants', async () => {
  const registered = register()
  for (const method of ['PUT', 'DELETE', 'OPTIONS', 'HEAD']) {
    const response = await call(registered.route, method)
    assert.equal(response.statusCode, 405, method)
    assert.equal(response.headers.allow, 'GET, POST')
    assert.equal(response.headers['access-control-allow-origin'], undefined)
    assert.equal(response.headers['access-control-allow-methods'], undefined)
  }
})

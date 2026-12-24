import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocket } from 'ws'
import { Context } from '@deepseek-ai/cordis'
import { ExecHostRegistry, type ExecHostTransport } from '@deepseek-ai/dsh-exec-host'
import { ReverseHub } from '../packages/provider/src/hub.ts'
import { loadIdentity } from '../packages/protocol/src/identity.ts'
import { nonce, prove } from '../packages/protocol/src/auth.ts'
import { receive, send, version } from '../packages/protocol/src/wire.ts'

// Exercise the WebSocket side behind a loopback-only simulated TLS terminator.
test(
  'sessions isolate pending opens, stale requests, duplicates and in-flight revocation',
  { timeout: 8000 },
  async (t) => {
    const ctx = new Context()
    await ctx.plugin(ExecHostRegistry)
    const dir = mkdtempSync(join(tmpdir(), 'channels-'))
    let transport: ExecHostTransport | undefined
    const hub = new ReverseHub(
      {
        handle: (value) => ctx.execHosts.handle(value),
        register(info, target) {
          transport = target
          return ctx.execHosts.register(info, target)
        },
      },
      join(dir, 'host'),
    )
    const server = createServer()
    server.on('upgrade', (req, socket, head) => hub.upgrade(req.url === '/channel', req, socket, head))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const target = `ws://127.0.0.1:${address.port}`
    t.after(async () => {
      hub.dispose()
      server.close()
      await ctx.fiber.dispose()
      assert.ok(dir.startsWith(join(tmpdir(), 'channels-')))
      rmSync(dir, { recursive: true, force: true })
    })
    const key = loadIdentity({ stateDir: join(dir, 'device') })
    const { serverFingerprint } = hub.snapshot()
    const dial = async (session = '', request = '', corrupt = false) => {
      const ws = new WebSocket(target + (session ? '/channel' : '/control'))
      await once(ws, 'open')
      const hello = { version, nonce: nonce(), session, request }
      send(ws, hello)
      const proof = prove(key, [serverFingerprint], 'desktop', hello, await receive(ws))
      if (corrupt) proof.displayName = 'different'
      send(ws, proof)
      return ws
    }
    const refused = async (ws: WebSocket) => {
      const status = await new Promise((resolve) => {
        ws.once('close', resolve)
        ws.once('message', () => resolve('unexpectedly accepted'))
      })
      assert.equal(status, 4400)
    }
    await refused(await dial('', '', true))
    assert.deepEqual(hub.snapshot().devices, [])
    assert.equal((await receive(await dial())).status, 'pending')
    await hub.decide(key.fingerprint, 'trust')
    const control = await dial(),
      { session } = await receive(control)
    assert.ok(transport)
    assert.equal((await receive(await dial())).status, 'busy')
    const controller = new AbortController()
    const progress = { stage() {}, log() {} }
    const open = () => transport!.open({ signal: controller.signal, killGraceMs: 500, progress })
    const cancelled = open()
    const first = await receive(control)
    controller.abort()
    await assert.rejects(cancelled, { name: 'AbortError' })
    assert.equal((await receive(control)).type, 'cancel')
    await refused(await dial(session, first.request))
    const options = { signal: AbortSignal.timeout(5000), killGraceMs: 500, progress }
    const connecting = transport.open(options)
    const { request } = await receive(control)
    await refused(await dial(nonce(), request))
    const ws = await dial(session, request)
    assert.equal((await receive(ws)).status, 'ready')
    const live = await connecting
    await refused(await dial(session, request))
    const pending = transport.open(options)
    await receive(control)
    const rejected = assert.rejects(pending)
    await hub.decide(key.fingerprint, 'revoke')
    await rejected
    assert.ok((await live.ended) instanceof Error)
    live.close()
    live.close()
    assert.deepEqual(ctx.execHosts.list(), [])
    assert.equal((await receive(await dial())).status, 'pending')
  },
)

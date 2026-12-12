import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { ExecHostRegistry } from '@deepseek-ai/dsh-exec-host'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { issue, nonce } from '../packages/protocol/src/auth.ts'
import { receive, send } from '../packages/protocol/src/wire.ts'

test('published plugin uses Cordis profile state without shell variables; routes dispose and reload', async (t) => {
  const ctx = new Context()
  const dir = mkdtempSync(join(tmpdir(), 'reverse-profile-'))
  delete process.env.DSH_PROFILE_DIR
  t.after(async () => {
    await ctx.fiber.dispose()
    assert.ok(dir.startsWith(join(tmpdir(), 'reverse-profile-')))
    rmSync(dir, { recursive: true, force: true })
  })
  await ctx.plugin(ExecHostRegistry)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  ctx.reflect.provide('profileContext', { dir })
  const plugin = await import(pathToFileURL('packages/provider/dist/index.js').href)
  const origin = ctx.webServer.getOrigin()
  const endpoint = origin + '/reverse-host/devices'
  const install = async () => {
    const fiber = ctx.plugin(plugin)
    await fiber
    assert.equal((await fetch(endpoint)).status, 503) // no user session provider: deny by default
    assert.ok(existsSync(join(dir, 'state/dsh-reverse-host/identity')))
    const ws = new WebSocket(origin.replace('http:', 'ws:') + '/reverse-host/control')
    await once(ws, 'open')
    send(ws, { version: 1, nonce: nonce(), session: '', request: '' })
    const offer: ReturnType<typeof issue> = await receive(ws)
    ws.terminate()
    return { fiber, key: offer.publicKey }
  }
  const first = await install()
  await first.fiber.dispose()
  assert.equal((await fetch(endpoint)).status, 404)
  const second = await install()
  assert.equal(first.key, second.key)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { ExecHostRegistry } from '@deepseek-ai/dsh-exec-host'
import { z } from 'zod'
import { once } from 'node:events'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { ReverseHub } from '../packages/provider/src/hub.ts'

test(
  'real WSS → signed enrollment → DSH registry → bundled daemon → copy, cancel, revoke',
  { timeout: 35000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'reverse-test-'))
    const key = join(dir, 'tls.key'),
      cert = join(dir, 'cert.pem')
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
      ],
      { stdio: 'ignore' },
    )
    const ctx = new Context()
    // A site can legitimately configure a grace period longer than one minute.
    await ctx.plugin(ExecHostRegistry, {
      killGraceMs: 61_000, cancelGraceMs: 70_000, connectTimeoutMs: 10_000,
      maxFrameBytes: 1 << 20, maxMessageBytes: 64 << 20, maxPending: 64,
    })
    const registry = ctx.execHosts
    const hub = new ReverseHub(registry, join(dir, 'server'))
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) })
    server.on('upgrade', (req, socket, head) => hub.upgrade(req.url!.endsWith('/channel'), req, socket, head))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const file = join(dir, 'config.yaml')
    const config = {
      server: `wss://127.0.0.1:${address.port}/reverse-host`,
      displayName: 'Integration host',
      stateDir: join(dir, 'agent'),
      cwd: dir,
      trustedFingerprints: [hub.snapshot().serverFingerprint],
      reconnect: { initialDelay: 150, maxDelay: 500 },
    }
    const start = (pins = config.trustedFingerprints) => {
      writeFileSync(file, JSON.stringify({ ...config, trustedFingerprints: pins }))
      const p = spawn(process.execPath, ['packages/agent/dist/cli.js', '-c', file], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      p.stderr.on('data', (chunk) => {
        logs += String(chunk)
      })
      return p
    }
    let logs = '',
      child = start(['SHA256:' + Buffer.alloc(32).toString('base64url')])
    async function until(check: () => boolean) {
      for (let i = 0; i < 200; i++) {
        if (check()) return
        await delay(25)
      }
      assert.fail(`Timed out: ${check} ${logs}`)
    }
    t.after(async () => {
      hub.dispose()
      server.close()
      if (child.exitCode === null && !child.signalCode) {
        child.kill('SIGTERM')
        await once(child, 'exit')
      }
      await ctx.fiber.dispose()
      t.diagnostic(logs)
      assert.equal(join(tmpdir(), dir.split('/').pop()!), dir)
      rmSync(dir, { recursive: true, force: true })
    })
    assert.notEqual((await once(child, 'exit'))[0], 0)
    assert.match(logs, /untrusted server/i)
    assert.equal(hub.snapshot().devices.length, 0)
    child = start()
    await until(() => hub.snapshot().devices.length === 1)
    const [{ fingerprint, status }] = hub.snapshot().devices
    assert.equal(status, 'pending')
    assert.deepEqual(registry.list(), [])
    await hub.decide(fingerprint, 'trust')
    // A foreground restart should re-use the key and never require a second approval.
    child.kill('SIGTERM')
    await once(child, 'exit')
    child = start()
    await until(() => registry.list().length === 1)
    const [{ handle }] = registry.list()
    const signal = AbortSignal.timeout(15000)
    const opts = { signal }
    assert.equal((await registry.capabilities(handle, opts)).cwd, dir)
    const run = registry.define(
      async ({ path, bin }: { path: string; bin: string }, host) => {
        await host.fs.writeFile(path, 'file content')
        const result = await host.exec([bin, '-e', 'console.log(42)'])
        return [
          await host.fs.readFile(path, 'utf8'),
          result.stdout.trim(),
          host.ripgrep ? (await host.exec([host.ripgrep, '-F', 'content', path])).stdout.trim() : 'missing',
        ]
      },
      { result: z.array(z.string()) },
    )
    const path = join(dir, 'source')
    assert.deepEqual(await run(handle, { path, bin: process.execPath }, opts), [
      'file content',
      '42',
      'file content',
    ])
    const copy = join(dir, 'copy')
    await registry.copy(handle, { direction: 'download', localPath: copy, remotePath: path }, opts)
    assert.equal(readFileSync(copy, 'utf8'), 'file content')
    const controller = new AbortController()
    const cancellable = registry.define(
      async (_, host) => {
        await host.origin.started()
        await new Promise<void>((resolve) =>
          host.signal.addEventListener('abort', () => resolve(), { once: true }),
        )
      },
      { result: z.void(), handlers: { started: () => controller.abort() } },
    )
    await assert.rejects(cancellable(handle, null, { signal: controller.signal, awaitStop: true }), {
      code: 'EXEC_HOST_RUN_STOPPED',
    })
    await hub.decide(fingerprint, 'block')
    assert.deepEqual(registry.list(), [])
    await until(() => child.exitCode !== null)
    assert.notEqual(child.exitCode, 0)
    assert.equal(hub.snapshot().devices[0].online, false)
  },
)

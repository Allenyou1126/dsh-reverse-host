import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, mock, test } from 'node:test'
import type { Decision } from '../packages/provider/src/contracts.ts'
import { TrustStore } from '../packages/provider/src/store.ts'
import { defaultStateDir, fingerprint, loadIdentity } from '../packages/protocol/src/identity.ts'

const DAY = 24 * 60 * 60 * 1000

// RFC 8032 test vector 1, encoded as the PKCS#8 PEM managed identity expects.
const RFC_PRIVATE_PEM = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIJ1hsZ3v/VpguoRK9JLsLMREScVpezJpGXA7rAMcrn9g
-----END PRIVATE KEY-----
`
const RFC_PUBLIC_KEY = 'MCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo='
const RFC_FINGERPRINT = 'SHA256:BuP9j9opu2CrWVV95h7bCuzbIxE0vjDnW0Vfjht5L6k'

const tempDirs: string[] = []
let fakeFingerprintCounter = 0

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dsh-reverse-${label}-`))
  tempDirs.push(dir)
  return dir
}

function newPublicKey(): string {
  const { publicKey } = generateKeyPairSync('ed25519')
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
}

function ecPkcs8Pem(): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
}

function fakeFingerprint(): string {
  fakeFingerprintCounter += 1
  const digest = createHash('sha256').update(`fake-device-${fakeFingerprintCounter}`).digest('base64')
  return `SHA256:${digest.replace(/=+$/, '')}`
}

function withFakeTime<T>(start: number, run: () => T): T {
  mock.timers.enable({ apis: ['Date'] })
  try {
    mock.timers.setTime(start)
    return run()
  } finally {
    mock.timers.reset()
  }
}

function deviceFor(store: TrustStore, fp: string) {
  return store.list().find((device) => device.fingerprint === fp)
}

function onlyDevice(store: TrustStore) {
  const devices = store.list()
  assert.equal(devices.length, 1)
  const device = devices[0]
  assert.ok(device)
  return device
}

function runNode(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      resolve({ code: null, stdout, stderr: `${stderr}${String(error)}` })
    })
    child.on('close', (code) => {
      resolve({ code, stdout, stderr })
    })
  })
}

after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A failed test may have left a directory mode that blocks cleanup.
    }
  }
})

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

test('loadIdentity creates a private managed Ed25519 identity', () => {
  const dir = tempDir('identity-create')
  const identity = loadIdentity({ stateDir: dir })
  const file = join(dir, 'identity')

  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const pem = readFileSync(file, 'utf8')
  assert.match(pem, /^-----BEGIN PRIVATE KEY-----\n/)
  assert.match(pem, /-----END PRIVATE KEY-----\n$/)

  assert.equal(identity.privateKey.type, 'private')
  assert.equal(identity.privateKey.asymmetricKeyType, 'ed25519')
  assert.match(identity.publicKey, /^[A-Za-z0-9+/]+={0,2}$/)
  const der = Buffer.from(identity.publicKey, 'base64')
  assert.equal(der.length, 44)
  assert.equal(der.subarray(0, 12).toString('hex'), '302a300506032b6570032100')
  assert.equal(identity.fingerprint, fingerprint(identity.publicKey))
  assert.match(identity.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/)
  assert.deepEqual(readdirSync(dir), ['identity'])
})

test('loadIdentity reuses the managed identity without rewriting it', () => {
  const dir = tempDir('identity-reuse')
  const file = join(dir, 'identity')
  const first = loadIdentity({ stateDir: dir })
  const pem = readFileSync(file, 'utf8')

  const second = loadIdentity({ stateDir: dir })

  assert.equal(second.publicKey, first.publicKey)
  assert.equal(second.fingerprint, first.fingerprint)
  assert.equal(second.privateKey.asymmetricKeyType, 'ed25519')
  assert.equal(readFileSync(file, 'utf8'), pem)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(dir), ['identity'])
})

test('loadIdentity reads an explicit identityFile without writing next to it', () => {
  const dir = tempDir('identity-explicit')
  const file = join(dir, 'external.pem')
  writeFileSync(file, RFC_PRIVATE_PEM)
  chmodSync(file, 0o400)

  const identity = loadIdentity({ identityFile: file })

  assert.equal(identity.publicKey, RFC_PUBLIC_KEY)
  assert.equal(identity.fingerprint, RFC_FINGERPRINT)
  assert.equal(identity.privateKey.type, 'private')
  assert.equal(identity.privateKey.asymmetricKeyType, 'ed25519')
  assert.equal(readFileSync(file, 'utf8'), RFC_PRIVATE_PEM)
  assert.equal(statSync(file).mode & 0o777, 0o400)
  assert.deepEqual(readdirSync(dir), ['external.pem'])
})

test('loadIdentity reads an explicit symlink like a Nix secret without adjacent writes', () => {
  const dir = tempDir('identity-symlink')
  const target = join(dir, 'target.pem')
  const link = join(dir, 'link.pem')
  writeFileSync(target, RFC_PRIVATE_PEM)
  chmodSync(target, 0o400)
  symlinkSync(target, link)

  const identity = loadIdentity({ identityFile: link })

  assert.equal(identity.publicKey, RFC_PUBLIC_KEY)
  assert.equal(identity.fingerprint, RFC_FINGERPRINT)
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.equal(readFileSync(target, 'utf8'), RFC_PRIVATE_PEM)
  assert.equal(statSync(target).mode & 0o777, 0o400)
  assert.deepEqual(readdirSync(dir).sort(), ['link.pem', 'target.pem'])
})

test('an explicit identityFile ignores stateDir and creates no state', () => {
  const dir = tempDir('identity-explicit-state')
  const file = join(dir, 'external.pem')
  const stateDir = join(dir, 'state')
  writeFileSync(file, RFC_PRIVATE_PEM)

  loadIdentity({ identityFile: file, stateDir })

  assert.equal(existsSync(stateDir), false)
  assert.deepEqual(readdirSync(dir), ['external.pem'])
})

test('loadIdentity never replaces an invalid managed identity', () => {
  const dir = tempDir('identity-invalid')
  const file = join(dir, 'identity')
  const garbage = 'this is not a private key\n'
  writeFileSync(file, garbage)

  assert.throws(() => loadIdentity({ stateDir: dir }), /identity/i)

  assert.equal(readFileSync(file, 'utf8'), garbage)
  assert.deepEqual(readdirSync(dir), ['identity'])
})

test('loadIdentity never replaces a managed non-Ed25519 identity', () => {
  const dir = tempDir('identity-wrong-type')
  const file = join(dir, 'identity')
  const ecPem = ecPkcs8Pem()
  writeFileSync(file, ecPem)

  assert.throws(() => loadIdentity({ stateDir: dir }), /Ed25519/i)

  assert.equal(readFileSync(file, 'utf8'), ecPem)
  assert.deepEqual(readdirSync(dir), ['identity'])
})

test('loadIdentity refuses a symlinked managed identity', () => {
  const dir = tempDir('identity-managed-symlink')
  const target = join(dir, 'target.pem')
  const file = join(dir, 'identity')
  writeFileSync(target, RFC_PRIVATE_PEM)
  symlinkSync(target, file)

  assert.throws(() => loadIdentity({ stateDir: dir }), /symbolic link/i)

  assert.equal(lstatSync(file).isSymbolicLink(), true)
  assert.equal(readFileSync(target, 'utf8'), RFC_PRIVATE_PEM)
})

test('fingerprint accepts only canonical Ed25519 SPKI', () => {
  assert.equal(fingerprint(RFC_PUBLIC_KEY), RFC_FINGERPRINT)

  const valid = newPublicKey()
  const validDer = Buffer.from(valid, 'base64')
  const rsaDer = generateKeyPairSync('rsa', { modulusLength: 1024 })
    .publicKey.export({ type: 'spki', format: 'der' })

  const rejected: Array<{ name: string; value: string; expected: RegExp }> = [
    { name: 'empty', value: '', expected: /canonical|invalid|required/i },
    { name: 'whitespace', value: ` ${RFC_PUBLIC_KEY}`, expected: /canonical|invalid/i },
    { name: 'PEM', value: RFC_PRIVATE_PEM, expected: /canonical|invalid/i },
    { name: 'trailing newline', value: `${RFC_PUBLIC_KEY}\n`, expected: /canonical|invalid/i },
    { name: 'missing padding', value: RFC_PUBLIC_KEY.slice(0, -1), expected: /canonical|invalid/i },
    {
      name: 'non-zero trailing bits',
      value: RFC_PUBLIC_KEY.replace(/o=$/, 'p='),
      expected: /canonical|invalid/i,
    },
    { name: 'base64url', value: RFC_PUBLIC_KEY.replace(/\//g, '_'), expected: /canonical|invalid/i },
    {
      name: 'trailing DER byte',
      value: Buffer.concat([validDer, Buffer.from([0])]).toString('base64'),
      expected: /canonical|invalid|Ed25519/i,
    },
    { name: 'RSA SPKI', value: rsaDer.toString('base64'), expected: /Ed25519/i },
  ]

  for (const { name, value, expected } of rejected) {
    assert.throws(() => fingerprint(value), expected, name)
  }

  assert.equal(fingerprint(valid).startsWith('SHA256:'), true)
  assert.throws(() => fingerprint(null as unknown as string), /canonical|invalid|required|string/i)
})

test('loadIdentity defaults to the XDG state directory', () => {
  const base = tempDir('identity-xdg')
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = base
  try {
    assert.equal(defaultStateDir(), join(base, 'dsh-reverse-agent'))
    const identity = loadIdentity()
    assert.equal(existsSync(join(base, 'dsh-reverse-agent', 'identity')), true)
    assert.equal(loadIdentity().fingerprint, identity.fingerprint)
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
  }
})

test('concurrent first runs share one managed identity', async () => {
  const dir = tempDir('identity-race')
  const moduleUrl = new URL('../packages/protocol/src/identity.ts', import.meta.url).href
  const script = `import { loadIdentity } from ${JSON.stringify(moduleUrl)}
try {
  process.stdout.write(loadIdentity({ stateDir: process.argv[1] }).fingerprint)
} catch (error) {
  console.error(error)
  process.exit(1)
}`
  const runs = await Promise.all(
    Array.from({ length: 6 }, () => runNode(['--input-type=module', '-e', script, dir])),
  )

  for (const run of runs) {
    assert.equal(run.code, 0, run.stderr)
    assert.equal(run.stdout.length > 0, true, run.stderr)
  }
  const fingerprints = new Set(runs.map((run) => run.stdout))
  assert.equal(fingerprints.size, 1)

  const identity = loadIdentity({ stateDir: dir })
  assert.equal(fingerprints.has(identity.fingerprint), true)
  assert.equal(readFileSync(join(dir, 'identity'), 'utf8').startsWith('-----BEGIN PRIVATE KEY-----'), true)
  assert.deepEqual(readdirSync(dir), ['identity'])
})

// ---------------------------------------------------------------------------
// Trust store
// ---------------------------------------------------------------------------

test('a new trust store is empty and offline', () => {
  const dir = tempDir('store-empty')
  const store = new TrustStore(dir)

  assert.deepEqual(store.list(), [])
  assert.equal(store.status(fakeFingerprint()), undefined)
  assert.equal(existsSync(join(dir, 'trust.json')), false)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
})

test('observe records pending devices, refreshes timestamps and names', () => {
  const dir = tempDir('store-observe')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const publicKey = newPublicKey()
    const fp = fingerprint(publicKey)

    assert.equal(store.observe(publicKey, 'Alice'), 'pending')
    assert.equal(store.status(fp), 'pending')
    assert.deepEqual(store.list(), [
      {
        fingerprint: fp,
        status: 'pending',
        lastDisplayName: 'Alice',
        online: false,
        firstSeenAt: 1_000,
        lastSeenAt: 1_000,
      },
    ])

    mock.timers.setTime(3_000)
    assert.equal(store.observe(publicKey, 'Alice 2'), 'pending')
    assert.deepEqual(store.list(), [
      {
        fingerprint: fp,
        status: 'pending',
        lastDisplayName: 'Alice 2',
        online: false,
        firstSeenAt: 1_000,
        lastSeenAt: 3_000,
      },
    ])
    assert.equal(store.list().length, 1)
    assert.equal(statSync(join(dir, 'trust.json')).mode & 0o777, 0o600)
    assert.equal(readdirSync(dir).filter((name) => name.includes('.tmp')).length, 0)
  })
})

test('display names cannot spoof with control or format characters', () => {
  const dir = tempDir('store-display-name')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const publicKey = newPublicKey()
    const fp = fingerprint(publicKey)

    store.observe(publicKey, 'Alice\u0000\n\u001b[31m\u202Eevil\u2066')
    const sanitized = onlyDevice(store).lastDisplayName
    assert.equal(sanitized, 'Alice[31mevil')
    assert.doesNotMatch(sanitized, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)

    store.observe(publicKey, '\u202Egnp.exe')
    assert.equal(onlyDevice(store).lastDisplayName, 'gnp.exe')

    store.observe(publicKey, '\u0000\u200B\u202E')
    assert.equal(onlyDevice(store).lastDisplayName, 'gnp.exe')

    const other = newPublicKey()
    const otherFp = fingerprint(other)
    store.observe(other, '\u0000\u2028\u202E')
    const otherDevice = deviceFor(store, otherFp)
    assert.ok(otherDevice)
    assert.equal(otherDevice.lastDisplayName, 'Unknown device')
  })
})

test('observe rejects an invalid public key without recording anything', () => {
  const dir = tempDir('store-bad-key')
  const store = new TrustStore(dir)

  assert.throws(() => store.observe('not a public key', 'Eve'), /canonical|invalid|Ed25519/i)

  assert.deepEqual(store.list(), [])
  assert.equal(store.status(fakeFingerprint()), undefined)
  assert.equal(existsSync(join(dir, 'trust.json')), false)
})

test('trust moves only a pending device and survives a reload', () => {
  const dir = tempDir('store-trust')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const publicKey = newPublicKey()
    const fp = fingerprint(publicKey)
    store.observe(publicKey, 'Alice')

    store.decide(fp, 'trust')

    assert.equal(store.status(fp), 'trusted')
    assert.deepEqual(onlyDevice(store), {
      fingerprint: fp,
      status: 'trusted',
      lastDisplayName: 'Alice',
      online: false,
      firstSeenAt: 1_000,
      lastSeenAt: 1_000,
    })
    assert.throws(() => store.decide(fp, 'trust'), /invalid transition/i)

    const reloaded = new TrustStore(dir)
    assert.equal(reloaded.status(fp), 'trusted')
    assert.deepEqual(reloaded.list(), store.list())
  })
})

test('block works from pending and trusted, unblock deletes blocked', () => {
  const dir = tempDir('store-block')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const pendingKey = newPublicKey()
    const pendingFp = fingerprint(pendingKey)
    store.observe(pendingKey, 'Pending')

    store.decide(pendingFp, 'block')
    assert.equal(store.status(pendingFp), 'blocked')

    mock.timers.setTime(2_000)
    assert.equal(store.observe(pendingKey, 'Pending renamed'), 'blocked')
    const blocked = deviceFor(store, pendingFp)
    assert.ok(blocked)
    assert.equal(blocked.lastDisplayName, 'Pending renamed')
    assert.equal(blocked.lastSeenAt, 2_000)

    store.decide(pendingFp, 'unblock')
    assert.equal(store.status(pendingFp), undefined)
    assert.deepEqual(store.list(), [])

    mock.timers.setTime(3_000)
    assert.equal(store.observe(pendingKey, 'Pending again'), 'pending')
    const fresh = deviceFor(store, pendingFp)
    assert.ok(fresh)
    assert.equal(fresh.firstSeenAt, 3_000)

    const trustedKey = newPublicKey()
    const trustedFp = fingerprint(trustedKey)
    store.observe(trustedKey, 'Trusted')
    store.decide(trustedFp, 'trust')
    store.decide(trustedFp, 'block')
    assert.equal(store.status(trustedFp), 'blocked')
    store.decide(trustedFp, 'unblock')
    assert.equal(store.status(trustedFp), undefined)
  })
})

test('ignore deletes pending and revoke deletes trusted', () => {
  const dir = tempDir('store-delete')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const pendingKey = newPublicKey()
    const pendingFp = fingerprint(pendingKey)
    const trustedKey = newPublicKey()
    const trustedFp = fingerprint(trustedKey)

    store.observe(pendingKey, 'Pending')
    store.decide(pendingFp, 'ignore')
    assert.equal(store.status(pendingFp), undefined)

    store.observe(trustedKey, 'Trusted')
    store.decide(trustedFp, 'trust')
    store.decide(trustedFp, 'revoke')
    assert.equal(store.status(trustedFp), undefined)
    assert.deepEqual(store.list(), [])

    mock.timers.setTime(2_000)
    assert.equal(store.observe(trustedKey, 'Trusted again'), 'pending')
    assert.deepEqual(store.list(), [
      {
        fingerprint: trustedFp,
        status: 'pending',
        lastDisplayName: 'Trusted again',
        online: false,
        firstSeenAt: 2_000,
        lastSeenAt: 2_000,
      },
    ])

    const reloaded = new TrustStore(dir)
    assert.equal(reloaded.status(trustedFp), 'pending')
  })
})

test('decide throws invalid transitions and leaves the store unchanged', () => {
  const dir = tempDir('store-invalid-transition')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const pendingKey = newPublicKey()
    const pendingFp = fingerprint(pendingKey)
    const trustedKey = newPublicKey()
    const trustedFp = fingerprint(trustedKey)
    const blockedKey = newPublicKey()
    const blockedFp = fingerprint(blockedKey)
    store.observe(pendingKey, 'Pending')
    store.observe(trustedKey, 'Trusted')
    store.decide(trustedFp, 'trust')
    store.observe(blockedKey, 'Blocked')
    store.decide(blockedFp, 'block')

    const before = store.list()
    const file = join(dir, 'trust.json')
    const beforeFile = readFileSync(file)

    assert.throws(() => store.decide(pendingFp, 'revoke'), /invalid transition/i)
    assert.throws(() => store.decide(pendingFp, 'unblock'), /invalid transition/i)
    assert.throws(() => store.decide(trustedFp, 'ignore'), /invalid transition/i)
    assert.throws(() => store.decide(trustedFp, 'trust'), /invalid transition/i)
    assert.throws(() => store.decide(blockedFp, 'trust'), /invalid transition/i)
    assert.throws(() => store.decide(blockedFp, 'block'), /invalid transition/i)
    assert.throws(() => store.decide(fakeFingerprint(), 'trust'), /invalid transition/i)
    assert.throws(() => store.decide(pendingFp, 'destroy' as Decision), /invalid decision/i)

    assert.deepEqual(store.list(), before)
    assert.deepEqual(readFileSync(file), beforeFile)
  })
})

test('connected updates lastConnectedAt only for trusted devices', () => {
  const dir = tempDir('store-connected')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const trustedKey = newPublicKey()
    const trustedFp = fingerprint(trustedKey)
    const pendingKey = newPublicKey()
    const pendingFp = fingerprint(pendingKey)
    const blockedKey = newPublicKey()
    const blockedFp = fingerprint(blockedKey)
    store.observe(trustedKey, 'Trusted')
    store.decide(trustedFp, 'trust')
    store.observe(pendingKey, 'Pending')
    store.observe(blockedKey, 'Blocked')
    store.decide(blockedFp, 'block')

    store.connected(trustedFp)
    store.connected(trustedFp)
    mock.timers.setTime(2_000)
    store.connected(pendingFp)
    store.connected(blockedFp)
    store.connected(fakeFingerprint())
    store.connected(trustedFp)

    const trusted = deviceFor(store, trustedFp)
    assert.ok(trusted)
    assert.equal(trusted.lastConnectedAt, 2_000)
    assert.equal(trusted.lastSeenAt, 1_000)
    const pending = deviceFor(store, pendingFp)
    assert.ok(pending)
    assert.equal('lastConnectedAt' in pending, false)
    const blocked = deviceFor(store, blockedFp)
    assert.ok(blocked)
    assert.equal('lastConnectedAt' in blocked, false)

    const reloaded = new TrustStore(dir)
    assert.deepEqual(reloaded.list(), store.list())
    const reloadedTrusted = deviceFor(reloaded, trustedFp)
    assert.ok(reloadedTrusted)
    assert.equal(reloadedTrusted.lastConnectedAt, 2_000)
  })
})

test('pending devices expire after seven days while trusted and blocked do not', () => {
  const dir = tempDir('store-expiry')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const pendingKey = newPublicKey()
    const pendingFp = fingerprint(pendingKey)
    const trustedKey = newPublicKey()
    const trustedFp = fingerprint(trustedKey)
    const blockedKey = newPublicKey()
    const blockedFp = fingerprint(blockedKey)
    store.observe(pendingKey, 'Pending')
    store.observe(trustedKey, 'Trusted')
    store.decide(trustedFp, 'trust')
    store.connected(trustedFp)
    store.observe(blockedKey, 'Blocked')
    store.decide(blockedFp, 'block')

    mock.timers.setTime(1_000 + 7 * DAY - 1)
    assert.equal(store.status(pendingFp), 'pending')

    mock.timers.setTime(1_000 + 7 * DAY)
    assert.equal(store.status(pendingFp), undefined)
    assert.equal(deviceFor(store, pendingFp), undefined)
    assert.equal(store.status(trustedFp), 'trusted')
    assert.equal(store.status(blockedFp), 'blocked')

    mock.timers.setTime(1_000 + 30 * DAY)
    const reloaded = new TrustStore(dir)
    assert.equal(reloaded.status(pendingFp), undefined)
    assert.equal(reloaded.status(trustedFp), 'trusted')
    assert.equal(reloaded.status(blockedFp), 'blocked')
    assert.equal(deviceFor(reloaded, trustedFp)?.lastConnectedAt, 1_000)

    assert.equal(reloaded.observe(pendingKey, 'Pending again'), 'pending')
    const fresh = deviceFor(reloaded, pendingFp)
    assert.ok(fresh)
    assert.equal(fresh.firstSeenAt, 1_000 + 30 * DAY)
    assert.equal(new TrustStore(dir).status(pendingFp), 'pending')
  })
})

test('the pending list is capped at 100 without evicting trusted or blocked', () => {
  const dir = tempDir('store-cap')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const keys = Array.from({ length: 101 }, () => newPublicKey())
    const fps = keys.map((publicKey) => fingerprint(publicKey))

    const trustedKey = newPublicKey()
    const trustedFp = fingerprint(trustedKey)
    const blockedKey = newPublicKey()
    const blockedFp = fingerprint(blockedKey)
    mock.timers.setTime(500)
    store.observe(trustedKey, 'Trusted')
    store.decide(trustedFp, 'trust')
    store.observe(blockedKey, 'Blocked')
    store.decide(blockedFp, 'block')

    for (let index = 0; index < 100; index += 1) {
      mock.timers.setTime(1_000 + index)
      assert.equal(store.observe(keys[index]!, `Pending ${index}`), 'pending')
    }
    assert.equal(store.list().filter((device) => device.status === 'pending').length, 100)

    mock.timers.setTime(3_000)
    assert.equal(store.observe(keys[100]!, 'Newest'), 'pending')

    const listed = store.list()
    assert.equal(listed.length, 102)
    assert.equal(listed.filter((device) => device.status === 'pending').length, 100)
    assert.equal(store.status(fps[0]!), undefined)
    assert.equal(store.status(fps[1]!), 'pending')
    assert.equal(store.status(fps[99]!), 'pending')
    assert.equal(store.status(fps[100]!), 'pending')
    assert.equal(store.status(trustedFp), 'trusted')
    assert.equal(store.status(blockedFp), 'blocked')

    const reloaded = new TrustStore(dir)
    assert.equal(reloaded.list().length, 102)
    assert.equal(reloaded.status(fps[0]!), undefined)
    assert.equal(reloaded.status(trustedFp), 'trusted')
    assert.equal(reloaded.status(blockedFp), 'blocked')
  })
})

test('corrupt trust data fails closed without rewriting the file', () => {
  const deviceKey = newPublicKey()
  const deviceFp = fingerprint(deviceKey)
  const entry = (overrides: Record<string, unknown> = {}) => ({
    fingerprint: deviceFp,
    publicKey: deviceKey,
    status: 'pending',
    lastDisplayName: 'Device',
    firstSeenAt: 1_000,
    lastSeenAt: 1_000,
    ...overrides,
  })
  const duplicate = entry()
  const cases: Array<{ name: string; content: string }> = [
    { name: 'invalid JSON', content: '{"version":1,' },
    { name: 'empty file', content: '' },
    { name: 'top-level array', content: '[]' },
    { name: 'wrong version', content: JSON.stringify({ version: 2, devices: [] }) },
    { name: 'missing devices', content: JSON.stringify({ version: 1 }) },
    { name: 'devices not an array', content: JSON.stringify({ version: 1, devices: {} }) },
    { name: 'bad status', content: JSON.stringify({ version: 1, devices: [entry({ status: 'admin' })] }) },
    {
      name: 'bad fingerprint',
      content: JSON.stringify({ version: 1, devices: [entry({ fingerprint: 'SHA256:short' })] }),
    },
    {
      name: 'missing public key',
      content: JSON.stringify({ version: 1, devices: [entry({ publicKey: undefined })] }),
    },
    {
      name: 'invalid public key',
      content: JSON.stringify({ version: 1, devices: [entry({ publicKey: 'not-a-key' })] }),
    },
    {
      name: 'fingerprint mismatch',
      content: JSON.stringify({ version: 1, devices: [entry({ fingerprint: fakeFingerprint() })] }),
    },
    { name: 'negative timestamp', content: JSON.stringify({ version: 1, devices: [entry({ firstSeenAt: -1 })] }) },
    {
      name: 'lastSeen before firstSeen',
      content: JSON.stringify({ version: 1, devices: [entry({ lastSeenAt: 999 })] }),
    },
    {
      name: 'non-string name',
      content: JSON.stringify({ version: 1, devices: [entry({ lastDisplayName: 7 })] }),
    },
    {
      name: 'duplicate fingerprint',
      content: JSON.stringify({ version: 1, devices: [duplicate, duplicate] }),
    },
  ]

  for (const { name, content } of cases) {
    const dir = tempDir(`store-corrupt-${name.replace(/\W+/g, '-')}`)
    const file = join(dir, 'trust.json')
    writeFileSync(file, content)
    assert.throws(() => new TrustStore(dir), /corrupt/i, name)
    assert.equal(readFileSync(file, 'utf8'), content, name)
  }
})

test('the persisted public key is checked against its fingerprint and hidden from list()', () => {
  const dir = tempDir('store-public-key')
  const publicKey = newPublicKey()
  const fp = fingerprint(publicKey)
  const store = new TrustStore(dir)
  store.observe(publicKey, 'Alice')

  const file = join(dir, 'trust.json')
  const payload = JSON.parse(readFileSync(file, 'utf8')) as {
    devices: Array<Record<string, unknown>>
  }
  const stored = payload.devices[0]
  assert.ok(stored)
  assert.equal(stored.publicKey, publicKey)
  assert.equal(stored.fingerprint, fp)
  assert.equal('publicKey' in onlyDevice(store), false)

  stored.publicKey = newPublicKey()
  writeFileSync(file, JSON.stringify(payload))
  const tampered = readFileSync(file, 'utf8')
  assert.throws(() => new TrustStore(dir), /corrupt/i)
  assert.equal(readFileSync(file, 'utf8'), tampered)
})

test('persistence is atomic, private and round-trips every field', () => {
  const dir = tempDir('store-roundtrip')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const trustedKey = newPublicKey()
    const trustedFp = fingerprint(trustedKey)
    const pendingKey = newPublicKey()
    const pendingFp = fingerprint(pendingKey)
    const blockedKey = newPublicKey()
    const blockedFp = fingerprint(blockedKey)

    store.observe(trustedKey, 'Trusted')
    store.decide(trustedFp, 'trust')
    mock.timers.setTime(2_000)
    store.connected(trustedFp)
    mock.timers.setTime(3_000)
    store.observe(pendingKey, 'Pending')
    mock.timers.setTime(4_000)
    store.observe(blockedKey, 'Blocked')
    store.decide(blockedFp, 'block')
    mock.timers.setTime(5_000)
    store.observe(trustedKey, 'Trusted renamed')

    const file = join(dir, 'trust.json')
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.deepEqual(readdirSync(dir), ['trust.json'])
    const payload = JSON.parse(readFileSync(file, 'utf8')) as {
      devices: Array<Record<string, unknown>>
    }
    const storedTrusted = payload.devices.find((device) => device.fingerprint === trustedFp)
    assert.ok(storedTrusted)
    assert.equal(storedTrusted.publicKey, trustedKey)
    assert.equal(storedTrusted.lastConnectedAt, 2_000)

    const expected = store.list()
    assert.equal(deviceFor(store, trustedFp)?.lastConnectedAt, 2_000)
    assert.equal('publicKey' in expected[0]!, false)

    const reloaded = new TrustStore(dir)
    assert.deepEqual(reloaded.list(), expected)
    assert.equal(reloaded.status(trustedFp), 'trusted')
    assert.equal(reloaded.status(pendingFp), 'pending')
    assert.equal(reloaded.status(blockedFp), 'blocked')
  })
})

test('a failed persist leaves memory and disk unchanged', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root bypasses directory mode bits')
    return
  }
  const dir = tempDir('store-readonly')
  withFakeTime(1_000, () => {
    const store = new TrustStore(dir)
    const publicKey = newPublicKey()
    const fp = fingerprint(publicKey)
    store.observe(publicKey, 'Alice')
    const file = join(dir, 'trust.json')
    const before = readFileSync(file)

    chmodSync(dir, 0o500)
    try {
      assert.throws(() => store.decide(fp, 'trust'), /EACCES|permission/i)
      assert.equal(store.status(fp), 'pending')
      assert.deepEqual(readFileSync(file), before)
      assert.equal(readdirSync(dir).filter((name) => name.includes('.tmp')).length, 0)
    } finally {
      chmodSync(dir, 0o700)
    }

    store.decide(fp, 'trust')
    assert.equal(store.status(fp), 'trusted')
  })
})

test('malformed fingerprints are rejected by mutations and hidden by queries', () => {
  const dir = tempDir('store-fingerprint')
  const store = new TrustStore(dir)

  assert.equal(store.status('garbage'), undefined)
  assert.throws(() => store.connected('garbage'), /fingerprint/i)
  assert.throws(() => store.decide('garbage', 'trust'), /fingerprint/i)
  assert.throws(() => new TrustStore(''), /stateDir|directory/i)
})

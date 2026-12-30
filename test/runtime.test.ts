// Tests for the reverse agent's configuration and runtime contract.
// The built CLI lives in packages/agent/dist; these tests import the sources directly through Node's type stripping.
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Duplex } from 'node:stream'
import { describe, it, type TestContext } from 'node:test'
import { loadConfig, type AgentConfig } from '../packages/agent/src/config.ts'
import { checkRuntime, daemonArtifactPath, serveDaemon } from '../packages/agent/src/runtime.ts'

const SUPPORTED_ENGINE = '^24.22.3 || >=26.13.1'
const BASE_PATH = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'
const fingerprint = (seed: string): string =>
  `SHA256:${createHash('sha256').update(seed).digest('base64').replace(/=+$/, '')}`

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-reverse-agent-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

/** Replace process environment values for one test and restore them afterwards. */
function useEnv(t: TestContext, values: Record<string, string | undefined>): void {
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

/** Collect console warnings for one test. */
function captureWarnings(t: TestContext): string[] {
  const warnings: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
  t.after(() => { console.warn = original })
  return warnings
}

async function writeFixture(file: string, source: string, mode = 0o644): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, source, { mode })
  return file
}

async function fakeRipgrep(directory: string, name = 'rg'): Promise<string> {
  return writeFixture(path.join(directory, name), '#!/usr/bin/env node\n'
    + "if (process.argv[2] === '--version') { process.stdout.write('ripgrep 14.1.1 (fake)\\n'); process.exit(0) }\n"
    + 'process.exit(2)\n', 0o755)
}

function pathWith(...directories: string[]): string {
  return [...directories, BASE_PATH].join(path.delimiter)
}

async function writeYamlConfig(directory: string, text: string, name = 'config.yaml'): Promise<string> {
  return writeFixture(path.join(directory, name), text)
}

function minimalYaml(extra = ''): string {
  return `server: wss://example.test/reverse-host\ntrustedFingerprints:\n  - "${fingerprint('server')}"\n${extra}`
}

function agentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    server: 'wss://example.test/reverse-host',
    trustedFingerprints: [fingerprint('server')],
    displayName: 'test-agent',
    cwd: process.cwd(),
    stateDir: path.join(process.cwd(), '.state'),
    reconnect: { enabled: true, initialDelay: 1000, maxDelay: 30000 },
    logLevel: 'info',
    ...overrides,
  }
}

describe('loadConfig', () => {
  it('loads the default XDG config path and XDG state directory', async (t) => {
    const root = await tempRoot(t)
    const home = path.join(root, 'home')
    const xdgConfig = path.join(root, 'xdg-config')
    const xdgState = path.join(root, 'xdg-state')
    const bin = path.join(root, 'bin')
    const cwd = path.join(root, 'work')
    await mkdir(cwd, { recursive: true })
    await fakeRipgrep(bin)
    useEnv(t, {
      HOME: home, XDG_CONFIG_HOME: xdgConfig, XDG_STATE_HOME: xdgState, PATH: pathWith(bin),
    })
    await writeYamlConfig(path.join(xdgConfig, 'dsh-reverse-agent'), minimalYaml(`cwd: ${cwd}\n`))

    const config = await loadConfig([])

    assert.equal(config.server, 'wss://example.test/reverse-host')
    assert.deepEqual(config.trustedFingerprints, [fingerprint('server')])
    assert.equal(config.displayName, hostname())
    assert.equal(config.cwd, cwd)
    assert.equal(config.identityFile, undefined)
    assert.equal(config.stateDir, path.join(xdgState, 'dsh-reverse-agent'))
    assert.equal(config.ripgrep, path.join(bin, 'rg'))
    assert.deepEqual(config.reconnect, { enabled: true, initialDelay: 1000, maxDelay: 30000 })
    assert.equal(config.logLevel, 'info')
  })

  it('defaults cwd to process.cwd()', async (t) => {
    const root = await tempRoot(t)
    const xdgConfig = path.join(root, 'xdg-config')
    useEnv(t, { HOME: path.join(root, 'home'), XDG_CONFIG_HOME: xdgConfig, XDG_STATE_HOME: path.join(root, 'state'), PATH: path.join(root, 'empty-bin') })
    captureWarnings(t)
    await writeYamlConfig(path.join(xdgConfig, 'dsh-reverse-agent'), minimalYaml())

    const config = await loadConfig([])

    assert.equal(config.cwd, process.cwd())
  })

  it('applies CLI options over YAML over defaults, and replaces the YAML fingerprints', async (t) => {
    const root = await tempRoot(t)
    const xdgConfig = path.join(root, 'xdg-config')
    const bin = path.join(root, 'bin')
    const yamlCwd = path.join(root, 'yaml-cwd')
    const cliCwd = path.join(root, 'cli-cwd')
    const cliState = path.join(root, 'cli-state')
    await mkdir(yamlCwd, { recursive: true })
    await mkdir(cliCwd, { recursive: true })
    const rg = await fakeRipgrep(bin)
    useEnv(t, {
      HOME: path.join(root, 'home'), XDG_CONFIG_HOME: xdgConfig, XDG_STATE_HOME: path.join(root, 'state'), PATH: pathWith(bin),
    })
    await writeYamlConfig(path.join(xdgConfig, 'dsh-reverse-agent'), `server: wss://yaml.test/reverse-host
trustedFingerprints:
  - ${fingerprint('yaml')}
displayName: yaml-name
cwd: ${yamlCwd}
stateDir: ${path.join(root, 'yaml-state')}
logLevel: warn
reconnect:
  enabled: true
  initialDelay: 500
  maxDelay: 5000
`)

    const config = await loadConfig([
      '--server', 'wss://cli.test/reverse-host',
      '--trusted-fingerprint', fingerprint('cli-one'),
      '--trusted-fingerprint', fingerprint('cli-two'),
      '--display-name', 'cli-name',
      '--cwd', cliCwd,
      '--state-dir', cliState,
      '--ripgrep', rg,
      '--no-reconnect',
      '--reconnect-initial-delay', '250',
      '--reconnect-max-delay', '1500',
      '--log-level', 'debug',
    ])

    assert.equal(config.server, 'wss://cli.test/reverse-host')
    assert.deepEqual(config.trustedFingerprints, [fingerprint('cli-one'), fingerprint('cli-two')])
    assert.equal(config.displayName, 'cli-name')
    assert.equal(config.cwd, cliCwd)
    assert.equal(config.stateDir, cliState)
    assert.equal(config.ripgrep, rg)
    assert.deepEqual(config.reconnect, { enabled: false, initialDelay: 250, maxDelay: 1500 })
    assert.equal(config.logLevel, 'debug')
  })

  it('resolves YAML relative paths against the parent of a symlinked config', async (t) => {
    const root = await tempRoot(t)
    const real = path.join(root, 'real')
    const link = path.join(root, 'link')
    await mkdir(real, { recursive: true })
    await mkdir(link, { recursive: true })
    await mkdir(path.join(link, 'state'), { recursive: true })
    await mkdir(path.join(link, 'bin'), { recursive: true })
    const identity = await writeFixture(path.join(link, 'id.key'), 'PRIVATE KEY\n')
    const rg = await fakeRipgrep(path.join(link, 'bin'))
    await writeYamlConfig(real, `server: wss://example.test/reverse-host
trustedFingerprints:
  - ${fingerprint('server')}
identityFile: id.key
stateDir: state
ripgrep: bin/rg
`)
    await symlink(path.join(real, 'config.yaml'), path.join(link, 'config.yaml'))
    useEnv(t, { HOME: path.join(root, 'home'), PATH: pathWith(path.join(link, 'bin')) })

    const config = await loadConfig(['-c', path.join(link, 'config.yaml')])

    assert.equal(config.identityFile, identity)
    assert.equal(config.stateDir, path.join(link, 'state'))
    assert.equal(config.ripgrep, rg)
  })

  it('loads an explicit config without HOME and skips local state for an explicit identity', async (t) => {
    const root = await tempRoot(t)
    const bin = path.join(root, 'bin')
    await fakeRipgrep(bin)
    const identity = await writeFixture(path.join(root, 'id.key'), 'PRIVATE KEY\n')
    const cwd = path.join(root, 'work')
    await mkdir(cwd, { recursive: true })
    const configFile = await writeYamlConfig(root, `server: wss://example.test/reverse-host
trustedFingerprints:
  - ${fingerprint('server')}
identityFile: ${identity}
cwd: ${cwd}
`)
    useEnv(t, { HOME: undefined, XDG_CONFIG_HOME: undefined, XDG_STATE_HOME: undefined, PATH: pathWith(bin) })

    const config = await loadConfig(['--config', configFile])

    assert.equal(config.identityFile, identity)
    assert.equal(config.stateDir, undefined)
  })

  it('requires a state directory when no explicit identity is configured', async (t) => {
    const root = await tempRoot(t)
    const configFile = await writeYamlConfig(root, minimalYaml(`cwd: ${root}\n`))
    useEnv(t, { HOME: undefined, XDG_CONFIG_HOME: undefined, XDG_STATE_HOME: undefined, PATH: path.join(root, 'empty') })
    captureWarnings(t)

    await assert.rejects(loadConfig(['--config', configFile]), /stateDir/)
  })

  it('requires server credentials in the configuration', async (t) => {
    const root = await tempRoot(t)
    useEnv(t, { HOME: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'config'), XDG_STATE_HOME: path.join(root, 'state'), PATH: path.join(root, 'empty') })
    captureWarnings(t)

    await assert.rejects(loadConfig([]), /server is required/)
  })

  it('rejects a missing explicit config file but ignores a missing default config', async (t) => {
    const root = await tempRoot(t)
    useEnv(t, { HOME: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'config'), XDG_STATE_HOME: path.join(root, 'state'), PATH: path.join(root, 'empty') })
    captureWarnings(t)

    await assert.rejects(loadConfig(['-c', path.join(root, 'absent.yaml')]), /cannot read config file/)
    await assert.rejects(loadConfig([]), /server is required/)
  })

  it('rejects unknown YAML keys and wrong value types', async (t) => {
    const root = await tempRoot(t)
    const configFile = await writeYamlConfig(root, `${minimalYaml()}cwd: ${root}\nbogus: true\n`)
    useEnv(t, { HOME: path.join(root, 'home'), PATH: path.join(root, 'empty') })
    captureWarnings(t)

    await assert.rejects(loadConfig(['-c', configFile]), /unknown key "bogus"/)

    const nested = await writeYamlConfig(root, `${minimalYaml()}
cwd: ${root}
reconnect:
  enabled: true
  surprise: 1
`, 'nested.yaml')
    await assert.rejects(loadConfig(['-c', nested]), /unknown key "reconnect\.surprise"/)

    const typed = await writeYamlConfig(root, `server: wss://example.test/reverse-host\ntrustedFingerprints: nope\ncwd: ${root}\n`, 'typed.yaml')
    await assert.rejects(loadConfig(['-c', typed]), /trustedFingerprints/)
  })

  it('validates server URLs and fingerprint encodings', async (t) => {
    const root = await tempRoot(t)
    useEnv(t, { HOME: path.join(root, 'home'), XDG_STATE_HOME: path.join(root, 'state'), PATH: path.join(root, 'empty') })
    captureWarnings(t)
    const write = async (yaml: string, name: string): Promise<string> => writeYamlConfig(root, yaml, name)

    await assert.rejects(loadConfig(['-c', await write('server: https://example.test/reverse-host\n'
      + `trustedFingerprints: ["${fingerprint('server')}"]\ncwd: ${root}\n`, 'http.yaml')]), /wss/)
    await assert.rejects(loadConfig(['-c', await write('server: wss://example.test/other\n'
      + `trustedFingerprints: ["${fingerprint('server')}"]\ncwd: ${root}\n`, 'path.yaml')]), /reverse-host/)
    await assert.rejects(loadConfig(['-c', await write(`
server: wss://example.test/reverse-host
trustedFingerprints: ['${fingerprint('server')}=']
cwd: ${root}
`, 'padded.yaml')]), /trustedFingerprints/)
    await assert.rejects(loadConfig(['-c', await write(`
server: wss://example.test/reverse-host
trustedFingerprints: ["SHA256:short"]
cwd: ${root}
`, 'short.yaml')]), /trustedFingerprints/)
    await assert.rejects(loadConfig(['-c', await write('server: wss://example.test/reverse-host\n'
      + 'trustedFingerprints: []\n'
      + `cwd: ${root}\n`, 'empty-fp.yaml')]), /at least one/)
  })

  it('validates reconnect delays and log levels', async (t) => {
    const root = await tempRoot(t)
    const base = `${minimalYaml()}cwd: ${root}\n`
    useEnv(t, { HOME: path.join(root, 'home'), XDG_STATE_HOME: path.join(root, 'state'), PATH: path.join(root, 'empty') })
    captureWarnings(t)

    const slow = await writeYamlConfig(root, `${base}reconnect:\n  initialDelay: 5000\n  maxDelay: 1000\n`, 'slow.yaml')
    await assert.rejects(loadConfig(['-c', slow]), /maxDelay/)
    const alert = await writeYamlConfig(root, `${base}logLevel: loud\n`, 'loud.yaml')
    await assert.rejects(loadConfig(['-c', alert]), /logLevel/)
    await assert.rejects(loadConfig(['-c', alert, '--log-level', 'loud']), /logLevel/)
    const valid = await writeYamlConfig(root, base, 'valid.yaml')
    await assert.rejects(loadConfig(['-c', valid, '--reconnect-initial-delay', '0']), /reconnect\.initialDelay/)
    await assert.rejects(loadConfig(['-c', valid, '--reconnect-max-delay', '2147483648']), /reconnect\.maxDelay/)
    const zero = await writeYamlConfig(root, `${base}reconnect:\n  initialDelay: 0\n`, 'zero.yaml')
    await assert.rejects(loadConfig(['-c', zero]), /reconnect\.initialDelay/)
    await assert.rejects(loadConfig(['--reconnect-initial-delay', 'soon']), /non-negative integer/)
    await assert.rejects(loadConfig(['--reconnect-max-delay', 'soon']), /non-negative integer/)
  })

  it('rejects unknown CLI options, missing values and positional arguments', async (t) => {
    await assert.rejects(loadConfig(['--nope']), /unknown option/)
    await assert.rejects(loadConfig(['--server']), /requires a value/)
    await assert.rejects(loadConfig(['positional']), /unexpected argument/)
    await assert.rejects(loadConfig(['--no-reconnect=1']), /does not take a value/)
  })

  it('validates the display name against the protocol rules', async (t) => {
    const root = await tempRoot(t)
    const configFile = await writeYamlConfig(root, `${minimalYaml()}cwd: ${root}\n`)
    useEnv(t, { HOME: path.join(root, 'home'), XDG_STATE_HOME: path.join(root, 'state'), PATH: path.join(root, 'empty') })
    captureWarnings(t)

    await assert.rejects(loadConfig(['-c', configFile, '--display-name', '']), /displayName/)
    await assert.rejects(loadConfig(['-c', configFile, '--display-name', 'x'.repeat(129)]), /displayName/)
    await assert.rejects(loadConfig(['-c', configFile, '--display-name', 'bad\u0001name']), /displayName/)
    const accepted = await loadConfig(['-c', configFile, '--display-name', 'x'.repeat(128)])
    assert.equal(accepted.displayName, 'x'.repeat(128))
  })

  it('resolves and probes an explicitly configured ripgrep', async (t) => {
    const root = await tempRoot(t)
    const bin = path.join(root, 'bin')
    const rg = await fakeRipgrep(bin)
    const configFile = await writeYamlConfig(root, `${minimalYaml()}cwd: ${root}\nripgrep: bin/rg\n`)
    useEnv(t, { HOME: path.join(root, 'home'), XDG_STATE_HOME: path.join(root, 'state'), PATH: pathWith(bin) })

    const config = await loadConfig(['-c', configFile])
    assert.equal(config.ripgrep, rg)

    const noisy = await writeFixture(path.join(root, 'noisy', 'rg'), '#!/usr/bin/env node\n'
      + 'process.stdout.write("ripgrep 14.1.1\\n" + "x".repeat(200000))\n', 0o755)
    assert.equal((await loadConfig(['-c', configFile, '--ripgrep', noisy])).ripgrep, noisy)

    const broken = await writeFixture(path.join(root, 'broken', 'rg'), '#!/usr/bin/env node\nprocess.stdout.write("nope\\n")\n', 0o755)
    await assert.rejects(loadConfig(['-c', configFile, '--ripgrep', broken]), /ripgrep/)

    await assert.rejects(loadConfig(['-c', configFile, '--ripgrep', path.join(root, 'absent-rg')]), /ripgrep/)
  })

  it('finds an optional ripgrep on PATH and warns when it is missing', async (t) => {
    const root = await tempRoot(t)
    const found = path.join(root, 'found')
    const empty = path.join(root, 'empty')
    await fakeRipgrep(found)
    await mkdir(empty, { recursive: true })
    const configFile = await writeYamlConfig(root, `${minimalYaml()}cwd: ${root}\n`)

    useEnv(t, { HOME: path.join(root, 'home'), XDG_STATE_HOME: path.join(root, 'state'), PATH: empty })
    process.env.PATH = pathWith(found)
    assert.equal((await loadConfig(['-c', configFile])).ripgrep, path.join(found, 'rg'))

    const warnings = captureWarnings(t)
    process.env.PATH = empty
    const config = await loadConfig(['-c', configFile])
    assert.equal(config.ripgrep, undefined)
    assert.ok(warnings.some(warning => /ripgrep/.test(warning)), `no ripgrep warning in ${JSON.stringify(warnings)}`)
  })

  it('rejects an explicit identity file that is not readable', async (t) => {
    const root = await tempRoot(t)
    const configFile = await writeYamlConfig(root, `${minimalYaml()}cwd: ${root}\nidentityFile: missing.key\n`)
    useEnv(t, { HOME: path.join(root, 'home'), XDG_STATE_HOME: path.join(root, 'state'), PATH: path.join(root, 'empty') })
    captureWarnings(t)

    await assert.rejects(loadConfig(['-c', configFile]), /identityFile/)
  })
})

describe('checkRuntime', () => {
  const daemonSource = (nodeRange: string, firstLine?: string): string => `${firstLine ?? `// dsh-exec-host-daemon ${JSON.stringify({
    version: '0.4.1-alpha.1', protocol: { major: 2, minor: 0 }, capabilities: [], node: nodeRange,
  })}`}\nimport 'node:process'\n`

  async function fixtures(t: TestContext, engine: string, daemonNode: string): Promise<{ packageJson: string; daemon: string }> {
    const root = await tempRoot(t)
    return {
      packageJson: await writeFixture(path.join(root, 'package.json'), JSON.stringify({ name: 'x', engines: { node: engine } })),
      daemon: await writeFixture(path.join(root, 'vendor', 'daemon.js'), daemonSource(daemonNode)),
    }
  }

  it('accepts a supported Node version and the bundled daemon header', async (t) => {
    const { packageJson, daemon } = await fixtures(t, SUPPORTED_ENGINE, SUPPORTED_ENGINE)
    checkRuntime({ nodeVersion: '24.22.3', packageJsonPath: packageJson, daemonPath: daemon })
    checkRuntime({ nodeVersion: '26.13.1', packageJsonPath: packageJson, daemonPath: daemon })
    checkRuntime({ nodeVersion: '27.0.0', packageJsonPath: packageJson, daemonPath: daemon })
  })

  it('reads the real packaged manifest by default', async (t) => {
    const root = await tempRoot(t)
    const daemon = await writeFixture(path.join(root, 'vendor', 'daemon.js'), daemonSource(SUPPORTED_ENGINE))
    checkRuntime({ daemonPath: daemon })
  })

  it('rejects unsupported Node versions with the required range', async (t) => {
    const { packageJson, daemon } = await fixtures(t, SUPPORTED_ENGINE, SUPPORTED_ENGINE)
    await assert.rejects(async () => checkRuntime({ nodeVersion: '24.22.2', packageJsonPath: packageJson, daemonPath: daemon }),
      /24\.22\.2/)
    await assert.rejects(async () => checkRuntime({ nodeVersion: '26.13.0', packageJsonPath: packageJson, daemonPath: daemon }),
      /26\.13\.0/)
  })

  it('rejects a daemon whose header requires another Node version', async (t) => {
    const { packageJson, daemon } = await fixtures(t, '>=20.0.0', '^24.22.3')
    await assert.rejects(async () => checkRuntime({ nodeVersion: '20.5.0', packageJsonPath: packageJson, daemonPath: daemon }),
      /bundled daemon/)
  })

  it('rejects a missing or malformed bundled daemon', async (t) => {
    const root = await tempRoot(t)
    const packageJson = await writeFixture(path.join(root, 'package.json'), JSON.stringify({ engines: { node: SUPPORTED_ENGINE } }))
    await assert.rejects(async () => checkRuntime({ packageJsonPath: packageJson, daemonPath: path.join(root, 'absent.js') }),
      /missing/)
    const malformed = await writeFixture(path.join(root, 'bad', 'daemon.js'), daemonSource(SUPPORTED_ENGINE, '#!/usr/bin/env node'))
    await assert.rejects(async () => checkRuntime({ packageJsonPath: packageJson, daemonPath: malformed }),
      /header/)
  })

  it('locates the daemon next to src/ and dist/', () => {
    assert.equal(daemonArtifactPath(), path.resolve(import.meta.dirname, '../packages/agent/vendor/daemon.js'))
  })

  it('bundles the official 0.4.1-alpha.1 daemon speaking execution-host protocol 2.0', () => {
    const firstLine = readFileSync(daemonArtifactPath(), 'utf8').split('\n', 1)[0] ?? ''
    const banner = JSON.parse(firstLine.replace(/^\/\/ dsh-exec-host-daemon /, '')) as {
      version: string
      protocol: { major: number; minor: number }
    }
    assert.equal(banner.version, '0.4.1-alpha.1')
    assert.deepEqual(banner.protocol, { major: 2, minor: 0 })
    checkRuntime({ daemonPath: daemonArtifactPath() })
  })
})

class Channel extends Duplex {
  readonly chunks: Buffer[] = []
  _read(): void {}
  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(Buffer.from(chunk))
    callback()
  }
  text(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }
}

async function waitForText(channel: Channel, needle: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const text = channel.text()
    if (text.includes(needle)) return text
    await delay(10)
  }
  throw new Error(`timed out waiting for ${JSON.stringify(needle)}; received ${JSON.stringify(channel.text())}`)
}

const FAKE_DAEMON = `#!/usr/bin/env node
const args = process.argv.slice(2)
const ripgrepAt = args.indexOf('--ripgrep')
if (args[0] !== 'serve' || args[1] !== '--stdio') {
  process.stderr.write('bad arguments: ' + JSON.stringify(args) + '\\n')
  process.exit(2)
}
process.stdout.write(JSON.stringify({
  type: 'meta', args, cwd: process.cwd(), pid: process.pid,
  ripgrep: ripgrepAt === -1 ? null : args[ripgrepAt + 1],
}) + '\\n')
process.stdin.resume()
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'stdin-end' }) + '\\n', () => process.exit(0))
})
`

async function fakeDaemon(t: TestContext, source = FAKE_DAEMON): Promise<string> {
  const root = await tempRoot(t)
  return writeFixture(path.join(root, 'vendor', 'daemon.js'), source, 0o644)
}

describe('serveDaemon', () => {
  it('starts the official daemon over stdio with the configured cwd and ripgrep', async (t) => {
    const daemon = await fakeDaemon(t)
    const rg = await fakeRipgrep(path.join(await tempRoot(t), 'bin'))
    const config = agentConfig({ ripgrep: rg, displayName: 'ignored-by-daemon' })
    const channel = new Channel()
    const controller = new AbortController()

    const running = serveDaemon(channel, config, 200, controller.signal, daemon)
    const meta = JSON.parse((await waitForText(channel, '"type":"meta"')).split('\n')[0]) as {
      args: string[]; cwd: string; ripgrep: string | null; pid: number
    }
    controller.abort()
    await running

    assert.deepEqual(meta.args, ['serve', '--stdio', '--ripgrep', rg])
    assert.equal(meta.cwd, config.cwd)
    assert.equal(meta.ripgrep, rg)
    await waitForText(channel, 'stdin-end', 1000)
  })

  it('omits --ripgrep when the config has none', async (t) => {
    const daemon = await fakeDaemon(t)
    const channel = new Channel()
    const controller = new AbortController()
    const config = agentConfig()

    const running = serveDaemon(channel, config, 200, controller.signal, daemon)
    const meta = JSON.parse((await waitForText(channel, '"type":"meta"')).split('\n')[0]) as { args: string[] }
    controller.abort()
    await running

    assert.deepEqual(meta.args, ['serve', '--stdio'])
  })

  it('closes the daemon gracefully on abort and installs no process signal handlers', async (t) => {
    const daemon = await fakeDaemon(t)
    const channel = new Channel()
    const controller = new AbortController()
    const before = {
      SIGTERM: process.listenerCount('SIGTERM'), SIGINT: process.listenerCount('SIGINT'), SIGHUP: process.listenerCount('SIGHUP'),
    }

    const running = serveDaemon(channel, agentConfig(), 500, controller.signal, daemon)
    await waitForText(channel, '"type":"meta"')
    controller.abort()
    await running

    await waitForText(channel, 'stdin-end', 1000)
    assert.deepEqual({
      SIGTERM: process.listenerCount('SIGTERM'), SIGINT: process.listenerCount('SIGINT'), SIGHUP: process.listenerCount('SIGHUP'),
    }, before)
  })

  it('ends the daemon when the remote side disconnects', async (t) => {
    const daemon = await fakeDaemon(t)
    const channel = new Channel()
    const controller = new AbortController()

    const running = serveDaemon(channel, agentConfig(), 500, controller.signal, daemon)
    const meta = JSON.parse((await waitForText(channel, '"type":"meta"')).split('\n')[0]) as { pid: number }
    channel.destroy()
    await running

    assert.ok(await isGone(meta.pid), `daemon ${meta.pid} still exists`)
  })

  it('escalates to SIGTERM when the daemon ignores its closed input', async (t) => {
    const source = `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: 'meta', pid: process.pid }) + '\\n')
process.stdin.resume()
process.stdin.on('end', () => {})
process.on('SIGTERM', () => {
  process.stdout.write(JSON.stringify({ type: 'sigterm' }) + '\\n', () => process.exit(0))
})
setInterval(() => {}, 1000)
`
    const daemon = await fakeDaemon(t, source)
    const channel = new Channel()
    const controller = new AbortController()

    const running = serveDaemon(channel, agentConfig(), 100, controller.signal, daemon)
    await waitForText(channel, '"type":"meta"')
    controller.abort()
    await running

    await waitForText(channel, '"type":"sigterm"', 1000)
  })

  it('escalates to SIGKILL and settles when the daemon ignores SIGTERM', async (t) => {
    const source = `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ type: 'meta', pid: process.pid }) + '\\n')
process.stdin.resume()
process.stdin.on('end', () => {})
process.on('SIGTERM', () => { process.stdout.write(JSON.stringify({ type: 'sigterm' }) + '\\n') })
setInterval(() => {}, 1000)
`
    const daemon = await fakeDaemon(t, source)
    const channel = new Channel()
    const controller = new AbortController()

    const running = serveDaemon(channel, agentConfig(), 100, controller.signal, daemon)
    const meta = JSON.parse((await waitForText(channel, '"type":"meta"')).split('\n')[0]) as { pid: number }
    const startedAt = Date.now()
    controller.abort()
    await running

    assert.ok(await isGone(meta.pid), `daemon ${meta.pid} still exists`)
    await waitForText(channel, '"type":"sigterm"', 1000)
    assert.ok(Date.now() - startedAt >= 150, 'SIGKILL must be bounded by the grace period')
  })

  it('rejects with the daemon stderr when it exits on its own', async (t) => {
    const source = `#!/usr/bin/env node
process.stderr.write('boom from daemon\\n')
process.exit(3)
`
    const daemon = await fakeDaemon(t, source)
    const channel = new Channel()

    await assert.rejects(serveDaemon(channel, agentConfig(), 200, new AbortController().signal, daemon),
      /code 3/)
    await assert.rejects(serveDaemon(channel, agentConfig(), 200, new AbortController().signal, daemon), /boom from daemon/)
  })

  it('does not start anything when the signal is already aborted', async (t) => {
    const daemon = await fakeDaemon(t)
    const channel = new Channel()
    const controller = new AbortController()
    controller.abort(new Error('already stopping'))

    await assert.rejects(serveDaemon(channel, agentConfig(), 200, controller.signal, daemon), /already stopping/)
    await delay(50)
    assert.equal(channel.chunks.length, 0)
  })

  it('rejects an invalid kill grace', async (t) => {
    const daemon = await fakeDaemon(t)
    const channel = new Channel()
    await assert.rejects(serveDaemon(channel, agentConfig(), -1, new AbortController().signal, daemon), /killGraceMs/)
    await assert.rejects(serveDaemon(channel, agentConfig(), 1.5, new AbortController().signal, daemon), /killGraceMs/)
  })
})

async function isGone(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await delay(20)
  }
  return false
}

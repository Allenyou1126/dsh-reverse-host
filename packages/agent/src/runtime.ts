/**
 * Reverse host agent runtime: verifies this process and its bundled execution daemon, and bridges one authenticated
 * peer stream to the official daemon (`vendor/daemon.js serve --stdio`).
 *
 * The daemon artifact sits next to the package root, so `../vendor/daemon.js` resolves the same from `src/` and
 * `dist/`. No process-level signal handlers are installed; only the spawned daemon is ever signalled.
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { AgentConfig } from './config.ts'

/** Optional inputs, so tests can validate without the packaged artifact. */
export interface RuntimeCheckOptions {
  /** Node.js version under test; defaults to this process. */
  nodeVersion?: string
  /** Agent manifest with `engines.node`; defaults to the packaged one. */
  packageJsonPath?: string
  /** Bundled daemon artifact; defaults to {@link daemonArtifactPath}. */
  daemonPath?: string
}

const DAEMON_BANNER = '// dsh-exec-host-daemon '
const DAEMON_RELATIVE_PATH = '../vendor/daemon.js'
const MANIFEST_RELATIVE_PATH = '../package.json'
const MAX_STDERR_BYTES = 64 * 1024

/** Absolute path of the daemon bundled beside the package sources and build output. */
export function daemonArtifactPath(): string {
  return fileURLToPath(new URL(DAEMON_RELATIVE_PATH, import.meta.url))
}

/**
 * Fail before connecting when this process cannot run the bundled daemon.
 * @throws when the Node version is unsupported, the manifest is unreadable, or the daemon artifact/header is missing
 */
export function checkRuntime(options: RuntimeCheckOptions = {}): void {
  const nodeVersion = options.nodeVersion ?? process.versions.node
  const manifestPath =
    options.packageJsonPath ?? fileURLToPath(new URL(MANIFEST_RELATIVE_PATH, import.meta.url))
  const engine = readEngine(manifestPath)
  if (!satisfies(nodeVersion, engine)) {
    throw new Error(`dsh-reverse-agent requires Node ${engine}; this process is Node ${nodeVersion}`)
  }
  const daemonPath = options.daemonPath ?? daemonArtifactPath()
  let source: string
  try {
    source = readFileSync(daemonPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`bundled daemon is missing at ${daemonPath}; reinstall @allenyou1126/dsh-reverse-agent`)
    }
    throw new Error(`cannot read bundled daemon at ${daemonPath}: ${(error as Error).message}`)
  }
  const header = parseDaemonHeader(source, daemonPath)
  if (!satisfies(nodeVersion, header.node)) {
    throw new Error(
      `bundled daemon at ${daemonPath} requires Node ${header.node}; this process is Node ${nodeVersion}`,
    )
  }
}

/**
 * Run one official daemon session: pipe `stream` to the daemon's stdio until the stream ends or `signal` aborts, then
 * stop the daemon with bounded escalation (close stdin, SIGTERM, SIGKILL) without touching the host process.
 * The caller owns `stream`; this function never closes it.
 * @param stream - authenticated peer duplex carrying the daemon protocol
 * @param config - resolved agent configuration (cwd and optional ripgrep are used)
 * @param killGraceMs - wait after each shutdown step before escalating, in milliseconds
 * @param signal - aborts the session and closes the daemon
 * @param daemonPath - daemon artifact override; defaults to the bundled artifact
 * @throws when the signal is already aborted, the daemon cannot start, or it exits while the peer is still connected
 */
export async function serveDaemon(
  stream: Duplex,
  config: AgentConfig,
  killGraceMs: number,
  signal: AbortSignal,
  daemonPath: string = daemonArtifactPath(),
): Promise<void> {
  if (!Number.isSafeInteger(killGraceMs) || killGraceMs < 0) {
    throw new RangeError('killGraceMs must be a non-negative integer')
  }
  if (signal.aborted) throw signal.reason ?? new Error('aborted')

  const argv = [daemonPath, 'serve', '--stdio']
  if (config.ripgrep !== undefined) argv.push('--ripgrep', config.ripgrep)
  const child = spawn(process.execPath, argv, { cwd: config.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  const { stdin, stdout, stderr } = child
  if (stdin === null || stdout === null || stderr === null) {
    child.kill('SIGKILL')
    throw new Error('reverse host daemon stdio pipes are unavailable')
  }

  let exited = false
  let exitCode: number | null = null
  let exitSignal: NodeJS.Signals | null = null
  let spawnFailure: Error | undefined
  let remoteEnded = false
  let stderrText = ''
  const exitPromise = new Promise<void>((resolve) => {
    child.once('exit', (code, termination) => {
      exited = true
      exitCode = code
      exitSignal = termination
      resolve()
    })
    child.once('error', (error) => {
      spawnFailure = error
      exited = true
      resolve()
    })
  })

  stderr.setEncoding('utf8')
  stderr.on('data', (chunk: string) => {
    stderrText = (stderrText + chunk).slice(-MAX_STDERR_BYTES)
  })
  stderr.on('error', () => {})
  stdin.on('error', () => {})
  stdout.on('error', () => {})
  stdout.pipe(stream, { end: false })
  stream.pipe(stdin, { end: false })

  const remote = deferred()
  const onRemoteEnd = (): void => {
    if (remoteEnded) return
    remoteEnded = true
    stdout.unpipe(stream)
    remote.resolve()
  }
  stream.once('close', onRemoteEnd)
  stream.once('end', onRemoteEnd)
  stream.once('error', onRemoteEnd)

  const aborted = deferred()
  const onAbort = (): void => {
    aborted.resolve()
  }
  signal.addEventListener('abort', onAbort, { once: true })

  const waitForExit = (milliseconds: number): Promise<boolean> => {
    if (exited) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(false)
      }, milliseconds)
      void exitPromise.then(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  }
  const stopDaemon = async (): Promise<void> => {
    if (exited) return
    stream.unpipe(stdin)
    stdin.end()
    if (await waitForExit(killGraceMs)) return
    child.kill('SIGTERM')
    if (await waitForExit(killGraceMs)) return
    child.kill('SIGKILL')
    if (await waitForExit(killGraceMs)) return
    child.unref()
    stdin.destroy()
    stdout.destroy()
    stderr.destroy()
    throw new Error(
      `reverse host daemon did not exit after SIGKILL; process ${child.pid ?? 'unknown'} may linger`,
    )
  }
  const describeFailure = (): Error => {
    const detail = stderrText.trim()
    const reason =
      spawnFailure !== undefined
        ? `could not be started (${spawnFailure.message})`
        : exitSignal !== null
          ? `was terminated by ${exitSignal}`
          : `exited with code ${exitCode ?? 'unknown'}`
    return new Error(`reverse host daemon ${reason}${detail === '' ? '' : `: ${detail}`}`)
  }

  try {
    const first = await Promise.race([
      exitPromise.then(() => 'exit' as const),
      remote.promise.then(() => 'remote' as const),
      aborted.promise.then(() => 'abort' as const),
    ])
    if (first === 'exit' && !remoteEnded && !signal.aborted) throw describeFailure()
    await stopDaemon()
    if (spawnFailure !== undefined) throw describeFailure()
  } finally {
    signal.removeEventListener('abort', onAbort)
    stream.removeListener('close', onRemoteEnd)
    stream.removeListener('end', onRemoteEnd)
    stream.removeListener('error', onRemoteEnd)
    stream.unpipe(stdin)
    if (!stdin.destroyed) stdin.end()
  }
}

interface Semver {
  major: number
  minor: number
  patch: number
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => {}
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

function parseSemver(value: string): Semver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(value.trim())
  if (match === null) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

function compareSemver(left: Semver, right: Semver): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch
}

/** Minimal engine check for `^`, `~` and comparison ranges joined by spaces and `||`. */
function satisfies(version: string, range: string): boolean {
  const parsed = parseSemver(version)
  if (parsed === undefined) return false
  return range.split('||').some((clause) => {
    const comparators = clause.trim().split(/\s+/).filter(Boolean)
    return (
      comparators.length > 0 && comparators.every((comparator) => satisfiesComparator(parsed, comparator))
    )
  })
}

function satisfiesComparator(version: Semver, comparator: string): boolean {
  const match = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(comparator)
  if (match === null) return false
  const operator = match[1] ?? '='
  const target = parseSemver(match[2] as string)
  if (target === undefined) throw new Error(`unsupported Node engine range comparator: ${comparator}`)
  const order = compareSemver(version, target)
  switch (operator) {
    case '=':
      return order === 0
    case '>=':
      return order >= 0
    case '<=':
      return order <= 0
    case '>':
      return order > 0
    case '<':
      return order < 0
    case '~':
      return order >= 0 && version.major === target.major && version.minor === target.minor
    case '^':
      if (order < 0) return false
      if (target.major > 0) return version.major === target.major
      if (target.minor > 0) return version.major === 0 && version.minor === target.minor
      return version.major === 0 && version.minor === 0 && version.patch === target.patch
    default:
      return false
  }
}

function readEngine(manifestPath: string): string {
  let text: string
  try {
    text = readFileSync(manifestPath, 'utf8')
  } catch (error) {
    throw new Error(`cannot read the packaged agent manifest at ${manifestPath}: ${(error as Error).message}`)
  }
  let manifest: unknown
  try {
    manifest = JSON.parse(text)
  } catch {
    throw new Error(`packaged agent manifest is not valid JSON: ${manifestPath}`)
  }
  const engine = (manifest as { engines?: { node?: unknown } }).engines?.node
  if (typeof engine !== 'string' || engine.trim() === '') {
    throw new Error(`packaged agent manifest declares no engines.node: ${manifestPath}`)
  }
  return engine.trim()
}

interface DaemonHeader {
  version: string
  node: string
  protocol: { major: number; minor: number }
  capabilities: string[]
}

function parseDaemonHeader(source: string, daemonPath: string): DaemonHeader {
  const invalid = (reason: string): Error =>
    new Error(`bundled daemon header is invalid at ${daemonPath}: ${reason}`)
  const newline = source.indexOf('\n')
  const firstLine = (newline === -1 ? source : source.slice(0, newline)).trimEnd()
  if (!firstLine.startsWith(DAEMON_BANNER)) throw invalid('missing the "// dsh-exec-host-daemon" banner')
  let parsed: unknown
  try {
    parsed = JSON.parse(firstLine.slice(DAEMON_BANNER.length))
  } catch {
    throw invalid('the banner is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw invalid('the banner is not an object')
  const record = parsed as Record<string, unknown>
  if (typeof record.version !== 'string' || record.version === '') throw invalid('no version')
  if (typeof record.node !== 'string' || record.node === '') throw invalid('no Node engine range')
  const protocol = record.protocol
  if (
    typeof protocol !== 'object' ||
    protocol === null ||
    !Number.isSafeInteger((protocol as Record<string, unknown>).major) ||
    !Number.isSafeInteger((protocol as Record<string, unknown>).minor)
  ) {
    throw invalid('no protocol version')
  }
  const capabilities = record.capabilities
  if (!Array.isArray(capabilities) || !capabilities.every((entry) => typeof entry === 'string')) {
    throw invalid('no capability list')
  }
  return {
    version: record.version,
    node: record.node,
    protocol: protocol as { major: number; minor: number },
    capabilities: capabilities as string[],
  }
}

/**
 * Reverse host agent configuration.
 *
 * Reads one YAML file (the XDG default, or an explicit `--config` path) and resolves it together with command-line
 * flags and built-in defaults: CLI overrides YAML, YAML overrides defaults. Nothing here writes files. Relative YAML
 * paths resolve against the directory of the config file as given (so a symlinked config uses the link's parent);
 * relative CLI paths resolve against `process.cwd()`.
 */
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** Reconnect policy for the control connection, in milliseconds. */
export interface ReconnectConfig {
  enabled: boolean
  initialDelay: number
  maxDelay: number
}

/** Everything the agent needs; `identityFile` and key material stay out of this module. */
export interface AgentConfig {
  /** Pinned server endpoint, `wss://…/reverse-host`. */
  server: string
  /** Pinned server Ed25519 SPKI DER SHA-256 digests, `SHA256:` plus unpadded base64. */
  trustedFingerprints: string[]
  /** Name shown to the server's Owner. */
  displayName: string
  /** Working directory sent to the execution daemon. */
  cwd: string
  /** Explicit Ed25519 identity file; absent means the agent owns its generated identity. */
  identityFile?: string
  /** Local state directory; absent when an explicit identity file makes it unnecessary. */
  stateDir?: string
  /** Absolute path of a probed ripgrep executable. */
  ripgrep?: string
  reconnect: ReconnectConfig
  logLevel: LogLevel
}

const CONFIG_DIRECTORY = 'dsh-reverse-agent'
const CONFIG_FILE = 'config.yaml'
const DISPLAY_NAME_LIMIT = 128
/** Control, format, surrogate, line- and paragraph-separator code points. */
const INVALID_DISPLAY_NAME = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u
const FINGERPRINT = /^SHA256:([A-Za-z0-9+/]{43})$/
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error']
const RIPGREP_PROBE_TIMEOUT_MS = 5000
const RIPGREP_PROBE_MAX_BYTES = 4096
const MAX_TIMER_DELAY = 2_147_483_647
const YAML_KEYS = new Set([
  'server',
  'trustedFingerprints',
  'displayName',
  'cwd',
  'identityFile',
  'stateDir',
  'ripgrep',
  'reconnect',
  'logLevel',
])
const RECONNECT_KEYS = new Set(['enabled', 'initialDelay', 'maxDelay'])

interface RawReconnect {
  enabled?: boolean
  initialDelay?: number
  maxDelay?: number
}

interface RawConfig {
  server?: string
  trustedFingerprints?: string[]
  displayName?: string
  cwd?: string
  identityFile?: string
  stateDir?: string
  ripgrep?: string
  reconnect?: RawReconnect
  logLevel?: string
}

interface CliOptions {
  config?: string
  server?: string
  trustedFingerprints?: string[]
  displayName?: string
  cwd?: string
  identityFile?: string
  stateDir?: string
  ripgrep?: string
  reconnectEnabled?: boolean
  reconnectInitialDelay?: number
  reconnectMaxDelay?: number
  logLevel?: string
}

/** Resolve the agent configuration from CLI flags and the YAML file they override. */
export async function loadConfig(argv: string[]): Promise<AgentConfig> {
  const cli = parseCli(argv)
  const explicitConfig = cli.config !== undefined
  const configPath = explicitConfig ? path.resolve(process.cwd(), cli.config as string) : defaultConfigPath()
  let raw: RawConfig = {}
  let configBase = process.cwd()
  if (configPath !== undefined) {
    configBase = path.dirname(configPath)
    raw = await readConfigFile(configPath, explicitConfig)
  }

  const serverValue = cli.server ?? raw.server
  if (serverValue === undefined) {
    throw new Error('server is required: set "server" in the config file or pass --server')
  }
  const server = validateServer(serverValue)

  const fingerprintValues = cli.trustedFingerprints ?? raw.trustedFingerprints
  if (fingerprintValues === undefined || fingerprintValues.length === 0) {
    throw new Error('trustedFingerprints must list at least one pinned server fingerprint ("SHA256:…")')
  }
  const trustedFingerprints = validateFingerprints(fingerprintValues)

  const displayName = validateDisplayName(cli.displayName ?? raw.displayName ?? hostname())

  const cwdValue = cli.cwd ?? raw.cwd
  const cwd =
    cwdValue === undefined ? process.cwd() : resolvePath(cwdValue, cli.cwd !== undefined, configBase)
  const cwdInfo = await stat(cwd).catch(() => undefined)
  if (cwdInfo === undefined || !cwdInfo.isDirectory()) {
    throw new Error(`cwd does not exist or is not a directory: ${cwd}`)
  }

  const identityValue = cli.identityFile ?? raw.identityFile
  const identityFile =
    identityValue === undefined
      ? undefined
      : resolvePath(identityValue, cli.identityFile !== undefined, configBase)
  if (identityFile !== undefined) await ensureReadableFile(identityFile)

  const stateValue = cli.stateDir ?? raw.stateDir
  let stateDir: string | undefined
  if (stateValue !== undefined) {
    stateDir = resolvePath(stateValue, cli.stateDir !== undefined, configBase)
    await ensureStateDir(stateDir)
  } else if (identityFile === undefined) {
    const base = xdgBase('XDG_STATE_HOME', '.local/state')
    if (base === undefined) {
      throw new Error(
        'cannot resolve stateDir: set XDG_STATE_HOME or HOME, or pass --state-dir (--identity-file skips local state)',
      )
    }
    stateDir = path.join(base, CONFIG_DIRECTORY)
    await ensureStateDir(stateDir)
  }

  const initialDelay = cli.reconnectInitialDelay ?? raw.reconnect?.initialDelay ?? 1000
  const maxDelay = cli.reconnectMaxDelay ?? raw.reconnect?.maxDelay ?? 30000
  validateReconnect(initialDelay, maxDelay)

  const logLevelValue = cli.logLevel ?? raw.logLevel ?? 'info'
  const logLevel = validateLogLevel(logLevelValue)

  const ripgrepValue = cli.ripgrep ?? raw.ripgrep
  let ripgrep: string | undefined
  if (ripgrepValue !== undefined) {
    const candidate = resolvePath(ripgrepValue, cli.ripgrep !== undefined, configBase)
    const failure = await probeRipgrep(candidate)
    if (failure !== undefined) throw new Error(`ripgrep configuration is invalid: ${candidate}: ${failure}`)
    ripgrep = candidate
  } else {
    ripgrep = await discoverRipgrep()
    if (ripgrep === undefined) {
      console.warn(
        'dsh-reverse-agent: ripgrep was not found or is not usable; file search is unavailable (set ripgrep or pass --ripgrep)',
      )
    }
  }

  return {
    server,
    trustedFingerprints,
    displayName,
    cwd,
    ...(identityFile === undefined ? {} : { identityFile }),
    ...(stateDir === undefined ? {} : { stateDir }),
    ...(ripgrep === undefined ? {} : { ripgrep }),
    reconnect: { enabled: cli.reconnectEnabled ?? raw.reconnect?.enabled ?? true, initialDelay, maxDelay },
    logLevel,
  }
}

function parseCli(argv: readonly string[]): CliOptions {
  const options: CliOptions = {}
  let fingerprints: string[] | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string
    if (!argument.startsWith('-') || argument === '-') throw new Error(`unexpected argument: ${argument}`)
    let name = argument
    let inline: string | undefined
    const equals = argument.indexOf('=')
    if (equals !== -1) {
      name = argument.slice(0, equals)
      inline = argument.slice(equals + 1)
    }
    const noValue = (): void => {
      if (inline !== undefined) throw new Error(`option ${name} does not take a value`)
    }
    const takeValue = (): string => {
      if (inline !== undefined) return inline
      const next = argv[index + 1]
      if (next === undefined || (next.startsWith('-') && next !== '-')) {
        throw new Error(`option ${name} requires a value`)
      }
      index += 1
      return next
    }
    const takeDelay = (): number => {
      const value = takeValue()
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new Error(`option ${name} requires a non-negative integer number of milliseconds`)
      }
      return Number(value)
    }
    switch (name) {
      case '-c':
      case '--config':
        options.config = takeValue()
        break
      case '--server':
        options.server = takeValue()
        break
      case '--trusted-fingerprint':
        ;(fingerprints ??= []).push(takeValue())
        break
      case '--display-name':
        options.displayName = takeValue()
        break
      case '--cwd':
        options.cwd = takeValue()
        break
      case '--identity-file':
        options.identityFile = takeValue()
        break
      case '--state-dir':
        options.stateDir = takeValue()
        break
      case '--ripgrep':
        options.ripgrep = takeValue()
        break
      case '--no-reconnect':
        noValue()
        options.reconnectEnabled = false
        break
      case '--reconnect-initial-delay':
        options.reconnectInitialDelay = takeDelay()
        break
      case '--reconnect-max-delay':
        options.reconnectMaxDelay = takeDelay()
        break
      case '--log-level':
        options.logLevel = takeValue()
        break
      default:
        throw new Error(`unknown option: ${name}`)
    }
  }
  if (fingerprints !== undefined) options.trustedFingerprints = fingerprints
  return options
}

function defaultConfigPath(): string | undefined {
  const base = xdgBase('XDG_CONFIG_HOME', '.config')
  return base === undefined ? undefined : path.join(base, CONFIG_DIRECTORY, CONFIG_FILE)
}

/** An XDG base directory: the environment value when absolute, else the HOME fallback. */
function xdgBase(variable: 'XDG_CONFIG_HOME' | 'XDG_STATE_HOME', homeSuffix: string): string | undefined {
  const configured = process.env[variable]
  if (configured !== undefined && configured !== '' && path.isAbsolute(configured)) return configured
  const home = process.env.HOME
  if (home === undefined || home === '' || !path.isAbsolute(home)) return undefined
  return path.join(home, homeSuffix)
}

async function readConfigFile(file: string, explicit: boolean): Promise<RawConfig> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (!explicit && (error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(`cannot read config file ${file}: ${(error as Error).message}`)
  }
  return parseConfig(text, file)
}

function parseConfig(text: string, file: string): RawConfig {
  let document: unknown
  try {
    document = parseYaml(text)
  } catch (error) {
    throw new Error(`invalid YAML in ${file}: ${(error as Error).message}`)
  }
  if (document === null || document === undefined) return {}
  if (typeof document !== 'object' || Array.isArray(document)) {
    throw new Error(`${file}: expected a mapping at the top level`)
  }
  const mapping = document as Record<string, unknown>
  for (const key of Object.keys(mapping)) {
    if (!YAML_KEYS.has(key)) throw new Error(`${file}: unknown key "${key}"`)
  }
  return {
    server: readString(mapping, 'server', file),
    trustedFingerprints: readFingerprints(mapping, file),
    displayName: readString(mapping, 'displayName', file),
    cwd: readString(mapping, 'cwd', file),
    identityFile: readString(mapping, 'identityFile', file),
    stateDir: readString(mapping, 'stateDir', file),
    ripgrep: readString(mapping, 'ripgrep', file),
    reconnect: readReconnect(mapping, file),
    logLevel: readString(mapping, 'logLevel', file),
  }
}

function readString(mapping: Record<string, unknown>, key: string, file: string): string | undefined {
  const value = mapping[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${file}: "${key}" must be a non-empty string`)
  }
  return value.trim()
}

function readFingerprints(mapping: Record<string, unknown>, file: string): string[] | undefined {
  const value = mapping.trustedFingerprints
  if (value === undefined) return undefined
  if (!Array.isArray(value))
    throw new Error(`${file}: "trustedFingerprints" must be a list of fingerprint strings`)
  return value.map((entry: unknown, index) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`${file}: "trustedFingerprints[${index}]" must be a non-empty string`)
    }
    return entry.trim()
  })
}

function readReconnect(mapping: Record<string, unknown>, file: string): RawReconnect | undefined {
  const value = mapping.reconnect
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${file}: "reconnect" must be a mapping with "enabled", "initialDelay" and "maxDelay"`)
  }
  const entries = value as Record<string, unknown>
  for (const key of Object.keys(entries)) {
    if (!RECONNECT_KEYS.has(key)) throw new Error(`${file}: unknown key "reconnect.${key}"`)
  }
  const reconnect: RawReconnect = {}
  if (entries.enabled !== undefined) {
    if (typeof entries.enabled !== 'boolean')
      throw new Error(`${file}: "reconnect.enabled" must be a boolean`)
    reconnect.enabled = entries.enabled
  }
  for (const key of ['initialDelay', 'maxDelay'] as const) {
    const entry = entries[key]
    if (entry === undefined) continue
    if (!Number.isSafeInteger(entry) || (entry as number) < 1 || (entry as number) > MAX_TIMER_DELAY) {
      throw new Error(
        `${file}: "reconnect.${key}" must be an integer between 1 and ${MAX_TIMER_DELAY} milliseconds`,
      )
    }
    reconnect[key] = entry as number
  }
  return reconnect
}

function resolvePath(value: string, fromCli: boolean, configBase: string): string {
  return path.isAbsolute(value) ? value : path.resolve(fromCli ? process.cwd() : configBase, value)
}

function validateServer(value: string): string {
  const problem = `server must be an absolute "wss://" URL ending in "/reverse-host"`
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(problem)
  }
  if (
    url.protocol !== 'wss:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/reverse-host' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error(problem)
  }
  return value
}

function validateFingerprints(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const accepted: string[] = []
  for (const [index, value] of values.entries()) {
    const match = FINGERPRINT.exec(value)
    const digest = match === null ? undefined : Buffer.from(match[1] as string, 'base64')
    if (
      match === null ||
      digest === undefined ||
      digest.length !== 32 ||
      digest.toString('base64').replace(/=+$/, '') !== match[1]
    ) {
      throw new Error(
        `trustedFingerprints[${index}] must be "SHA256:" followed by 43 unpadded base64 characters of a SHA-256 digest`,
      )
    }
    if (!seen.has(value)) {
      seen.add(value)
      accepted.push(value)
    }
  }
  return accepted
}

function validateDisplayName(value: string): string {
  const displayName = value.trim()
  if (displayName.length === 0) throw new Error('displayName must be a non-empty string')
  if (displayName.length > DISPLAY_NAME_LIMIT) {
    throw new Error(`displayName must be at most ${DISPLAY_NAME_LIMIT} UTF-16 code units`)
  }
  if (INVALID_DISPLAY_NAME.test(displayName)) {
    throw new Error('displayName must not contain control or format characters')
  }
  return displayName
}

function validateReconnect(initialDelay: number, maxDelay: number): void {
  if (!Number.isSafeInteger(initialDelay) || initialDelay < 1 || initialDelay > MAX_TIMER_DELAY) {
    throw new Error(`reconnect.initialDelay must be an integer between 1 and ${MAX_TIMER_DELAY} milliseconds`)
  }
  if (!Number.isSafeInteger(maxDelay) || maxDelay < 1 || maxDelay > MAX_TIMER_DELAY) {
    throw new Error(`reconnect.maxDelay must be an integer between 1 and ${MAX_TIMER_DELAY} milliseconds`)
  }
  if (maxDelay < initialDelay) {
    throw new Error('reconnect.maxDelay must be greater than or equal to reconnect.initialDelay')
  }
}

function validateLogLevel(value: string): LogLevel {
  if (!(LOG_LEVELS as readonly string[]).includes(value)) {
    throw new Error(`logLevel must be one of ${LOG_LEVELS.join(', ')}`)
  }
  return value as LogLevel
}

async function ensureReadableFile(file: string): Promise<void> {
  try {
    const info = await stat(file)
    if (!info.isFile()) throw new Error('not a file')
    await access(file, constants.R_OK)
  } catch {
    throw new Error(`identityFile is not a readable file: ${file}`)
  }
}

async function ensureStateDir(directory: string): Promise<void> {
  try {
    const info = await stat(directory)
    if (!info.isDirectory()) throw new Error(`stateDir is not a directory: ${directory}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    if (error instanceof Error && error.message === `stateDir is not a directory: ${directory}`) throw error
    throw new Error(`cannot inspect stateDir ${directory}: ${(error as Error).message}`)
  }
}

/** Probe `<executable> --version`; `undefined` means usable, otherwise the failure reason. */
function probeRipgrep(executable: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env })
    } catch (error) {
      resolve((error as Error).message)
      return
    }
    let stdout = ''
    let settled = false
    const finish = (failure?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve(failure)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(`--version did not finish within ${RIPGREP_PROBE_TIMEOUT_MS} ms`)
    }, RIPGREP_PROBE_TIMEOUT_MS)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < RIPGREP_PROBE_MAX_BYTES) {
        stdout += chunk.slice(0, RIPGREP_PROBE_MAX_BYTES - stdout.length)
      }
    })
    child.stderr?.resume()
    child.once('error', (error: Error) => finish(error.message))
    // `close` fires after stdout is drained, so a short split `--version` line is still complete here.
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (code !== 0) {
        finish(`--version exited with ${signal ?? `code ${code}`}`)
        return
      }
      finish(
        /^ripgrep \d+\.\d+\.\d+/m.test(stdout) ? undefined : '--version did not report a ripgrep version',
      )
    })
  })
}

async function discoverRipgrep(): Promise<string | undefined> {
  const name = process.platform === 'win32' ? 'rg.exe' : 'rg'
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (directory === '') continue
    const candidate = path.resolve(directory, name)
    try {
      await access(candidate, constants.X_OK)
    } catch {
      continue
    }
    if ((await probeRipgrep(candidate)) === undefined) return candidate
  }
  return undefined
}

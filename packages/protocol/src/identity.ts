import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto'
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** A loaded Ed25519 host identity. */
export type Identity = {
  privateKey: KeyObject
  /** Canonical standard base64 DER SubjectPublicKeyInfo. */
  publicKey: string
  /** `SHA256:` plus unpadded standard base64 of the SHA-256 of the SPKI DER. */
  fingerprint: string
}

export type LoadIdentityOptions = {
  stateDir?: string
  identityFile?: string
}

const IDENTITY_FILE_NAME = 'identity'
const STATE_APP_DIR = 'dsh-reverse-agent'
const ED25519_SPKI_PREFIX_HEX = '302a300506032b6570032100'
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/**
 * The default state directory. It follows the XDG base directory spec: state
 * lives under `$XDG_STATE_HOME`, not with configuration.
 */
export function defaultStateDir(): string {
  const xdg = process.env.XDG_STATE_HOME
  const base =
    xdg !== undefined && xdg.length > 0 && isAbsolute(xdg) ? xdg : join(homedir(), '.local', 'state')
  return join(base, STATE_APP_DIR)
}

/**
 * Validate a canonical standard base64 Ed25519 SPKI and return its fingerprint.
 * Anything else (PEM, base64url, whitespace, non-Ed25519 SPKI, non-canonical
 * DER or base64) is rejected rather than normalised.
 */
export function fingerprint(publicKey: string): string {
  if (typeof publicKey !== 'string' || publicKey.length === 0) {
    throw new TypeError('public key must be a canonical base64 Ed25519 SPKI string')
  }
  if (!BASE64_RE.test(publicKey)) {
    throw new Error('invalid Ed25519 public key: not canonical standard base64')
  }

  const der = Buffer.from(publicKey, 'base64')
  if (der.toString('base64') !== publicKey) {
    throw new Error('invalid Ed25519 public key: not canonical standard base64')
  }
  if (
    der.length !== 44 ||
    der.subarray(0, ED25519_SPKI_PREFIX_HEX.length / 2).toString('hex') !== ED25519_SPKI_PREFIX_HEX
  ) {
    throw new Error('invalid Ed25519 public key: expected a canonical Ed25519 SPKI')
  }

  let key: KeyObject
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    throw new Error('invalid Ed25519 public key: expected a canonical Ed25519 SPKI')
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('invalid Ed25519 public key: expected a canonical Ed25519 SPKI')
  }

  // Exporting and comparing rejects any DER encoding Node accepted but would
  // not itself produce (trailing data, non-minimal lengths, ...).
  const canonical = key.export({ type: 'spki', format: 'der' })
  if (!Buffer.isBuffer(canonical) || !canonical.equals(der)) {
    throw new Error('invalid Ed25519 public key: expected a canonical Ed25519 SPKI')
  }

  return `SHA256:${createHash('sha256').update(canonical).digest('base64').replace(/=+$/, '')}`
}

/**
 * Load (or safely create) the host identity synchronously.
 *
 * With `identityFile`, that file is read exactly as given, may be a symlink,
 * and is never written or accompanied by other files. Without it, the managed
 * identity is `<stateDir>/identity` (default `defaultStateDir()`): a PKCS#8 PEM
 * created atomically with mode 0600. An existing managed file is never replaced;
 * invalid contents raise instead.
 */
export function loadIdentity(options: LoadIdentityOptions = {}): Identity {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('loadIdentity options must be an object')
  }
  const { identityFile, stateDir } = options

  if (identityFile !== undefined) {
    if (typeof identityFile !== 'string' || identityFile.length === 0) {
      throw new TypeError('identityFile must be a non-empty string')
    }
    return readExplicitIdentity(identityFile)
  }

  const directory = stateDir ?? defaultStateDir()
  if (typeof directory !== 'string' || directory.trim().length === 0) {
    throw new TypeError('stateDir must be a non-empty string')
  }
  const resolvedStateDir = resolve(directory)
  ensureStateDir(resolvedStateDir)
  const file = join(resolvedStateDir, IDENTITY_FILE_NAME)

  const existing = readManagedIdentity(file)
  if (existing !== undefined) return existing
  return createManagedIdentity(resolvedStateDir, file)
}

function readExplicitIdentity(file: string): Identity {
  let pem: string
  try {
    pem = readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(`cannot read identity file ${file}: ${errorMessage(error)}`)
  }
  return identityFromPem(pem, file)
}

function readManagedIdentity(file: string): Identity | undefined {
  let stats
  try {
    stats = lstatSync(file)
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined
    throw new Error(`cannot read identity file ${file}: ${errorMessage(error)}`)
  }
  if (stats.isSymbolicLink()) {
    throw new Error(
      `managed identity file ${file} is a symbolic link; pass identityFile to use an external secret`,
    )
  }
  if (!stats.isFile()) {
    throw new Error(`managed identity file ${file} is not a regular file`)
  }

  let pem: string
  try {
    pem = readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(`cannot read identity file ${file}: ${errorMessage(error)}`)
  }
  return identityFromPem(pem, file)
}

function identityFromPem(pem: string, source: string): Identity {
  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(pem)
  } catch (error) {
    throw new Error(`invalid identity file ${source}: ${errorMessage(error)}`)
  }
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`invalid identity file ${source}: an Ed25519 private key is required`)
  }

  let der: Buffer
  try {
    const publicKey = createPublicKey(privateKey)
    const exported = publicKey.export({ type: 'spki', format: 'der' })
    if (!Buffer.isBuffer(exported)) throw new Error('unexpected public key encoding')
    der = exported
  } catch (error) {
    throw new Error(`invalid identity file ${source}: ${errorMessage(error)}`)
  }

  const publicKey = der.toString('base64')
  return { privateKey, publicKey, fingerprint: fingerprint(publicKey) }
}

function createManagedIdentity(stateDir: string, file: string): Identity {
  const { privateKey } = generateKeyPairSync('ed25519')
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const temporary = join(stateDir, `.identity.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  let descriptor: number | undefined

  try {
    descriptor = openSync(temporary, 'wx', 0o600)
    fchmodSync(descriptor, 0o600)
    writeSync(descriptor, pem, undefined, 'utf8')
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined

    try {
      // A hard link publishes the fully written file atomically and fails if a
      // concurrent process already created one.
      linkSync(temporary, file)
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error
      const winner = readManagedIdentity(file)
      if (winner !== undefined) return winner
      throw new Error(`identity file ${file} disappeared while it was being created`)
    }
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // Best effort; the temporary file is removed below.
      }
    }
    try {
      unlinkSync(temporary)
    } catch {
      // The link operation or a previous cleanup may already have removed it.
    }
  }

  return identityFromPem(pem, file)
}

function ensureStateDir(stateDir: string): void {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new Error(`cannot create state directory ${stateDir}: ${errorMessage(error)}`)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === code
  )
}

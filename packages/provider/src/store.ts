import { randomBytes } from 'node:crypto'
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fingerprint } from '../../protocol/src/identity.ts'
import type { Decision, Device, Status } from './contracts.ts'

const TRUST_FILE_NAME = 'trust.json'
const STORE_VERSION = 1
const MAX_PENDING = 100
const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_DISPLAY_NAME_LENGTH = 128
const FALLBACK_DISPLAY_NAME = 'Unknown device'
const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/
const DISPLAY_CONTROL_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu
const FINGERPRINT_PREFIX = 'SHA256:'

interface StoredDevice {
  fingerprint: string
  /** Canonical base64 Ed25519 SPKI; persisted so a reload can re-derive the fingerprint. */
  publicKey: string
  status: Status
  lastDisplayName: string
  firstSeenAt: number
  lastSeenAt: number
  lastConnectedAt?: number
}

interface StoredTrust {
  version: number
  devices: StoredDevice[]
}

/**
 * Durable pending/trusted/blocked device registry.
 *
 * All mutations are synchronous and are persisted before they become visible
 * in memory, so a failed write leaves both the instance and the file unchanged.
 * The store never invents a status: callers only pass public keys after the
 * cryptographic handshake verified them.
 */
export class TrustStore {
  readonly stateDir: string
  readonly file: string
  private devices: Map<string, StoredDevice>

  constructor(stateDir: string) {
    if (typeof stateDir !== 'string' || stateDir.trim().length === 0) {
      throw new TypeError('stateDir must be a non-empty string')
    }
    this.stateDir = resolve(stateDir)
    this.file = join(this.stateDir, TRUST_FILE_NAME)
    try {
      mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    } catch (error) {
      throw new Error(`cannot create trust state directory ${this.stateDir}: ${errorMessage(error)}`)
    }
    this.devices = this.loadDevices()
  }

  /**
   * Record a device whose key was already cryptographically verified. A new
   * key becomes pending; known devices keep their status and their last
   * non-empty verified display name.
   */
  observe(publicKey: string, displayName: string): Status {
    const fp = fingerprint(publicKey)
    const now = Date.now()
    const next = new Map(this.devices)
    pruneExpired(next, now)

    const existing = next.get(fp)
    if (existing !== undefined) {
      const name = sanitizeDisplayName(displayName)
      const updated: StoredDevice = {
        ...existing,
        publicKey,
        lastDisplayName: name.length > 0 ? name : existing.lastDisplayName,
        lastSeenAt: Math.max(existing.lastSeenAt, now),
      }
      next.set(fp, updated)
      this.commit(next)
      return updated.status
    }

    if (countPending(next) >= MAX_PENDING) {
      const oldest = oldestPending(next)
      if (oldest !== undefined) next.delete(oldest.fingerprint)
    }
    const name = sanitizeDisplayName(displayName)
    next.set(fp, {
      fingerprint: fp,
      publicKey,
      status: 'pending',
      lastDisplayName: name.length > 0 ? name : FALLBACK_DISPLAY_NAME,
      firstSeenAt: now,
      lastSeenAt: now,
    })
    this.commit(next)
    return 'pending'
  }

  /** Mark a trusted device as connected now; other devices are ignored. */
  connected(fp: string): void {
    const key = requireFingerprint(fp)
    const existing = this.devices.get(key)
    if (existing === undefined || existing.status !== 'trusted') return

    const now = Date.now()
    const next = new Map(this.devices)
    next.set(key, {
      ...existing,
      lastConnectedAt: Math.max(existing.lastConnectedAt ?? now, now),
    })
    this.commit(next)
  }

  /**
   * Apply an owner decision. Invalid transitions (including unknown devices)
   * throw and leave memory and disk untouched; deletion actions remove the row.
   */
  decide(fp: string, action: Decision): void {
    const key = requireFingerprint(fp)
    if (!isDecision(action)) throw new Error(`invalid decision: ${String(action)}`)

    const now = Date.now()
    const next = new Map(this.devices)
    pruneExpired(next, now)
    const existing = next.get(key)
    if (existing === undefined) {
      throw new Error(`invalid transition: cannot ${action} unknown device ${key}`)
    }
    const invalid = () => new Error(`invalid transition: cannot ${action} a ${existing.status} device`)

    switch (action) {
      case 'trust':
        if (existing.status !== 'pending') throw invalid()
        next.set(key, { ...existing, status: 'trusted' })
        break
      case 'block':
        if (existing.status !== 'pending' && existing.status !== 'trusted') throw invalid()
        next.set(key, { ...existing, status: 'blocked' })
        break
      case 'ignore':
        if (existing.status !== 'pending') throw invalid()
        next.delete(key)
        break
      case 'revoke':
        if (existing.status !== 'trusted') throw invalid()
        next.delete(key)
        break
      case 'unblock':
        if (existing.status !== 'blocked') throw invalid()
        next.delete(key)
        break
    }
    this.commit(next)
  }

  status(fp: string): Status | undefined {
    if (!isFingerprint(fp)) return undefined
    const device = this.devices.get(fp)
    if (device === undefined) return undefined
    if (isExpiredPending(device, Date.now())) return undefined
    return device.status
  }

  /** Devices in first-observation order, offline by default (caller overlays). */
  list(): Device[] {
    const now = Date.now()
    const devices: Device[] = []
    for (const device of this.devices.values()) {
      if (isExpiredPending(device, now)) continue
      const view: Device = {
        fingerprint: device.fingerprint,
        status: device.status,
        lastDisplayName: device.lastDisplayName,
        online: false,
        firstSeenAt: device.firstSeenAt,
        lastSeenAt: device.lastSeenAt,
      }
      if (device.lastConnectedAt !== undefined) view.lastConnectedAt = device.lastConnectedAt
      devices.push(view)
    }
    return devices
  }

  private loadDevices(): Map<string, StoredDevice> {
    let stats
    try {
      stats = lstatSync(this.file)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return new Map()
      throw new Error(`cannot read trust store ${this.file}: ${errorMessage(error)}`)
    }
    if (!stats.isFile()) throw corrupt(this.file, 'expected a regular file')

    let raw: string
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (error) {
      throw new Error(`cannot read trust store ${this.file}: ${errorMessage(error)}`)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw corrupt(this.file, 'invalid JSON')
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw corrupt(this.file, 'expected an object')
    }
    const record = parsed as Record<string, unknown>
    if (record.version !== STORE_VERSION) throw corrupt(this.file, 'unsupported version')
    if (!Array.isArray(record.devices)) throw corrupt(this.file, 'devices must be an array')

    const devices = new Map<string, StoredDevice>()
    for (const value of record.devices) {
      const device = parseStoredDevice(value, this.file)
      if (devices.has(device.fingerprint)) {
        throw corrupt(this.file, `duplicate device ${device.fingerprint}`)
      }
      devices.set(device.fingerprint, device)
    }

    // Retention is applied on load too, but only written back on a mutation.
    pruneExpired(devices, Date.now())
    normalizePendingCap(devices)
    return devices
  }

  private commit(next: Map<string, StoredDevice>): void {
    const payload: StoredTrust = { version: STORE_VERSION, devices: [...next.values()] }
    writeFileAtomic(this.file, `${JSON.stringify(payload, null, 2)}\n`)
    this.devices = next
  }
}

function parseStoredDevice(value: unknown, file: string): StoredDevice {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw corrupt(file, 'device must be an object')
  }
  const record = value as Record<string, unknown>

  if (!isFingerprint(record.fingerprint)) throw corrupt(file, 'invalid fingerprint')
  if (typeof record.publicKey !== 'string') throw corrupt(file, 'invalid publicKey')
  let derived: string
  try {
    derived = fingerprint(record.publicKey)
  } catch {
    throw corrupt(file, 'invalid publicKey')
  }
  if (derived !== record.fingerprint) {
    throw corrupt(file, 'fingerprint does not match publicKey')
  }
  const status = record.status
  if (status !== 'pending' && status !== 'trusted' && status !== 'blocked') {
    throw corrupt(file, 'invalid status')
  }
  if (typeof record.lastDisplayName !== 'string') {
    throw corrupt(file, 'invalid display name')
  }
  if (
    !isTimestamp(record.firstSeenAt) ||
    !isTimestamp(record.lastSeenAt) ||
    record.lastSeenAt < record.firstSeenAt
  ) {
    throw corrupt(file, 'invalid timestamps')
  }

  let lastConnectedAt: number | undefined
  if (record.lastConnectedAt !== undefined) {
    if (!isTimestamp(record.lastConnectedAt)) throw corrupt(file, 'invalid lastConnectedAt')
    lastConnectedAt = record.lastConnectedAt
  }

  const name = sanitizeDisplayName(record.lastDisplayName)
  const device: StoredDevice = {
    fingerprint: record.fingerprint,
    publicKey: record.publicKey,
    status,
    lastDisplayName: name.length > 0 ? name : FALLBACK_DISPLAY_NAME,
    firstSeenAt: record.firstSeenAt,
    lastSeenAt: record.lastSeenAt,
  }
  if (lastConnectedAt !== undefined) device.lastConnectedAt = lastConnectedAt
  return device
}

function isFingerprint(value: unknown): value is string {
  if (typeof value !== 'string' || !FINGERPRINT_RE.test(value)) return false
  const body = value.slice(FINGERPRINT_PREFIX.length)
  const bytes = Buffer.from(body, 'base64')
  return bytes.length === 32 && bytes.toString('base64').replace(/=+$/, '') === body
}

function requireFingerprint(value: unknown): string {
  if (!isFingerprint(value)) {
    throw new TypeError('fingerprint must be a canonical SHA256:<base64> string')
  }
  return value
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isDecision(value: unknown): value is Decision {
  return (
    value === 'trust' || value === 'block' || value === 'ignore' || value === 'revoke' || value === 'unblock'
  )
}

function isExpiredPending(device: StoredDevice, now: number): boolean {
  return device.status === 'pending' && now - device.firstSeenAt >= PENDING_TTL_MS
}

function pruneExpired(devices: Map<string, StoredDevice>, now: number): void {
  for (const [fp, device] of devices) {
    if (isExpiredPending(device, now)) devices.delete(fp)
  }
}

function countPending(devices: Map<string, StoredDevice>): number {
  let count = 0
  for (const device of devices.values()) if (device.status === 'pending') count += 1
  return count
}

function oldestPending(devices: Map<string, StoredDevice>): StoredDevice | undefined {
  let oldest: StoredDevice | undefined
  for (const device of devices.values()) {
    if (device.status !== 'pending') continue
    if (oldest === undefined || device.firstSeenAt < oldest.firstSeenAt) oldest = device
  }
  return oldest
}

function normalizePendingCap(devices: Map<string, StoredDevice>): void {
  const pending = [...devices.values()]
    .filter((device) => device.status === 'pending')
    .sort((left, right) => left.firstSeenAt - right.firstSeenAt)
  for (let index = 0; index < pending.length - MAX_PENDING; index += 1) {
    devices.delete(pending[index]!.fingerprint)
  }
}

/**
 * Strip characters a hostile signed display name could use to forge UI: C0/C1
 * controls, bidi/format characters (including zero-width and tag characters)
 * and line/paragraph separators. Names are also bounded and trimmed.
 */
function sanitizeDisplayName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.replace(DISPLAY_CONTROL_RE, '').trim()
  return Array.from(trimmed).slice(0, MAX_DISPLAY_NAME_LENGTH).join('').trim()
}

function corrupt(file: string, detail: string): Error {
  return new Error(`trust store ${file} is corrupt: ${detail}`)
}

function writeFileAtomic(file: string, contents: string): void {
  const directory = dirname(file)
  const temporary = join(directory, `.${basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  let descriptor: number | undefined

  try {
    descriptor = openSync(temporary, 'wx', 0o600)
    fchmodSync(descriptor, 0o600)
    writeAll(descriptor, contents)
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    renameSync(temporary, file)
    fsyncDirectory(directory)
  } catch (error) {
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
      // Rename or cleanup may already have removed it.
    }
    throw error
  }
}

function writeAll(descriptor: number, contents: string): void {
  const data = Buffer.from(contents, 'utf8')
  let offset = 0
  while (offset < data.length) {
    offset += writeSync(descriptor, data, offset, data.length - offset)
  }
}

function fsyncDirectory(directory: string): void {
  let descriptor: number | undefined
  try {
    descriptor = openSync(directory, 'r')
    fsyncSync(descriptor)
  } catch {
    // Directory fsync is not available on every platform; rename is still atomic.
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // Nothing useful can be done here.
      }
    }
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

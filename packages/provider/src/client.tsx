/**
 * Settings page for the reverse execution host trust list.
 *
 * This file is the browser half of the provider bundle. `scripts/build.mjs`
 * compiles it to CommonJS with `react` and `react/jsx-runtime` external and
 * wraps the result in `window.__ModuleLoader__.load({ id, factory })`; the
 * shell then activates the exports as a Cordis plugin that registers one
 * `settings.section` page (it also appears on the bundle's Plugins page).
 *
 * The page talks to the owner-only HTTP API from `management.ts`. That file
 * cannot be imported here (it is the Host half), so `PATH`, `ACTION_HEADER`,
 * and the `{ ok, view }` envelope are duplicated as a contract pinned by
 * `test/management.test.ts`.
 *
 * Copy from `@deepseek-ai/dsh-client-ui-primitives` is deliberately not
 * imported: those modules change without notice and a throwing import would
 * blank the slot. Controls here copy the primitive button geometry and use
 * only host theme tokens.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Decision, Device, Status, TrustView } from './contracts.ts'

/** Exact management route registered by the Host half. */
const PATH = '/reverse-host/devices'
/** Custom header required on every state-changing request. */
const ACTION_HEADER = 'x-reverse-host-action'
const ACTION_HEADER_VALUE = '1'
/** Re-read the list in the background so `online` stays current. */
const REFRESH_MS = 15_000
/** How long the copy confirmation stays visible. */
const COPIED_MS = 1_500

const NS = 'settings.reverse-host'

const EN = {
  nav: 'Reverse execution host',
  title: 'Reverse execution host',
  intro:
    'A client that connects back to this machine runs DSH tools on its own device under the Agent account only after you trust it. Check the full fingerprint at the device terminal before trusting.',
  serverFingerprint: 'Server fingerprint',
  agentFingerprint: 'Agent fingerprint',
  copy: 'Copy',
  copied: 'Copied',
  copyFailed: 'Could not copy the fingerprint to the clipboard.',
  refresh: 'Refresh',
  refreshing: 'Refreshing…',
  loading: 'Loading devices…',
  empty: 'No device has connected yet. Start the client with this server fingerprint.',
  pending: 'Pending',
  trusted: 'Trusted',
  blocked: 'Blocked',
  online: 'Online',
  offline: 'Offline',
  unnamed: 'Unnamed device',
  firstSeen: 'First seen',
  lastSeen: 'Last seen',
  lastConnected: 'Last connected',
  trust: 'Trust',
  ignore: 'Ignore',
  block: 'Block',
  revoke: 'Revoke trust',
  unblock: 'Unblock',
  confirmTrust:
    'Trust {name}? First check the full fingerprint {fingerprint} at the device terminal. After you trust it, DSH can run tools on that device under the Agent account.',
  confirmIgnore:
    'Ignore {name} ({fingerprint})? This removes its record; the next connection attempt starts as pending again.',
  confirmBlock: 'Block {name} ({fingerprint})? It cannot connect until you unblock it.',
  confirmRevoke:
    'Revoke trust for {name} ({fingerprint})? Its record is removed and its live session ends now; the next connection attempt starts as pending again.',
  confirmUnblock:
    'Unblock {name} ({fingerprint})? Its record is removed; the next connection attempt starts as pending again.',
  confirm: 'Confirm',
  cancel: 'Cancel',
  working: 'Working…',
  unauthorized: 'Owner sign-in is required to manage devices. Reload the page and sign in again.',
  loadFailed: 'Could not load devices: {detail}',
  actionFailed: 'Could not apply the change: {detail}',
  unexpectedResponse: 'The server returned an unexpected response.',
  noDecision: 'The server refused the change.',
  retry: 'Retry',
  pendingHint:
    'Pending devices stay unauthenticated until you trust them. Ignoring, revoking, or unblocking a device removes its record, so its next connection starts as pending; blocked devices are refused on every connection.',
}

const ZH: Record<keyof typeof EN, string> = {
  nav: '反向执行主机',
  title: '反向执行主机',
  intro:
    '连接回本机的客户端只有在你信任后，DSH 才会在该设备上以 Agent 账户执行工具。信任前请先在设备终端核对完整指纹。',
  serverFingerprint: '服务器指纹',
  agentFingerprint: '客户端指纹',
  copy: '复制',
  copied: '已复制',
  copyFailed: '无法将指纹复制到剪贴板。',
  refresh: '刷新',
  refreshing: '正在刷新…',
  loading: '正在加载设备…',
  empty: '还没有设备连接过。请使用此服务器指纹启动客户端。',
  pending: '待批准',
  trusted: '已信任',
  blocked: '已阻止',
  online: '在线',
  offline: '离线',
  unnamed: '未命名设备',
  firstSeen: '首次出现',
  lastSeen: '最近出现',
  lastConnected: '最近连接',
  trust: '信任',
  ignore: '忽略',
  block: '阻止',
  revoke: '撤销信任',
  unblock: '解除阻止',
  confirmTrust:
    '信任 {name}？请先在设备终端核对完整指纹 {fingerprint}。授权后，DSH 可在该设备上以 Agent 账户执行工具。',
  confirmIgnore: '忽略 {name}（{fingerprint}）？这会删除该设备记录，下次连接会重新进入待批准。',
  confirmBlock: '阻止 {name}（{fingerprint}）？在你解除阻止前它无法连接。',
  confirmRevoke:
    '撤销对 {name}（{fingerprint}）的信任？该设备记录会被删除，其当前会话立即结束；下次连接会重新进入待批准。',
  confirmUnblock: '解除对 {name}（{fingerprint}）的阻止？这会删除该设备记录，下次连接会重新进入待批准。',
  confirm: '确认',
  cancel: '取消',
  working: '处理中…',
  unauthorized: '管理设备需要所有者登录。请刷新页面并重新登录。',
  loadFailed: '无法加载设备：{detail}',
  actionFailed: '无法执行更改：{detail}',
  unexpectedResponse: '服务器返回了无法识别的响应。',
  noDecision: '服务器拒绝了这次更改。',
  retry: '重试',
  pendingHint:
    '待批准设备在获得信任前无法通过认证。忽略、撤销信任或解除阻止会删除设备记录，下次连接会重新进入待批准；被阻止的设备每次连接都会被拒绝。',
}

type CopyKey = keyof typeof EN
type Translate = (key: CopyKey, params?: Record<string, string | number>) => string

/** Minimal Client service faces this module needs (no cross-package imports). */
interface ClientContext {
  readonly slots: {
    inject(name: string, callback: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
  readonly locale: {
    register(ns: string, dicts: Record<string, Record<string, string>>): () => void
    bind(ns: string): Translate
  }
  effect(callback: () => (() => void) | void, label?: string): () => void
}

const GROUPS: readonly { readonly status: Status; readonly copy: CopyKey }[] = [
  { status: 'pending', copy: 'pending' },
  { status: 'trusted', copy: 'trusted' },
  { status: 'blocked', copy: 'blocked' },
]

const ACTION_COPY: Record<Decision, CopyKey> = {
  trust: 'trust',
  ignore: 'ignore',
  block: 'block',
  revoke: 'revoke',
  unblock: 'unblock',
}

const CONFIRM_COPY: Record<Decision, CopyKey> = {
  trust: 'confirmTrust',
  ignore: 'confirmIgnore',
  block: 'confirmBlock',
  revoke: 'confirmRevoke',
  unblock: 'confirmUnblock',
}

const ACTIONS: Record<Status, readonly Decision[]> = {
  pending: ['trust', 'ignore', 'block'],
  trusted: ['revoke', 'block'],
  blocked: ['unblock'],
}

const TIME = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function formatTime(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : TIME.format(date)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isDevice(value: unknown): value is Device {
  return (
    isRecord(value) &&
    typeof value.fingerprint === 'string' &&
    (value.status === 'pending' || value.status === 'trusted' || value.status === 'blocked') &&
    typeof value.lastDisplayName === 'string' &&
    typeof value.online === 'boolean' &&
    typeof value.firstSeenAt === 'number' &&
    typeof value.lastSeenAt === 'number' &&
    (value.lastConnectedAt === undefined || typeof value.lastConnectedAt === 'number')
  )
}

function isTrustView(value: unknown): value is TrustView {
  return (
    isRecord(value) &&
    typeof value.serverFingerprint === 'string' &&
    Array.isArray(value.devices) &&
    value.devices.every(isDevice)
  )
}

/** A management response that the page could not use. */
class RequestFailure extends Error {
  constructor(
    readonly status: number,
    message?: string,
  ) {
    super(message ?? '')
  }
}

function responseError(status: number, body: unknown): RequestFailure {
  const error = isRecord(body) && isRecord(body.error) ? body.error : undefined
  const message =
    typeof error?.message === 'string' && error.message.trim() !== '' ? error.message : undefined
  return new RequestFailure(status, message)
}

async function readView(response: Response): Promise<TrustView> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new RequestFailure(response.status)
  }
  if (!response.ok) throw responseError(response.status, body)
  if (!isRecord(body) || body.ok !== true || !isTrustView(body.view)) {
    throw new RequestFailure(response.status)
  }
  return body.view
}

async function fetchView(signal: AbortSignal): Promise<TrustView> {
  const response = await fetch(PATH, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
    signal,
  })
  return readView(response)
}

async function submitDecision(fingerprint: string, action: Decision): Promise<TrustView> {
  const response = await fetch(PATH, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      [ACTION_HEADER]: ACTION_HEADER_VALUE,
    },
    body: JSON.stringify({ fingerprint, action }),
  })
  return readView(response)
}

/** Localized failure text for a load or action attempt. */
function describeFailure(t: Translate, error: unknown): string {
  if (error instanceof RequestFailure) {
    if (error.status === 401 || error.status === 403) return t('unauthorized')
    if (error.message !== '') return error.message
    return `${t('noDecision')} HTTP ${error.status}`
  }
  if (error instanceof Error && error.message.trim() !== '') return error.message
  return t('unexpectedResponse')
}

function deviceName(device: Device, t: Translate): string {
  return device.lastDisplayName.trim() === '' ? t('unnamed') : device.lastDisplayName
}

type ConfirmState = { readonly fingerprint: string; readonly action: Decision }

interface DeviceRowProps {
  readonly device: Device
  readonly t: Translate
  readonly busy: string | null
  readonly confirm: ConfirmState | null
  readonly onAsk: (fingerprint: string, action: Decision) => void
  readonly onCancel: () => void
  readonly onConfirm: (fingerprint: string, action: Decision) => void
}

function DeviceRow({ device, t, busy, confirm, onAsk, onCancel, onConfirm }: DeviceRowProps) {
  const name = deviceName(device, t)
  const asking = confirm?.fingerprint === device.fingerprint ? confirm.action : undefined
  const rowBusy = busy !== null && busy.startsWith(`${device.fingerprint}:`)
  const action = (verb: Decision): string =>
    `rh-btn${verb === 'trust' ? ' rh-btn-primary' : verb === 'block' || verb === 'revoke' ? ' rh-btn-danger' : ''}`
  return (
    <li className="rh-row">
      <div className="rh-row-head">
        <span className="rh-dot" data-online={device.online} aria-hidden="true" />
        <span className="rh-name">{name}</span>
        <span className={`rh-chip rh-chip-${device.status}`}>
          {t(GROUPS.find((group) => group.status === device.status)!.copy)}
        </span>
        <span className="rh-online">{device.online ? t('online') : t('offline')}</span>
      </div>
      <div>
        <span className="rh-label">{t('agentFingerprint')} </span>
        <code className="rh-device-id">{device.fingerprint}</code>
      </div>
      <div className="rh-meta">
        <span>
          <span className="rh-meta-label">{t('firstSeen')}</span> {formatTime(device.firstSeenAt)}
        </span>
        <span>
          <span className="rh-meta-label">{t('lastSeen')}</span> {formatTime(device.lastSeenAt)}
        </span>
        {device.lastConnectedAt !== undefined && (
          <span>
            <span className="rh-meta-label">{t('lastConnected')}</span> {formatTime(device.lastConnectedAt)}
          </span>
        )}
      </div>
      <div className="rh-actions">
        {asking === undefined ? (
          ACTIONS[device.status].map((verb) => (
            <button
              key={verb}
              type="button"
              className={action(verb)}
              disabled={busy !== null}
              onClick={() => {
                onAsk(device.fingerprint, verb)
              }}
            >
              {t(ACTION_COPY[verb])}
            </button>
          ))
        ) : (
          <>
            <span className="rh-confirm-text">
              {t(CONFIRM_COPY[asking], { name, fingerprint: device.fingerprint })}
            </span>
            <button
              type="button"
              className={
                asking === 'ignore' || asking === 'unblock' ? 'rh-btn rh-btn-primary' : action(asking)
              }
              disabled={busy !== null}
              onClick={() => {
                onConfirm(device.fingerprint, asking)
              }}
            >
              {rowBusy ? t('working') : t('confirm')}
            </button>
            <button autoFocus type="button" className="rh-btn" disabled={busy !== null} onClick={onCancel}>
              {t('cancel')}
            </button>
          </>
        )}
      </div>
    </li>
  )
}

/** The navigation glyph for this section, matching icon.svg. */
function ReverseHostGlyph({ size }: { readonly size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
      <rect x="5" y="9" width="17" height="18" rx="3.5" stroke="currentColor" strokeWidth="2" />
      <circle cx="10.5" cy="15" r="1.4" fill="currentColor" />
      <path
        d="M21 23h10m0 0-3.5-3.5M31 23l-3.5 3.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

const STYLE = `
.rh-section { display:flex; flex-direction:column; gap:20px; max-width:720px; color:var(--dsw-alias-label-primary); }
.rh-head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; }
.rh-title { margin:0; font-size:16px; line-height:24px; font-weight:500; }
.rh-intro { margin:6px 0 0; font-size:14px; line-height:22px; color:var(--dsw-alias-label-secondary); }
.rh-btn { box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; height:28px; padding:0 10px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:6px; background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:12px; line-height:18px; cursor:pointer; white-space:nowrap; }
.rh-btn:disabled { cursor:not-allowed; opacity:.45; }
.rh-btn:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
@media (hover:hover) { .rh-btn:not(:disabled):hover { background:var(--dsw-alias-bg-layer-2); } }
.rh-btn-primary { background:var(--dsw-alias-brand-primary); border-color:transparent; color:var(--dsw-alias-label-primary-foreground); }
@media (hover:hover) { .rh-btn-primary:not(:disabled):hover { background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-brand-primary)); } }
.rh-btn-danger { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,var(--dsw-alias-border-l2)); }
.rh-fingerprint { display:flex; align-items:center; gap:12px; padding:12px 14px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-bg-layer-1); }
.rh-fingerprint > div { display:flex; flex-direction:column; gap:3px; min-width:0; flex:1; }
.rh-label { font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.rh-code,.rh-device-id { font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace); font-size:12px; line-height:18px; overflow-wrap:anywhere; }
.rh-code { color:var(--dsw-alias-label-primary); }
.rh-group { display:flex; flex-direction:column; gap:10px; }
.rh-group-title { display:flex; align-items:center; gap:8px; margin:0; font-size:13px; line-height:20px; font-weight:500; color:var(--dsw-alias-label-primary); }
.rh-count { font-size:11px; line-height:16px; padding:0 6px; border-radius:999px; color:var(--dsw-alias-label-secondary); background:var(--dsw-alias-bg-layer-2); }
.rh-rows { display:flex; flex-direction:column; gap:10px; margin:0; padding:0; list-style:none; }
.rh-row { display:flex; flex-direction:column; gap:8px; padding:12px 14px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-bg-layer-1); }
.rh-row-head { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.rh-dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--dsw-alias-state-idle-primary); }
.rh-dot[data-online="true"] { background:var(--dsw-alias-state-success-primary); }
.rh-name { font-size:14px; line-height:22px; font-weight:500; overflow-wrap:anywhere; }
.rh-online { font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); margin-left:auto; }
.rh-row .rh-chip { color:var(--dsw-alias-label-primary); font-size:11px; font-weight:500; line-height:17px; padding:1px 6px; border-radius:999px; border:0.5px solid var(--dsw-alias-border-l2); }
.rh-chip-pending { color:var(--dsw-alias-state-warn-primary); border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 40%,var(--dsw-alias-border-l2)); background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent); }
.rh-chip-trusted { color:var(--dsw-alias-state-success-primary); border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,var(--dsw-alias-border-l2)); background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent); }
.rh-chip-blocked { color:var(--dsw-alias-state-error-primary); border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,var(--dsw-alias-border-l2)); background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent); }
.rh-device-id { display:block; color:var(--dsw-alias-label-primary); user-select:all; text-wrap:balance; }
.rh-meta { display:flex; flex-wrap:wrap; gap:4px 14px; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.rh-meta-label { color:var(--dsw-alias-label-secondary); }
.rh-actions { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
.rh-confirm-text { font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); margin-right:2px; overflow-wrap:anywhere; }
.rh-alert { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; padding:8px 10px; border-radius:8px; border:0.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,var(--dsw-alias-border-l2)); background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent); color:var(--dsw-alias-state-error-primary); font-size:12px; line-height:18px; }
.rh-empty { padding:24px 16px; border:0.5px dashed var(--dsw-alias-border-l2); border-radius:12px; text-align:center; font-size:13px; line-height:20px; color:var(--dsw-alias-label-secondary); }
.rh-muted { margin:0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.rh-hint { margin:0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
@media (max-width:560px) { .rh-head { flex-direction:column; } .rh-fingerprint { flex-wrap:wrap; } }
`

interface SectionProps {
  readonly t: Translate
}

/** One settings page: server fingerprint, device groups, and signed-off actions. */
export function ReverseHostSection({ t }: SectionProps) {
  const [view, setView] = useState<TrustView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const [copied, setCopied] = useState(false)
  const abort = useRef<AbortController | null>(null)
  const sequence = useRef(0)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = useCallback(
    async (silent: boolean) => {
      abort.current?.abort()
      const controller = new AbortController()
      abort.current = controller
      const current = ++sequence.current
      if (!silent) setLoading(true)
      try {
        const next = await fetchView(controller.signal)
        if (current !== sequence.current) return
        setView(next)
        setError(null)
      } catch (failure) {
        if (controller.signal.aborted || current !== sequence.current) return
        setError(t('loadFailed', { detail: describeFailure(t, failure) }))
      } finally {
        if (current === sequence.current) setLoading(false)
      }
    },
    [t],
  )

  useEffect(() => {
    void load(false)
    return () => {
      abort.current?.abort()
    }
  }, [load])

  useEffect(() => {
    const timer = setInterval(() => {
      void load(true)
    }, REFRESH_MS)
    return () => {
      clearInterval(timer)
    }
  }, [load])

  useEffect(
    () => () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    },
    [],
  )

  const copyFingerprint = useCallback(
    async (text: string) => {
      try {
        if (navigator.clipboard === undefined) throw new Error('clipboard unavailable')
        await navigator.clipboard.writeText(text)
        setCopied(true)
        if (copyTimer.current !== null) clearTimeout(copyTimer.current)
        copyTimer.current = setTimeout(() => {
          setCopied(false)
        }, COPIED_MS)
      } catch {
        setCopied(false)
        setError(t('copyFailed'))
      }
    },
    [t],
  )

  const apply = useCallback(
    async (fingerprint: string, action: Decision) => {
      setBusy(`${fingerprint}:${action}`)
      setError(null)
      try {
        const next = await submitDecision(fingerprint, action)
        sequence.current += 1
        setView(next)
        setConfirm(null)
      } catch (failure) {
        setError(t('actionFailed', { detail: describeFailure(t, failure) }))
      } finally {
        setBusy(null)
      }
    },
    [t],
  )

  const devices = view?.devices ?? []
  const groups = GROUPS.map((group) => ({
    ...group,
    devices: devices
      .filter((device) => device.status === group.status)
      .sort((left, right) => right.lastSeenAt - left.lastSeenAt),
  }))
  const visible = groups.some((group) => group.devices.length > 0)

  return (
    <section className="rh-section" aria-busy={loading || busy !== null}>
      <style>{STYLE}</style>
      <header className="rh-head">
        <div>
          <h2 className="rh-title">{t('title')}</h2>
          <p className="rh-intro">{t('intro')}</p>
        </div>
        <button
          type="button"
          className="rh-btn"
          disabled={loading || busy !== null}
          onClick={() => {
            void load(false)
          }}
        >
          {loading ? t('refreshing') : t('refresh')}
        </button>
      </header>
      {view !== null && (
        <div className="rh-fingerprint">
          <div>
            <span className="rh-label">{t('serverFingerprint')}</span>
            <code className="rh-code">{view.serverFingerprint}</code>
          </div>
          <button
            type="button"
            aria-live="polite"
            className="rh-btn"
            onClick={() => {
              void copyFingerprint(view.serverFingerprint)
            }}
          >
            {copied ? t('copied') : t('copy')}
          </button>
        </div>
      )}
      {error !== null && (
        <div className="rh-alert" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="rh-btn"
            disabled={busy !== null}
            onClick={() => {
              void load(false)
            }}
          >
            {t('refresh')}
          </button>
        </div>
      )}
      {view === null && loading && <p className="rh-muted">{t('loading')}</p>}
      {view !== null && !visible && !loading && <p className="rh-empty">{t('empty')}</p>}
      {groups
        .filter((group) => group.devices.length > 0)
        .map((group) => (
          <div className="rh-group" key={group.status}>
            <h3 className="rh-group-title">
              {t(group.copy)}
              <span className="rh-count">{group.devices.length}</span>
            </h3>
            <ul className="rh-rows">
              {group.devices.map((device) => (
                <DeviceRow
                  key={device.fingerprint}
                  device={device}
                  t={t}
                  busy={busy}
                  confirm={confirm}
                  onAsk={(fingerprint, action) => {
                    setConfirm({ fingerprint, action })
                  }}
                  onCancel={() => {
                    setConfirm(null)
                  }}
                  onConfirm={(fingerprint, action) => {
                    void apply(fingerprint, action)
                  }}
                />
              ))}
            </ul>
          </div>
        ))}
      <p className="rh-hint">{t('pendingHint')}</p>
    </section>
  )
}

/** Services this Client module waits for before `apply` runs. */
export const inject = ['slots', 'locale']

/**
 * Register the settings page and its copy.
 * @param ctx - the shell's Client context for this package.
 */
export function apply(ctx: ClientContext): void {
  const t = ctx.locale.bind(NS)
  const dictionaries = { en: EN, zh: ZH }
  ctx.effect(() => ctx.locale.register(NS, dictionaries), 'reverse-host: locale dictionaries')
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'reverse-host',
        order: 40,
        label: () => t('nav'),
        locale: NS,
      },
      ReverseHostSection,
    ),
  )
  ctx.slots.inject('settings.section.icon', () =>
    ctx.slots.register(
      {
        name: 'settings.section.icon',
        id: 'reverse-host',
      },
      ReverseHostGlyph,
    ),
  )
}

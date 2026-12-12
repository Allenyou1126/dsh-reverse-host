import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { loadConfig, type AgentConfig } from './config.ts'
import { checkRuntime, serveDaemon } from './runtime.ts'
import { loadIdentity, type Identity } from '../../protocol/src/identity.ts'
import { isNonce, nonce, prove } from '../../protocol/src/auth.ts'
import {
  binaryStream,
  send,
  receive,
  parse,
  socketOptions,
  version,
  timeout,
} from '../../protocol/src/wire.ts'

declare const AGENT_VERSION: string
class Fatal extends Error {}
const message = (e: unknown) => (e instanceof Error ? e.message : 'Connection failed')

async function connect(
  config: AgentConfig,
  identity: Identity,
  signal: AbortSignal,
  session = '',
  request = '',
) {
  signal.throwIfAborted()
  const url = config.server.replace(/\/$/, '') + (session ? '/channel' : '/control')
  const ws = new WebSocket(url, { ...socketOptions, handshakeTimeout: timeout, rejectUnauthorized: true })
  const stop = () => ws.terminate()
  signal.addEventListener('abort', stop, { once: true })
  ws.on('error', stop)
  ws.once('close', () => signal.removeEventListener('abort', stop))
  const timer = setTimeout(stop, timeout).unref()
  try {
    await once(ws, 'open', { signal })
    const hello = { version, nonce: nonce(), session, request }
    send(ws, hello)
    const offer = await receive(ws)
    let proof
    try {
      proof = prove(identity, config.trustedFingerprints, config.displayName, hello, offer)
    } catch (err) {
      throw new Fatal(message(err))
    }
    send(ws, proof)
    const reply = await receive(ws)
    return { ws, reply }
  } catch (err) {
    stop()
    if (err instanceof Error && 'code' in err) {
      if (err.code === 4406) throw new Fatal('Incompatible reverse transport version')
      if (err.code === 4400 && !session) throw new Fatal('Server refused identity proof')
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function runSession(
  config: AgentConfig,
  identity: Identity,
  outer: AbortSignal,
  report: (text: string) => void,
) {
  const { ws, reply } = await connect(config, identity, outer)
  const lifetime = new AbortController()
  const channels = new Map<string, AbortController>()
  const jobs = new Set<Promise<void>>()
  let fatal: Error | undefined
  let watchdog: NodeJS.Timeout | undefined
  try {
    if (reply.status === 'pending' || reply.status === 'busy') return reply.status as 'pending' | 'busy'
    if (reply.status !== 'accepted' || !isNonce(reply.session))
      throw new Fatal('Server denied enrollment or blocked this identity')
    const session = reply.session
    report('Connected to DeepSeek Harness')
    const expired = () => ws.terminate()
    watchdog = setTimeout(expired, 65_000).unref()
    ws.on('ping', () => watchdog?.refresh())
    const open = async (request: string, grace: number, signal: AbortSignal) => {
      const data = await connect(config, identity, signal, session, request)
      try {
        if (data.reply.status !== 'ready') throw new Fatal('Data channel refused')
        signal.throwIfAborted()
        const stream = binaryStream(data.ws)
        await serveDaemon(stream, config, grace, signal)
      } finally {
        data.ws.terminate()
      }
    }
    ws.on('message', (data, binary) => {
      try {
        const { type, request, killGraceMs } = parse(data, binary)
        if (!isNonce(request)) throw Error('Invalid channel ID')
        if (type === 'cancel') {
          channels.get(request)?.abort()
          return
        }
        if (
          type !== 'open' ||
          !Number.isSafeInteger(killGraceMs) ||
          killGraceMs < 1 ||
          channels.has(request) ||
          channels.size >= 16
        )
          throw Error('Invalid channel request')
        const abort = new AbortController()
        channels.set(request, abort)
        const signal = AbortSignal.any([outer, lifetime.signal, abort.signal])
        // Node timeouts above signed int32 otherwise collapse to 1 ms.
        const job = open(request, Math.min(killGraceMs, 2_147_483_647), signal)
          .catch((e) => {
            if (e instanceof Fatal) {
              fatal = e
              ws.terminate()
            } else if (!signal.aborted) console.error('Channel ended:', message(e))
          })
          .finally(() => {
            channels.delete(request)
            jobs.delete(job)
          })
        jobs.add(job)
      } catch (e) {
        fatal = new Fatal(message(e))
        ws.terminate()
      }
    })
    const code = await new Promise<number>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) resolve(1006)
      else ws.once('close', resolve)
    })
    if (fatal) throw fatal
    if (code === 4403 || code === 4401) throw new Fatal('Agent authorization revoked')
    return 'disconnected'
  } finally {
    clearTimeout(watchdog)
    lifetime.abort()
    ws.terminate()
    await Promise.allSettled(jobs)
  }
}

async function main(argv: string[]) {
  if (argv.includes('--version')) return console.log(AGENT_VERSION)
  if (argv.includes('--help') || argv.includes('-h'))
    return console.log(`dsh-reverse-agent [-c, --config FILE]
  --server WSS_URL --trusted-fingerprint SHA256:... (repeatable)
  --display-name NAME --identity-file PATH --state-dir DIR --cwd DIR --ripgrep PATH
  --no-reconnect --reconnect-initial-delay MS --reconnect-max-delay MS --log-level LEVEL`)
  checkRuntime()
  const config = await loadConfig(argv)
  const identity = loadIdentity(config)
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => stop.abort())
  const { signal } = stop
  const { enabled, initialDelay, maxDelay } = config.reconnect
  let backoff = initialDelay
  console.error(`Agent fingerprint: ${identity.fingerprint}`)
  while (!signal.aborted) {
    let wait = backoff
    try {
      const result = await runSession(config, identity, signal, (text) => {
        backoff = initialDelay
        if (config.logLevel === 'info' || config.logLevel === 'debug') console.error(text)
      })
      if (result === 'pending') {
        console.error('Waiting for approval in DSH settings; compare the full fingerprint.')
        wait = 15_000
      } else if (result === 'busy') console.error('This identity is already connected')
      else wait = initialDelay
    } catch (e) {
      if (signal.aborted) break
      if (e instanceof Fatal || !enabled) throw e
      console.error('Connection error:', message(e))
    }
    if (signal.aborted) break
    if (!enabled) throw Error('Disconnected and reconnect disabled')
    await delay(wait, undefined, { signal }).catch((e) => {
      if (!signal.aborted) throw e
    })
    backoff = Math.min(maxDelay, backoff * 2)
  }
}
main(process.argv.slice(2)).catch((error) => {
  console.error(message(error))
  process.exitCode = 1
})

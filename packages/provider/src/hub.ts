import { WebSocket, WebSocketServer } from 'ws'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { ExecHostChannel, ExecHostOpenContext, ExecHostRegistry } from '@deepseek-ai/dsh-exec-host'
import { authenticate, issue, nonce, isNonce, type Hello } from '../../protocol/src/auth.ts'
import { loadIdentity, type Identity } from '../../protocol/src/identity.ts'
import { binaryStream, send, receive, socketOptions, timeout, version } from '../../protocol/src/wire.ts'
import { TrustStore } from './store.ts'
import type { Decision, Management } from './contracts.ts'

type Registry = Pick<ExecHostRegistry, 'handle' | 'register'>
interface Session {
  id: string
  socket: WebSocket
  unregister?: () => void
  pending: Map<string, { accept: (ws: WebSocket) => void; cancel: () => void }>
  channels: Set<WebSocket>
}

function close(ws: WebSocket, code: number, reason: string) {
  if (ws.readyState !== WebSocket.OPEN) return
  ws.close(code, reason)
  const timer = setTimeout(() => ws.terminate(), 2000).unref()
  ws.once('close', () => clearTimeout(timer))
}

function channel(ws: WebSocket, session: Session): ExecHostChannel {
  const stream = binaryStream(ws)
  session.channels.add(ws)
  const ended = new Promise<Error>((resolve) =>
    ws.once('close', (code) => {
      session.channels.delete(ws)
      resolve(Error(`Reverse execution channel ended (${code})`))
    }),
  )
  return {
    input: stream,
    output: stream,
    security: { kind: 'authenticated-transport' },
    ended,
    close: () => close(ws, 1000, 'Released'),
  }
}

export class ReverseHub implements Management {
  private readonly identity: Identity
  private readonly store: TrustStore
  private readonly registry: Registry
  private readonly sessions = new Map<string, Session>()
  private readonly attempts = new Map<string, { count: number; reset: number }>()
  private readonly wss = new WebSocketServer({ noServer: true, ...socketOptions })
  private readonly heartbeat: NodeJS.Timeout
  private disposed = false

  constructor(registry: Registry, stateDir: string) {
    this.registry = registry
    this.identity = loadIdentity({ stateDir })
    this.store = new TrustStore(stateDir)
    const awaiting = new WeakSet<WebSocket>()
    this.wss.on('connection', (ws) => ws.on('pong', () => awaiting.delete(ws)))
    this.heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.readyState !== WebSocket.OPEN) continue
        if (awaiting.has(ws)) {
          ws.terminate()
          continue
        }
        awaiting.add(ws)
        ws.ping()
      }
      for (const [ip, item] of this.attempts) if (item.reset <= Date.now()) this.attempts.delete(ip)
    }, 20_000).unref()
  }

  snapshot() {
    return {
      serverFingerprint: this.identity.fingerprint,
      devices: this.store.list().map((device) => ({
        ...device,
        online: this.sessions.has(device.fingerprint),
      })),
    }
  }
  async decide(id: string, action: Decision) {
    this.store.decide(id, action)
    const session = this.sessions.get(id)
    if (session && this.store.status(id) !== 'trusted')
      this.drop(id, session, action === 'block' ? 4403 : 4401)
  }
  private drop(id: string, session: Session, code: number) {
    if (this.sessions.get(id) !== session) return
    this.sessions.delete(id)
    for (const wait of session.pending.values()) wait.cancel()
    for (const data of session.channels) data.terminate()
    session.unregister?.()
    close(session.socket, code, 'Session closed')
  }
  dispose() {
    this.disposed = true
    clearInterval(this.heartbeat)
    for (const [id, session] of this.sessions) this.drop(id, session, 1001)
    for (const ws of this.wss.clients) ws.terminate()
    this.wss.close()
  }

  upgrade(data: boolean, req: IncomingMessage, socket: Duplex, head: Buffer) {
    // This protocol is for CLI clients, not browser pages. Never trust forwarded IPs.
    const ip = req.socket.remoteAddress ?? 'unknown'
    const now = Date.now()
    let limits = this.attempts.get(ip)
    if (!limits || limits.reset <= now) {
      if (this.attempts.size >= 2048) return void socket.destroy()
      limits = { count: 0, reset: now + 60_000 }
      this.attempts.set(ip, limits)
    }
    if (this.disposed || req.headers.origin || this.wss.clients.size >= 512 || ++limits.count > 240) {
      socket.destroy()
      return
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => ws.terminate())
      this.wss.emit('connection', ws, req)
      const timer = setTimeout(() => ws.terminate(), timeout).unref()
      this.handshake(ws, data)
        .catch(() => close(ws, 4400, 'Authentication failed'))
        .finally(() => clearTimeout(timer))
    })
  }

  private async handshake(ws: WebSocket, data: boolean) {
    const first = await receive(ws)
    if (first.version !== version) return close(ws, 4406, 'Incompatible transport')
    const hello: Hello = first
    if (
      data ? !isNonce(hello.session) || !isNonce(hello.request) : hello.session !== '' || hello.request !== ''
    )
      throw Error('Wrong route')
    const offer = issue(this.identity, hello)
    send(ws, offer)
    const peer = authenticate(hello, offer, await receive(ws))
    if (this.disposed || ws.readyState !== WebSocket.OPEN) return
    const id = peer.fingerprint
    const existing = this.sessions.get(id)
    if (data) {
      const pending = existing?.pending.get(hello.request)
      if (!existing || existing.id !== hello.session || !pending || this.store.status(id) !== 'trusted')
        throw Error('Unexpected channel')
      return pending.accept(ws)
    }
    const status = this.store.observe(peer.publicKey, peer.displayName)
    if (status !== 'trusted') {
      send(ws, { status })
      return close(ws, status === 'blocked' ? 4403 : 4401, status)
    }
    if (existing) {
      send(ws, { status: 'busy' })
      return close(ws, 4409, 'Already connected')
    }
    this.store.connected(id)
    const session: Session = { socket: ws, id: nonce(), pending: new Map(), channels: new Set() }
    this.sessions.set(id, session)
    ws.once('close', () => this.drop(id, session, 1001))
    ws.on('message', () => ws.terminate())
    try {
      send(ws, { status: 'accepted', session: session.id })
      const handle = this.registry.handle(`reverse-${Buffer.from(id.slice(7), 'base64').toString('hex')}`)
      session.unregister = this.registry.register(
        { handle, displayName: peer.displayName },
        {
          open: (context) => this.open(id, session, context),
        },
      )
    } catch (err) {
      this.drop(id, session, 1011)
      throw err
    }
  }

  private async open(
    id: string,
    session: Session,
    { signal, killGraceMs }: ExecHostOpenContext,
  ): Promise<ExecHostChannel> {
    signal.throwIfAborted()
    if (this.sessions.get(id) !== session || session.socket.readyState !== WebSocket.OPEN)
      throw Error('Agent offline')
    const request = nonce()
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener('abort', cancel)
        session.pending.delete(request)
      }
      const cancel = () => {
        cleanup()
        if (session.socket.readyState === WebSocket.OPEN) send(session.socket, { type: 'cancel', request })
        reject(signal.reason ?? Error('Reverse connection ended'))
      }
      session.pending.set(request, {
        cancel,
        accept: (ws) => {
          cleanup()
          try {
            send(ws, { status: 'ready' })
            resolve(channel(ws, session))
          } catch (err) {
            reject(err)
            ws.terminate()
          }
        },
      })
      signal.addEventListener('abort', cancel, { once: true })
      try {
        send(session.socket, { type: 'open', request, killGraceMs })
      } catch (err) {
        cleanup()
        reject(err)
      }
    })
  }
}

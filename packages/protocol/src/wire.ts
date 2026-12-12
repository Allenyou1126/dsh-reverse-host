import { WebSocket, createWebSocketStream, type RawData } from 'ws'

export const socketOptions = {
  perMessageDeflate: false,
  allowSynchronousEvents: false,
  maxPayload: 4 * 1024 * 1024,
}
export const version = 1
export const timeout = 10_000
export function send(ws: WebSocket, message: object) {
  if (ws.readyState !== WebSocket.OPEN) throw Error('Socket closed')
  ws.send(JSON.stringify(message))
}
export function parse(data: RawData, binary: boolean) {
  if (binary || !Buffer.isBuffer(data) || data.length > 4096) throw Error('Invalid control frame')
  const obj = JSON.parse(data.toString('utf8'))
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw Error('Expected message object')
  return obj
}
// One exchange at a time. ws dispatches the next frame on a separate turn.
export function receive(ws: WebSocket) {
  return new Promise<ReturnType<typeof parse>>((resolve, reject) => {
    function cleanup() {
      ws.off('message', message)
      ws.off('close', close)
    }
    function message(data: RawData, binary: boolean) {
      cleanup()
      try {
        resolve(parse(data, binary))
      } catch (e) {
        reject(e)
      }
    }
    function close(code?: number) {
      cleanup()
      reject(Object.assign(Error('Disconnected during authentication'), { code }))
    }
    ws.once('message', message)
    ws.once('close', close)
    if (ws.readyState !== WebSocket.OPEN) close()
  })
}
export function binaryStream(ws: WebSocket) {
  ws.on('message', (_data, binary) => {
    if (!binary) ws.terminate()
  })
  const stream = createWebSocketStream(ws)
  // The registry/child can finish attaching listeners after a peer disconnects.
  stream.on('error', () => ws.terminate())
  return stream
}

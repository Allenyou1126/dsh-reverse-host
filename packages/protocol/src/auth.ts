import { createPublicKey, randomBytes, sign, verify } from 'node:crypto'
import { fingerprint, type Identity } from './identity.ts'

export const nonce = () => randomBytes(32).toString('base64url')
export const isNonce = (x: unknown): x is string => typeof x === 'string' && /^[\w-]{43}$/.test(x)
export interface Hello {
  nonce: string
  session: string
  request: string
}
interface Offer {
  nonce: string
  publicKey: string
  signature: string
}
interface Proof {
  displayName: string
  publicKey: string
  signature: string
}

// Use a domain-separated transcript, not the received JSON serialization.
function transcript(
  role: 'client' | 'server',
  hello: Hello,
  server: Omit<Offer, 'signature'>,
  client?: Omit<Proof, 'signature'>,
) {
  const channel = hello.session !== '' || hello.request !== ''
  if (
    !isNonce(hello.nonce) ||
    !isNonce(server.nonce) ||
    (channel && (!isNonce(hello.session) || !isNonce(hello.request)))
  )
    throw Error('Invalid challenge')
  if (
    client &&
    (typeof client.displayName !== 'string' ||
      !client.displayName.trim() ||
      client.displayName.length > 128 ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(client.displayName))
  )
    throw Error('Invalid display name')
  const fields = [
    'dsh-reverse/1',
    role,
    channel ? 'channel' : 'control',
    hello.session,
    hello.request,
    hello.nonce,
    server.nonce,
    server.publicKey,
  ]
  if (client) fields.push(client.publicKey, client.displayName)
  return Buffer.concat(
    fields.map((field) => {
      if (typeof field !== 'string') throw Error('Invalid transcript field')
      const bytes = Buffer.from(field, 'utf8')
      const size = Buffer.alloc(4)
      size.writeUInt32BE(bytes.length)
      return Buffer.concat([size, bytes])
    }),
  )
}

function check(key: string, signature: string, message: Buffer) {
  const id = fingerprint(key)
  if (
    typeof signature !== 'string' ||
    !/^[\w-]{86}$/.test(signature) ||
    !verify(
      null,
      message,
      createPublicKey({ format: 'der', type: 'spki', key: Buffer.from(key, 'base64') }),
      Buffer.from(signature, 'base64url'),
    )
  ) {
    throw Error('Invalid identity signature')
  }
  return id
}

export function issue(server: Identity, hello: Hello): Offer {
  const offer = { nonce: nonce(), publicKey: server.publicKey }
  return {
    ...offer,
    signature: sign(null, transcript('server', hello, offer), server.privateKey).toString('base64url'),
  }
}

export function prove(
  client: Identity,
  pins: string[],
  displayName: string,
  hello: Hello,
  offer: Offer,
): Proof {
  const pin = check(offer.publicKey, offer.signature, transcript('server', hello, offer))
  if (!pins.includes(pin)) throw Error(`Untrusted server identity: ${pin}`)
  const proof = { displayName, publicKey: client.publicKey }
  const signature = sign(null, transcript('client', hello, offer, proof), client.privateKey).toString(
    'base64url',
  )
  return { ...proof, signature }
}

export function authenticate(hello: Hello, offer: Offer, proof: Proof) {
  const id = check(proof.publicKey, proof.signature, transcript('client', hello, offer, proof))
  return { fingerprint: id, publicKey: proof.publicKey, displayName: proof.displayName }
}

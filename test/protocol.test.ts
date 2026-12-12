import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { issue, prove, authenticate, nonce } from '../packages/protocol/src/auth.ts'
import { fingerprint } from '../packages/protocol/src/identity.ts'

function keys() {
  const { privateKey, publicKey: key } = generateKeyPairSync('ed25519')
  const publicKey = key.export({ format: 'der', type: 'spki' }).toString('base64')
  return { privateKey, publicKey, fingerprint: fingerprint(publicKey) }
}

test('client rejects wrong pin, substituted challenge and nonce replay before exposing its identity', () => {
  const server = keys(),
    client = keys()
  const hello = { nonce: nonce(), session: '', request: '' }
  const offer = issue(server, hello)
  const respond = (pin: string, challenge = offer, req = hello) =>
    prove(client, [pin], 'work', req, challenge)
  assert.throws(() => respond(client.fingerprint))
  assert.throws(() => respond(server.fingerprint, { ...offer, nonce: nonce() }))
  assert.throws(
    () => respond(server.fingerprint, { ...offer, publicKey: [] as never }),
    /Invalid transcript field/,
  )
  assert.throws(() => respond(server.fingerprint, offer, { ...hello, nonce: nonce() }))
  assert.throws(() => prove(client, [server.fingerprint], 'x\nforge', hello, offer))
  assert.equal(authenticate(hello, offer, respond(server.fingerprint)).fingerprint, client.fingerprint)
})

test('signature binds role, name, device, both nonces, session and channel request', () => {
  const server = keys(),
    client = keys()
  const hello = { nonce: nonce(), session: nonce(), request: nonce() }
  const offer = issue(server, hello)
  const proof = prove(client, [server.fingerprint], 'box', hello, offer)
  assert.equal(authenticate(hello, offer, proof).displayName, 'box')
  for (const change of [
    { displayName: 'other' },
    { publicKey: server.publicKey },
    { signature: offer.signature },
  ]) {
    assert.throws(() => authenticate(hello, offer, { ...proof, ...change }))
  }
  for (const change of [
    { session: nonce() },
    { request: nonce() },
    { session: '', request: '' },
    { nonce: nonce() },
  ]) {
    assert.throws(() => authenticate({ ...hello, ...change }, offer, proof))
  }
  assert.throws(() => authenticate(hello, issue(server, hello), proof))
})

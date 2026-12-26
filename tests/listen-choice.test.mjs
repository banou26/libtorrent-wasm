// The TCP listen can wait for a person. Keep real UDP, TCP and a real engine, but hold the listen until the test answers.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { createSession, reserveListenPort } from '../build/index.js'
import { countingHost } from './rig/counting-host.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, done, fixture, startEngine, startSeeder, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

const denied = 'Incoming connections on this device were not allowed'
const unavailable = 'Incoming connections on this device are unavailable'

const choice = async (t, refuseNow = false, reason = denied) => {
  const defer = teardown(t)
  const fx = fixture(defer, MiB)
  const host = countingHost()
  const asks = []
  host.net.createServer = () => {
    const server = net.createServer()
    const listen = server.listen.bind(server)
    const close = server.close.bind(server)
    server.listen = (port) => {
      const ask = {
        port, closed: false,
        yes: () => listen(port, '127.0.0.1'),
        mismatch: () => {
          server.address = () => ({ port: port === 41000 ? 41001 : 41000, address: '127.0.0.1', family: 'IPv4' })
          server.emit('listening')
        },
        no: () => server.emit('error', Object.assign(new Error(reason), { name: 'RelayUnavailableError' })),
      }
      server.close = () => { ask.closed = true; return close() }
      asks.push(ask)
      if (refuseNow) queueMicrotask(ask.no)
      return server
    }
    return server
  }
  const starting = startEngine(defer, fx.root, { host, reserveListenPort: true })
  await waitFor('the first listen', () => asks.length, 5000)
  // Release a stalled start too so its teardown always runs.
  const late = setTimeout(() => asks[0].yes(), 2000)
  const { session, running } = await starting.finally(() => clearTimeout(late))
  const tcp = () => session.reachable().listeners.find(l => l.transport === 'tcp')
  return { session, running, fx, asks, tcp, defer }
}

test('a session runs while one TCP listen waits, then accepts on the same port', async t => {
  const { session, running, fx, asks, tcp, defer } = await choice(t)
  const began = Date.now()
  const port = session.reachable().port
  assert.ok(port)
  assert.equal(asks[0].port, port)
  assert.equal(tcp().up, false, 'the session waited for the answer or counted an unanswered listen as open')
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))
  assert.ok(session.reachable().portOpen, 'UDP is already available')
  const seed = await startSeeder(defer, fx)
  const [a, b] = streamPipe()
  seed.session.addPeerStream(seed.handle, a)
  session.addPeerStream(handle, b)
  await waitFor('a download while the question is open', () => done(session, handle), 10000)
  // The old reservation timer closed the server at 8 s.
  await sleep(Math.max(0, 8200 - (Date.now() - began)))
  assert.equal(asks.length, 1)
  assert.equal(asks[0].closed, false)
  asks[0].yes()
  await waitFor('the same port on TCP', () => tcp().up && tcp().port === port, 3000)
  const peer = new ScriptedPeer({ infoHash: fx.meta.infoHash, port })
  defer(() => peer.close())
  await peer.connect()
  await waitFor('the incoming peer', () => session.reachable().inbound === 1, 3000)
  assert.equal(asks.length, 1)
})

test('a late answer on another port is given back without asking again', async t => {
  const { session, asks, tcp } = await choice(t)
  const { port } = asks[0]
  asks[0].mismatch()
  await waitFor('the wrong port to close', () => asks[0].closed, 1500)
  assert.equal(asks.length, 1)
  assert.equal(session.reachable().port, port)
  assert.equal(tcp().up, false)
  assert.equal(tcp().healing, false)
})

test('a device without incoming connections gets one listen request', async t => {
  const { asks, tcp } = await choice(t, true, unavailable)
  assert.equal(asks.length, 1)
  assert.equal(tcp().up, false)
  assert.equal(tcp().healing, false)
})

for (const immediate of [true, false]) {
  test(`a refusal ${immediate ? 'at once' : 'after the session starts'} leaves UDP alone and asks for no other port`, async t => {
    const { session, asks, tcp } = await choice(t, immediate)
    if (!immediate) asks[0].no()
    await sleep(500)
    assert.equal(asks.length, 1)
    assert.equal(session.reachable().port, asks[0].port)
    assert.ok(session.reachable().portOpen)
    assert.equal(tcp().up, false)
    assert.equal(tcp().healing, false)
  })
}

test('ending the session takes back an unanswered listen', async t => {
  const { session, asks, tcp } = await choice(t)
  assert.equal(tcp().up, false)
  session.destroy()
  assert.equal(asks[0].closed, true)
  assert.equal(asks.length, 1)
})

test('a socket that lost its address during the bind leaves no reservation', async () => {
  const udp = new EventEmitter()
  udp.bind = () => queueMicrotask(() => udp.emit('listening'))
  udp.address = () => { throw new Error('no longer bound') }
  let closed = false
  udp.close = () => { closed = true }
  assert.equal(await reserveListenPort({}, { createSocket: () => udp }), null)
  assert.equal(closed, true)
})

test('a failed engine load does not ask for a listener when UDP arrives later', async () => {
  const host = countingHost()
  let asked = false
  let closed = false
  const udp = new EventEmitter()
  udp.bind = () => {}
  udp.close = () => { closed = true }
  udp.address = () => ({ port: 41000 })
  host.dgram.createSocket = () => udp
  host.net.createServer = () => { asked = true; return null }
  const moduleFactory = async () => { throw new Error('could not load the engine') }
  await assert.rejects(createSession({ ...host, moduleFactory }), /could not load/)
  udp.emit('listening')
  await waitFor('the socket to close', () => closed, 2000)
  assert.equal(asked, false)
})

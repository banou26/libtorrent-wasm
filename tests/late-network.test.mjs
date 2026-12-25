// An engine that is older than its network, as on a page that opens before the wifi is there, and names that take their time.

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { offlineHost } from '../build/index.js'
import { waitFor } from './rig/peer-handshake.mjs'
import { dialTcp, startEngine, tempDir, teardown } from './rig/stream-engine.mjs'

const DHT_NODE = '198.51.100.1'
const TRACKER = '198.51.100.2'
const UDP_TRACKER_CONNECT = Buffer.from('0000041727101980', 'hex')

/** A host whose names and udp socket fail while `up` is false. Nothing answers a datagram, each is only written down. */
const lateHost = ({ up = true, names = Promise.resolve() } = {}) => {
  const sockets = new Set()
  const offline = offlineHost()
  const host = {
    up,
    lookups: [],
    /** The info hash of every question to the DHT for a torrent's peers. */
    asked: [],
    /** Every first datagram to a tracker. */
    trackerAsked: 0,
    cut: () => { host.up = false; for (const socket of sockets) socket.emit('close') },
    net: offline.net,
    dnsLookup: async (name) => {
      host.lookups.push(name)
      await names
      if (!host.up) throw new Error('no network')
      return { address: name === 'tracker.test' ? TRACKER : DHT_NODE, family: 4 }
    },
    dgram: {
      createSocket: () => {
        const socket = new EventEmitter()
        let port = 0
        socket.bind = (asked) => setTimeout(() => {
          if (!host.up) { socket.emit('error', new Error('no network')); return }
          port = asked || 40000
          sockets.add(socket)
          socket.emit('listening')
        }, 10)
        socket.address = () => ({ address: '203.0.113.7', port, family: 'IPv4' })
        socket.close = () => { sockets.delete(socket) }
        socket.send = (buffer, offset, length, _port, address) => {
          const packet = Buffer.from(buffer).subarray(offset, offset + length)
          if (address === TRACKER && packet.subarray(0, 8).equals(UDP_TRACKER_CONNECT)) host.trackerAsked++
          const at = packet.indexOf('9:info_hash20:')
          if (at > 0 && packet.includes('9:get_peers')) host.asked.push(packet.subarray(at + 14, at + 34).toString('hex'))
        }
        return socket
      },
    },
  }
  return host
}

const magnet = (hash, tracker) => `magnet:?xt=urn:btih:${hash}${tracker ? `&tr=${encodeURIComponent('udp://tracker.test:6969')}` : ''}`
const [a, b, c] = ['a', 'b', 'c'].map((digit) => digit.repeat(40))

test('a torrent older than the DHT is asked for as soon as the DHT is there', async (t) => {
  const defer = teardown(t)
  let answer
  const host = lateHost({ names: new Promise((resolve) => { answer = resolve }) })
  const { session, running } = await startEngine(defer, tempDir(defer), { host, enableDht: true })
  await Promise.all([a, b, c].map((hash) => running(session.addMagnet(magnet(hash)))))
  assert.deepEqual(host.asked, [])
  answer()
  // one every half second, where libtorrent takes 4 s
  await waitFor('the DHT to be asked for all three', () => [a, b, c].every((hash) => host.asked.includes(hash)), 4_000)
})

test('what could not be looked up without a network is looked up again once it is there', async (t) => {
  const defer = teardown(t)
  const host = lateHost({ up: false })
  const { session } = await startEngine(defer, tempDir(defer), { host, enableDht: true })
  session.addMagnet(magnet(a))
  session.addMagnet(magnet(b, true))
  await waitFor('every name to fail', () => host.lookups.includes('tracker.test') && host.lookups.includes('dht.libtorrent.org'))
  await sleep(500)
  assert.deepEqual([host.asked, host.trackerAsked], [[], 0])
  host.up = true
  // the socket comes back within 2 s
  await waitFor('both torrents to be asked for', () => host.asked.includes(a) && host.asked.includes(b) && host.trackerAsked > 0, 6_000)
})

test('after an outage a torrent that knows nobody asks again at once', async (t) => {
  const defer = teardown(t)
  const host = lateHost()
  const { session } = await startEngine(defer, tempDir(defer), { host, enableDht: true })
  const known = session.addMagnet(magnet(a))
  await waitFor('the DHT to be there', () => host.asked.includes(a))
  dialTcp(session, known, '127.0.0.1', 9)
  host.cut()
  session.addMagnet(magnet(b, true))
  await sleep(1_500)
  host.asked.length = host.trackerAsked = 0
  host.up = true
  await waitFor('it to ask its tracker and the DHT', () => host.asked.includes(b) && host.trackerAsked > 0, 4_000)
  assert.ok(!host.asked.includes(a), 'one that knows a peer asked too')
})

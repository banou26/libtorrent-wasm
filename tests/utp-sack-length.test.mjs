// A uTP acknowledgement lists the packets that came after a missing one, a bit for each, and says in ONE byte how long that
// list is. With a receive window over about 2.7 MiB more than 2040 packets can wait behind a missing one, so the list has to
// stop at 255 bytes (patch 0008): the remote takes the rest of a longer one for the peer's own bytes and closes the connection.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import test from 'node:test'

import { countingHost } from './rig/counting-host.mjs'
import { magnetFor } from './rig/make-torrent.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { MiB, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'

// BEP 29: the packet types, the length of a header, and the number of the extension that carries the list
const [DATA, STATE, SYN] = [0, 2, 4]
const HEADER = 20
const SACK = 1
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('an acknowledgement is as long as it says with 2300 packets behind a missing one', async (t) => {
  const defer = teardown(t)
  const remote = dgram.createSocket('udp4')
  defer(() => remote.close())
  await new Promise((resolve) => remote.bind(0, '127.0.0.1', resolve))
  const lists = []
  let engine = null
  const send = (type, seq, payload = 0) => {
    const packet = Buffer.alloc(HEADER + payload)
    packet[0] = type << 4 | 1
    packet.writeUInt16BE(engine.id, 2)
    // the time, and what the engine's last packet took: anything but 0
    packet.writeUInt32BE(1, 4)
    packet.writeUInt32BE(1, 8)
    packet.writeUInt32BE(MiB, 12)
    packet.writeUInt16BE(seq, 16)
    packet.writeUInt16BE(engine.seq, 18)
    remote.send(packet, engine.port, engine.address)
  }
  remote.on('message', (packet, { address, port }) => {
    const type = packet[0] >> 4
    if (type === SYN) {
      engine = { address, port, id: packet.readUInt16BE(2), seq: packet.readUInt16BE(16), spoke: false }
      send(STATE, 1)
    }
    if (type === DATA) Object.assign(engine, { seq: packet.readUInt16BE(16), spoke: true })
    if (type === STATE && packet[1] === SACK) lists.push({ says: packet[HEADER + 1], is: packet.length - HEADER - 2 })
  })

  const { session, running } = await startEngine(defer, tempDir(defer), { host: countingHost(), utpReceiveBufferBytes: 4 * MiB })
  const peer = { host: '127.0.0.1', port: remote.address().port }
  await running(session.addMagnet(magnetFor(crypto.randomBytes(20).toString('hex'), 'sack', [peer]), '/dl'))
  await waitFor('the handshake of the engine', () => engine?.spoke)

  // the packet numbered 1 stays missing
  for (let seq = 2; seq <= 2300; seq++) {
    send(DATA, seq, 1)
    if (seq % 50 === 0) await sleep(5)
  }
  await sleep(500)
  assert.deepEqual(lists.filter(({ says, is }) => says !== is).slice(0, 3), [])
  assert.equal(Math.max(...lists.map(({ is }) => is)), 255)
})

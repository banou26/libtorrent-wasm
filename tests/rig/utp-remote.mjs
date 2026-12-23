// A peer on loopback that speaks uTP (BEP 29) by hand, so that a test chooses every packet the engine gets, and sees every
// one it sends.

import dgram from 'node:dgram'

import { MiB } from './stream-engine.mjs'

export const DATA = 0
const STATE = 2
const SYN = 4
const HEADER = 20
/** The extension that lists the packets which came after a missing one. */
const SACK = 1

/**
 * It answers the engine's SYN, so the first packet the engine then waits for is number 1. `received` holds what came after
 * the SYN, as { type, seq, ack, window, list }, where `list` is what the packet says of its list's length and what it is.
 * Packets of the engine are acknowledged by the next send().
 */
export const startUtpRemote = async (defer) => {
  const socket = dgram.createSocket('udp4')
  defer(() => socket.close())
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve))
  const received = []
  let engine = null

  const send = (type, seq, payload = Buffer.alloc(0)) => {
    const header = Buffer.alloc(HEADER)
    header[0] = type << 4 | 1
    header.writeUInt16BE(engine.id, 2)
    // the time, and what the engine's last packet took: anything but 0
    header.writeUInt32BE(1, 4)
    header.writeUInt32BE(1, 8)
    header.writeUInt32BE(MiB, 12)
    header.writeUInt16BE(seq, 16)
    header.writeUInt16BE(engine.seq, 18)
    socket.send(Buffer.concat([header, payload]), engine.port, engine.address)
  }

  socket.on('message', (packet, { address, port }) => {
    const type = packet[0] >> 4
    const seq = packet.readUInt16BE(16)
    if (type === SYN) {
      engine = { address, port, id: packet.readUInt16BE(2), seq }
      send(STATE, 1)
      return
    }
    if (type === DATA) engine.seq = seq
    received.push({
      type, seq, ack: packet.readUInt16BE(18), window: packet.readUInt32BE(12),
      list: packet[1] === SACK ? { says: packet[HEADER + 1], is: packet.length - HEADER - 2 } : null,
    })
  })

  return { peer: { host: '127.0.0.1', port: socket.address().port }, received, send }
}

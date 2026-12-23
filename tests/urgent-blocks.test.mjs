// Which peer an urgent piece is asked of, and when the request leaves (patch 0024). libtorrent went by how long each peer
// would take, but counted what was on order for a thousandth of it, so a slow peer looked as good as a fast one. And a
// peer whose queue was full was not sent the request at all before it had answered some of the others.

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, fixture, startEngine, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

/** An engine that downloads in file order, so that the last piece is asked for only when it is urgent. */
const setup = async (t, size) => {
  const defer = teardown(t)
  const fx = fixture(defer, size)
  const { infoHash, pieceLength, pieces, torrent } = fx.meta
  const { session, running } = await startEngine(defer, path.join(fx.root, 'leech'))
  const handle = await running(session.addTorrentFile(torrent, '/dl'))
  session.setSequential(handle, true)
  const last = pieces - 1
  return {
    last,
    /** A seed that sends `bytesPerSecond`, or never sends anything when that is 0. */
    join: async (bytesPerSecond) => {
      const [ours, theirs] = streamPipe({}, { bytesPerSecond })
      const peer = new ScriptedPeer({
        infoHash,
        socket: theirs,
        serve: (piece, offset, length) => bytesPerSecond ? fx.bytes.subarray(piece * pieceLength + offset, piece * pieceLength + offset + length) : null,
      })
      const open = peer.connect()
      session.addPeerStream(handle, ours)
      await open
      return peer
    },
    hurry: () => session.setPieceDeadline(handle, last, 0),
    held: () => !!((session.bitfield(handle)?.pieces[last >> 3] ?? 0) & (0x80 >> (last & 7))),
  }
}

const asked = (peer, piece) => peer.requests.filter((request) => request.piece === piece).length

test('an urgent block is asked for though the queue of its peer is full', async (t) => {
  const { hurry, join, last } = await setup(t, MiB)
  const peer = await join(0)
  await waitFor('its first requests', () => peer.requests.length > 0)
  assert.equal(asked(peer, last), 0)
  hurry()
  // the urgent pieces are looked at once a second, and a cancel nobody answers is given up only after three
  await waitFor('the urgent piece to be asked for', () => asked(peer, last) > 0, 2500)
})

test('an urgent piece is asked of the peer that can send it soonest', async (t) => {
  const { held, hurry, join, last } = await setup(t, 16 * MiB)
  const [fast, slow] = await Promise.all([join(1_000_000), join(16_000)])
  // so that the engine has seen what each of them sends
  await sleep(4000)
  assert.deepEqual([asked(fast, last), asked(slow, last)], [0, 0])
  hurry()
  await waitFor('the urgent piece', held, 10_000)
  assert.equal(asked(slow, last), 0)
})

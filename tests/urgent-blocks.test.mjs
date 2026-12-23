// Which peer an urgent piece is asked of, and when the request leaves. libtorrent goes by how long each peer would take, but
// counted what is on order for a thousandth of it, so a slow peer looked as good as a fast one, and a peer whose queue was
// full was not sent the request at all before it had answered some of the others (patch 0024). A block that is late, at a slow
// peer that a free slot gave it to between two looks or at one that never sends it, is asked of a second one (patch 0028).

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, fixture, startEngine, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

/** An engine that downloads in file order, so that the last pieces are asked for only when they are urgent. */
const setup = async (t, size, length) => {
  const defer = teardown(t)
  const fx = fixture(defer, size, length)
  const { infoHash, pieceLength, pieces, torrent } = fx.meta
  const { session, running } = await startEngine(defer, path.join(fx.root, 'leech'))
  const handle = await running(session.addTorrentFile(torrent, '/dl'))
  session.setSequential(handle, true)
  return {
    last: pieces - 1,
    /** A seed that sends `bytesPerSecond`, or nothing when that is 0. It never sends the first block of the piece `except`. */
    join: async (bytesPerSecond, except) => {
      const [ours, theirs] = streamPipe({}, { bytesPerSecond })
      const peer = new ScriptedPeer({
        infoHash,
        socket: theirs,
        serve: (piece, offset, length) => bytesPerSecond && (piece !== except || offset) ? fx.bytes.subarray(piece * pieceLength + offset, piece * pieceLength + offset + length) : null,
      })
      const open = peer.connect()
      session.addPeerStream(handle, ours)
      await open
      return peer
    },
    hurry: (piece) => session.setPieceDeadline(handle, piece, 0),
    held: (piece) => !!((session.bitfield(handle)?.pieces[piece >> 3] ?? 0) & (0x80 >> (piece & 7))),
  }
}

const asked = (peer, piece) => peer.requests.filter((request) => request.piece === piece).length

test('an urgent block is asked for though the queue of its peer is full', async (t) => {
  const { hurry, join, last } = await setup(t, MiB)
  const peer = await join(0)
  await waitFor('its first requests', () => peer.requests.length > 0)
  assert.equal(asked(peer, last), 0)
  hurry(last)
  // the urgent pieces are looked at once a second, and a cancel nobody answers is given up only after three
  await waitFor('the urgent piece to be asked for', () => asked(peer, last) > 0, 2500)
})

test('an urgent block on order at a slow peer is asked of a faster one that joins', async (t) => {
  // enough to keep the fast one busy: with nothing left to ask for, a peer is asked for what others have on order anyway
  const { held, hurry, join, last } = await setup(t, 16 * MiB, 32 * 1024)
  const slow = await join(4_000)
  // libtorrent's own rescue waited as long as the urgent pieces before took, which is 8 s for this one
  hurry(last - 1)
  await waitFor('an urgent piece from the slow one', () => held(last - 1), 30_000)
  hurry(last)
  await waitFor('the next to be asked of it', () => asked(slow, last) > 0, 15_000)
  const fast = await join(1_000_000)
  await waitFor('both blocks of it to be asked of the fast one', () => asked(fast, last) === 2, 2500)
  // so that the engine has seen what the fast one sends
  await sleep(2000)
  hurry(last - 2)
  await waitFor('the one after it, which has nothing to wait for at the slow one', () => held(last - 2), 4000)
})

test('an urgent block that its peer never sends is asked of another', async (t) => {
  // so slow that the file lasts: with nothing left to ask for, a peer is asked for what others have on order anyway
  const { held, hurry, join, last } = await setup(t, 16 * MiB)
  const first = await join(300_000, last)
  hurry(last)
  await waitFor('it to be asked for', () => asked(first, last) > 0, 3000)
  // the blocks before it are here by then, and the first one goes on with others, so no timeout gives up on it
  await sleep(4000)
  await join(300_000)
  await waitFor('the piece', () => held(last), 6000)
})

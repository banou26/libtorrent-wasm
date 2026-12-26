// Which peer an urgent piece is asked of, and when the request leaves. libtorrent goes by how long each peer would take, but
// counted what is on order for a thousandth of it, so a slow peer looked as good as a fast one, and a peer whose queue was
// full was not sent the request at all before it had answered some of the others (patch 0024). A block that is late, at a slow
// peer that a free slot gave it to between two looks or at one that never sends it, is asked of a second one (patch 0028).
// And as it waits behind all that its peer was asked for before, slow start is short while a piece is overdue (patch 0029).
// A free slot of a peer is given the urgent pieces in the order of their deadlines, before anything else (patch 0032).
// What a peer owes that sent nothing for a second is asked of the best other one (patch 0035).
// A read that waits for a piece never puts it later than its window has it (patch 0036).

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
  // as while somebody reads
  session.mod._lt_session_set_reading(1)
  return {
    last: pieces - 1,
    /** A seed that sends `bytesPerSecond`, or nothing when that is 0. It never sends the first block of the piece `except`. */
    join: async (bytesPerSecond, except, paced = false) => {
      const [ours, theirs] = streamPipe({ paced }, { bytesPerSecond })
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
    /** A seed that sends one block after the other at its speed, and lets go of those that are cancelled. After `stops()` it sends nothing more. */
    joinsInTurn: async (bytesPerSecond) => {
      const [ours, theirs] = streamPipe(), waiting = []
      let busy = false, gone = false
      const work = () => {
        if (busy || gone || !waiting.length) return
        busy = true
        const { piece, offset, length } = waiting.shift(), at = piece * pieceLength + offset
        setTimeout(() => { busy = false; peer.send(piece, offset, fx.bytes.subarray(at, at + length)); work() }, length / bytesPerSecond * 1000)
      }
      const peer = new ScriptedPeer({
        infoHash,
        socket: theirs,
        serve: (piece, offset, length) => { waiting.push({ piece, offset, length }); work(); return null },
        cancelled: (request) => {
          if (gone) return false
          const at = waiting.findIndex(({ piece, offset }) => piece === request.piece && offset === request.offset)
          return at >= 0 && waiting.splice(at, 1).length > 0
        },
      })
      const open = peer.connect()
      session.addPeerStream(handle, ours)
      await open
      // says what it still owes
      return Object.assign(peer, { stops: () => { gone = true; return [...waiting] } })
    },
    hurry: (piece) => session.setPieceDeadline(handle, piece, 0),
    read: (piece) => session.setStreamWindow(handle, [piece * pieceLength, size - 1].map((offset) => ({ fileIndex: 0, offset })), { windowPieces: 40, deadlineStepMs: 100 }),
    /** A read of one byte of a piece, which waits for all of it. */
    waitsFor: (piece, timeoutMs) => session.read(handle, 0, piece * pieceLength, 1, { timeoutMs }),
    done: () => session.status(handle)?.totalDone ?? 0,
    onOrder: async () => (await session.peers(handle)).reduce((blocks, peer) => blocks + peer.requestsInFlight, 0),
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

test('while a piece is overdue, a peer in slow start has a second of blocks on order and no more', async (t) => {
  const { hurry, join, last, onOrder } = await setup(t, 16 * MiB)
  hurry(last)
  // without its first block the piece stays overdue
  await join(200_000, last)
  let most = 0
  for (const end = performance.now() + 2500; performance.now() < end; await sleep(100)) most = Math.max(most, await onOrder())
  // 12 blocks are a second of this peer, and by now its queue would have grown past 20
  assert.ok(most > 4 && most <= 15, `${most} blocks on order`)
})

/** The pieces a peer was asked for, each once, in the order it was first asked. */
const order = (requests) => [...new Set(requests.map((request) => request.piece))]

for (const paced of [false, true]) test(`${paced ? 'a paced' : 'a'} peer is asked for what a reader waits for in the order it needs it, before a piece begun elsewhere`, async (t) => {
  const { join, last, read } = await setup(t, 16 * MiB, 64 * 1024)
  read(0)
  const peer = await join(400_000, undefined, paced)
  await waitFor('its first requests', () => peer.requests.length >= 24)
  assert.deepEqual(order(peer.requests).slice(0, 5), [0, last, 1, 2, 3])
  // mid-piece, or nothing is begun
  await waitFor('a piece that is asked for in part', () => peer.requests.length % 4 === 2, 5000)
  const before = peer.requests.length
  read(120)
  await waitFor('requests after the jump', () => peer.requests.length >= before + 24)
  const pieces = order(peer.requests.slice(before)).filter((piece) => piece !== last)
  assert.deepEqual(pieces.slice(0, 5), [120, 121, 122, 123, 124])
})

for (const then of ['goes on', 'sees the window planned again', 'is given up']) test(`the first piece of a window stays the first one when a read that waits for it ${then}`, async (t) => {
  const { join, last, read, waitsFor } = await setup(t, 16 * MiB, 64 * 1024)
  read(0)
  await sleep(150)
  const waiting = waitsFor(0, then === 'is given up' ? 50 : 60_000)
  if (then === 'is given up') await assert.rejects(waiting)
  // the test may end before the piece is here
  else waiting.catch(() => {})
  if (then === 'sees the window planned again') read(0)
  const peer = await join(400_000)
  await waitFor('its first requests', () => peer.requests.length >= 24)
  assert.deepEqual(order(peer.requests).slice(0, 5), [0, last, 1, 2, 3])
})

test('the urgent blocks of a peer that fell silent are asked of a busy one within two looks', async (t) => {
  const { done, joinsInTurn, read } = await setup(t, 64 * MiB, 64 * 1024)
  const one = await joinsInTurn(1_000_000), other = await joinsInTurn(1_000_000)
  await waitFor('some seconds of both', () => done() >= 6 * MiB, 20_000)
  const urgent = ({ piece }) => piece >= 700 && piece < 740
  read(700)
  await waitFor('a good part of the window to be asked of it', () => one.requests.filter(urgent).length >= 30, 5000)
  const owed = one.stops().filter(urgent)
  assert.ok(owed.length >= 10, `it owes ${owed.length} blocks`)
  // silent for a second, then up to a second until the next look. A busy peer was asked only for a block two seconds late.
  const asked = () => owed.filter((block) => other.requests.some(({ piece, offset }) => piece === block.piece && offset === block.offset)).length
  await waitFor('all of them to be asked of the other', () => asked() === owed.length, 2500)
})

// What becomes of the ordinary requests when a stream window moves. Planning one clears every deadline, and the first that
// is set after that has libtorrent cancel each request for a piece without a deadline, at every peer. That suits a reader
// who jumped. One who goes on needs those pieces next: they were asked for a second time, and the peers had nothing to do
// in between (patch 0026). And the walk in file order took the first missing piece of the file, so after a jump the gap
// behind the reader was filled first, and only the small window went ahead (patch 0027).

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, fixture, startEngine, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

const PIECE = 128 * 1024
const PIECES = 32
const WINDOW = 4

/** An engine that has the first six pieces of a file, and has asked its one peer for a good many after them in vain. */
const setup = async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, PIECES * PIECE, PIECE)
  const { session, running } = await startEngine(defer, path.join(fx.root, 'leech'))
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))
  const plan = (piece) => session.setStreamWindow(handle, [{ fileIndex: 0, offset: piece * PIECE }], { windowPieces: WINDOW })
  const held = () => session.status(handle)?.numPiecesHave
  plan(0)
  let sends = 6
  const [ours, theirs] = streamPipe()
  const peer = new ScriptedPeer({
    infoHash: fx.meta.infoHash,
    socket: theirs,
    serve: (piece, offset, length) => piece < sends ? fx.bytes.subarray(piece * PIECE + offset, piece * PIECE + offset + length) : null,
  })
  const open = peer.connect()
  session.addPeerStream(handle, ours)
  await open
  await waitFor('the pieces the peer sends', () => held() === sends)
  await waitFor('requests for pieces after the next window', () => peer.requests.some(({ piece }) => piece > 3 + WINDOW))
  return { held, peer, plan, sendAll: () => { sends = PIECES } }
}

test('a reader who goes on takes back no request, and one who jumps takes back those outside the new window', async (t) => {
  const { peer, plan } = await setup(t)
  peer.cancels.length = 0
  // the last piece of the window before, so that three of this one are missing
  plan(WINDOW - 1)
  await sleep(1500)
  assert.deepEqual(peer.cancels, [])

  plan(20)
  await waitFor('the requests to be taken back', () => peer.cancels.length > 0)
  assert.deepEqual(peer.cancels.filter(({ piece }) => piece >= 20 && piece < 20 + WINDOW), [])
})

test('after a jump the file goes on from the reader, and the gap behind comes last', async (t) => {
  const { held, peer, plan, sendAll } = await setup(t)
  sendAll()
  peer.requests.length = 0
  plan(20)
  await waitFor('every piece', () => held() === PIECES)
  const order = [...new Set(peer.requests.map(({ piece }) => piece))]
  const behind = order.findIndex((piece) => piece < 20)
  assert.deepEqual(order.slice(0, behind).sort((a, b) => a - b), Array.from({ length: PIECES - 20 }, (_, i) => 20 + i), `asked for in the order ${order.join(' ')}`)
})

// A window that moves back: a torrent that has all it wants forgets a piece it still wants, with nobody connected. The seed
// it knows is dialled at once (patch 0018), and what the engine knew of the lost bytes does not count against the torrent
// (patch 0010).

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { PRIORITY, TORRENT_STATE } from '../build/index.js'
import { countingHost } from './rig/counting-host.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { dialTcp, fixture, listen, startEngine, teardown } from './rig/stream-engine.mjs'
import { makeV2 } from './rig/v2-torrent.mjs'

const BLOCK = 16 * 1024
const PIECE = 16 * BLOCK

test('a finished hybrid magnet that forgets a piece fetches it again from the seed it had', async (t) => {
  const defer = teardown(t)
  const last = 7
  const fx = fixture(defer, last * PIECE + BLOCK, PIECE)
  const v2 = makeV2(fx.bytes, PIECE, { hybrid: true })

  // At first it speaks v1 alone, and then v2 as well, so the hash of a piece is proven only after the piece was forgotten.
  // The last piece never comes, since the whole file proves its own hashes. It is one block: a request that gets no answer
  // holds a place in the engine's queue.
  const dials = []
  const port = await listen(defer, (socket) => {
    const v2Too = dials.length > 0
    const peer = new ScriptedPeer({
      infoHash: v2Too ? v2.infoHash : v2.infoHashV1, socket, metadata: v2.info, hashes: v2Too ? v2.hashes : null,
      serve: (piece, offset, length) => (piece === last ? null : fx.bytes.subarray(piece * PIECE + offset, piece * PIECE + offset + length)),
    })
    dials.push(peer)
    peer.connect().catch(() => {})
  })
  const leech = await startEngine(defer, path.join(fx.root, 'leech'), { host: countingHost() })
  const { session } = leech
  const handle = await leech.running(session.addMagnet(`magnet:?xt=urn:btih:${v2.infoHashV1}&xt=urn:btmh:1220${v2.infoHash}`, '/dl'))
  dialTcp(session, handle, '127.0.0.1', port)
  await waitFor('the metadata', () => session.files(handle))
  session.prioritizePieces(handle, new Uint8Array(v2.pieces).fill(PRIORITY.normal).fill(PRIORITY.skip, last))
  const status = () => session.status(handle)
  const finished = () => status().state === TORRENT_STATE.finished && status().numPiecesHave === last
  await waitFor('all it wants', finished)
  await waitFor('the seed to be let go', () => status().numPeers === 0)
  assert.equal(dials.length, 1)

  assert.deepEqual(session.forgetPieces(handle, [2]), { forgotten: 1, busy: 0 })
  await waitFor('the piece to be gone', () => status().numPiecesHave === last - 1)
  await waitFor('the seed to be dialled again', () => dials.length === 2, 10_000)
  await waitFor('the piece, or an error', () => finished() || status().errorCode)
  assert.equal(status().error, '')
  assert.ok(dials[1].hashRequests.length > 0, 'it was asked for no hashes')
  assert.deepEqual([...new Set(dials[1].requests.map(({ piece }) => piece))], [2])
})

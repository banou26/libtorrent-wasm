// A v2 torrent from a magnet link gets the hashes of its pieces from its peers, and of the blocks of a piece that failed.
// A peer may refuse either, for one because it does not have them itself yet.

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { done, fixture, savedSha256, startEngine, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'
import { makeV2 } from './rig/v2-torrent.mjs'

const BLOCK = 16 * 1024
const PIECE = 16 * BLOCK

test('a v2 magnet completes with peers that refuse hashes', async (t) => {
  const defer = teardown(t)
  const last = 39
  const fx = fixture(defer, last * PIECE + BLOCK, PIECE)
  const v2 = makeV2(fx.bytes, PIECE)
  const leech = await startEngine(defer, path.join(fx.root, 'leech'))
  const { session, alerts } = leech
  const handle = await leech.running(session.addMagnet(`magnet:?xt=urn:btmh:1220${v2.infoHash}`, '/dl'))
  const dial = async (options) => {
    const [ours, theirs] = streamPipe()
    const peer = new ScriptedPeer({ infoHash: v2.infoHash, socket: theirs, metadata: v2.info, ...options })
    const open = peer.connect()
    session.addPeerStream(handle, ours)
    await open
    return peer
  }
  const slice = (piece, offset, length) => fx.bytes.subarray(piece * PIECE + offset, piece * PIECE + offset + length)

  // One block of piece 36 arrives damaged. The request for the hashes of its blocks begins at block 576 of the file. When a
  // peer refused it, libtorrent 2.0.12 took that for a piece, wrote outside its list, which has a place for every 512 of
  // them, and aborted. The last piece never comes, since the whole file proves its own hashes. It is one block: a request
  // that gets no answer holds a place in the engine's queue.
  let refuses = true
  let given = 0
  const first = await dial({
    serve: (piece, offset, length) => {
      if (piece === last) return null
      given += length
      const data = Buffer.from(slice(piece, offset, length))
      if (piece === 36 && offset === 0) data[0] ^= 0xff
      return data
    },
    hashes: (request) => (refuses ? null : v2.hashes(request)),
  })
  await waitFor('every block but those of the last piece', () => given === last * PIECE)
  assert.ok(first.hashRequests.length > 0, 'it was asked for no hashes')
  refuses = false
  // it has nothing more to send, so the engine has to ask again by itself (patch 0020)
  await waitFor('piece 36 to fail', () => alerts.some((message) => /hash for piece 36 failed/.test(message)), 10_000)
  await waitFor('the peer that gave it to be cut off', () => first.closed)

  const second = await dial({ serve: slice, hashes: (request) => (request.base === 0 ? null : v2.hashes(request)) })
  await waitFor('the download to end', () => done(session, handle))
  assert.ok(second.hashRequests.some(({ base }) => base === 0), 'it was asked for no block hashes')
  assert.deepEqual([...new Set(second.requests.map(({ piece }) => piece))].sort(), [36, last])
  assert.equal(savedSha256(leech, handle), fx.sha256)
})

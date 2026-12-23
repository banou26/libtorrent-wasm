// WebTorrent says it speaks the fast extension (BEP 6), and drops a cancelled request without the reject that owes. As long
// as the engine waits for one, it never asks that peer for the block again (patch 0021). ScriptedPeer answers no cancel.

import path from 'node:path'
import test from 'node:test'

import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, done, fixture, startEngine, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

test('a peer that leaves cancels unanswered is asked for the blocks again', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, MiB)
  const { session, running } = await startEngine(defer, path.join(fx.root, 'leech'))
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))
  let serves = false
  const [ours, theirs] = streamPipe()
  const peer = new ScriptedPeer({
    infoHash: fx.meta.infoHash,
    socket: theirs,
    serve: (piece, offset, length) => {
      const at = piece * fx.meta.pieceLength + offset
      return serves ? fx.bytes.subarray(at, at + length) : null
    },
  })
  const open = peer.connect()
  session.addPeerStream(handle, ours)
  await open
  await waitFor('its requests', () => peer.requests.length > 0)

  // as an app does for a read that has waited too long
  for (let piece = 0; piece < fx.meta.pieces; piece++) session.cancelPieceRequests(handle, piece)
  serves = true
  // blocks that were on their way get 3 s: request_queue_time, and two more
  await waitFor('the download to end', () => done(session, handle), 9000)
})

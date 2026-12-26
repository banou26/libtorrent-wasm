// libtorrent has a piece checked right after it hands over the last block, and a storage may write later than that, as a
// browser's does while it opens the file. Checked too early the piece reads as zeros, so the peer that sent it was banned,
// and the block that landed afterwards left the piece neither checked nor asked for again.

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, done, fixture, startEngine, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

const BLOCK = 16 * 1024

test('a piece is checked once all its blocks are written', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, MiB)
  const { pieceLength, infoHash } = fx.meta
  const { session, storage, running } = await startEngine(defer, path.join(fx.root, 'leech'))
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))
  const write = storage.write.bind(storage)
  storage.write = async (id, file, offset, bytes) => {
    // the blocks of a piece land in another order than they came
    await sleep(offset % pieceLength ? 20 : 60)
    write(id, file, offset, bytes)
  }

  const [ours, theirs] = streamPipe()
  const peer = new ScriptedPeer({
    infoHash, socket: theirs,
    serve: (piece, offset, length) => fx.bytes.subarray(piece * pieceLength + offset, piece * pieceLength + offset + length),
  })
  const open = peer.connect()
  session.addPeerStream(handle, ours)
  await open
  await waitFor('the download to end', () => done(session, handle), 9000)
  assert.equal(peer.requests.length, MiB / BLOCK)
})

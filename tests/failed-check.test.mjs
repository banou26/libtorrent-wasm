// A piece is written, and then the read for its check fails, as on a full disk. Every block of it counts as downloaded, so
// libtorrent neither asked for it again nor checked it again: a torrent that went on afterwards stood at 100 % for good
// (patch 0038).

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, done, fixture, startEngine, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

test('a piece whose check could not be read is downloaded again', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, MiB)
  const { pieceLength, infoHash } = fx.meta
  const { session, storage, running } = await startEngine(defer, path.join(fx.root, 'leech'))
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))
  const friend = async () => {
    const [ours, theirs] = streamPipe()
    const peer = new ScriptedPeer({
      infoHash, socket: theirs,
      serve: (piece, offset, length) => fx.bytes.subarray(piece * pieceLength + offset, piece * pieceLength + offset + length),
    })
    const open = peer.connect()
    session.addPeerStream(handle, ours)
    await open
    return peer
  }

  const piece = 2, read = storage.read.bind(storage)
  let refused = false
  storage.read = (id, file, offset, length) => {
    if (refused || offset !== piece * pieceLength) return read(id, file, offset, length)
    refused = true
    throw Object.assign(new Error('refused'), { errno: 29 })
  }
  await friend()
  await waitFor('the stop', () => session.status(handle).paused)
  assert.ok(refused)

  session.resumeTorrent(handle)
  const other = await friend()
  await waitFor('the download to end', () => done(session, handle), 9000)
  assert.ok(other.requests.some((request) => request.piece === piece))
})

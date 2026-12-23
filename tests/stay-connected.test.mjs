// A torrent has finished whenever every piece it wants is here, and libtorrent closes its seeds in that moment, though a
// film watched through a window wants more a second later. A peer on a stream cannot be dialled again, so the next piece
// waits for a new stream. TORRENT_FLAG.stayConnected keeps the peers, and does not tell them that the torrent only
// uploads now, on which a seed at the other end hangs up by itself (patch 0025).

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { PRIORITY, TORRENT_FLAG, TORRENT_STATE } from '../build/index.js'
import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, fixture, startEngine, startSeeder, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

/** An engine that wants one piece of a torrent and has it, from a seed on the only stream there is. */
const setup = async (t, flags) => {
  const defer = teardown(t)
  const fx = fixture(defer, MiB)
  const seeder = await startSeeder(defer, fx)
  const { session, running } = await startEngine(defer, path.join(fx.root, 'leech'))
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))
  const status = () => session.status(handle)
  const want = (piece) => session.prioritizePieces(handle, new Uint8Array(fx.meta.pieces).fill(PRIORITY.skip).fill(PRIORITY.normal, piece, piece + 1))
  session.setFlags(handle, flags, TORRENT_FLAG.stayConnected)
  want(0)
  const [ours, theirs] = streamPipe()
  seeder.session.addPeerStream(seeder.handle, theirs)
  session.addPeerStream(handle, ours)
  await waitFor('the first piece', () => status().numPiecesHave === 1 && status().state === TORRENT_STATE.finished)
  return { fx, session, handle, status, want }
}

test('a torrent told to stay connected keeps its seed until it is told otherwise', async (t) => {
  const { session, handle, status, want } = await setup(t, TORRENT_FLAG.stayConnected)
  assert.ok(status().flags & TORRENT_FLAG.stayConnected)
  // either end that lets go does so within a second or two
  await sleep(3000)
  assert.equal(status().numPeers, 1)
  want(1)
  await waitFor('the next piece', () => status().numPiecesHave === 2, 3000)

  session.setFlags(handle, 0, TORRENT_FLAG.stayConnected)
  await waitFor('the seed to be let go', () => status().numPeers === 0)
})

test('peers are told that it only uploads as long as it lets them go, and no longer', async (t) => {
  const { fx, session, handle, want } = await setup(t, TORRENT_FLAG.stayConnected)
  const [ours, theirs] = streamPipe()
  const peer = new ScriptedPeer({ infoHash: fx.meta.infoHash, socket: theirs })
  t.after(() => peer.close())
  const open = peer.connect()
  session.addPeerStream(handle, ours)
  await open
  await sleep(1000)
  assert.deepEqual(peer.uploadOnly, [false], 'a peer that joins a finished torrent told to stay connected')

  session.setFlags(handle, 0, TORRENT_FLAG.stayConnected)
  await waitFor('the word that it only uploads', () => peer.uploadOnly.at(-1) === true)
  session.setFlags(handle, TORRENT_FLAG.stayConnected, TORRENT_FLAG.stayConnected)
  want(1)
  await waitFor('the word that it downloads again', () => peer.uploadOnly.at(-1) === false)
})

test('any other torrent lets its seeds go once every piece it wants is here', async (t) => {
  const { status } = await setup(t, 0)
  await waitFor('the seed to be let go', () => status().numPeers === 0)
})

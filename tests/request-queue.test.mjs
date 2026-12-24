// What a peer has on order. Three seconds of what it sends, libtorrent's own number, keep a far peer busy. While somebody reads
// it is one, since a piece they wait for stands behind all of it, and no more than that is set aside for it, since no other
// peer is asked for those blocks.

import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, fixture, startEngine, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

test('a peer has three seconds of blocks to send, and one while somebody reads', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, 48 * MiB)
  const { session, running } = await startEngine(defer, fx.root)
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))
  // the reader then comes to where nothing is on order yet: what they wait for stays with the peer that already has it on order
  session.setSequential(handle, true)
  const [ours, theirs] = streamPipe()
  // counted here, as what the engine calls on order is also what it has set aside for the peer and not asked for yet
  const waiting = []
  const seed = new ScriptedPeer({ infoHash: fx.meta.infoHash, socket: theirs, serve: (...block) => { waiting.push(block); return null } })
  const open = seed.connect()
  session.addPeerStream(handle, ours)
  await open
  const PER_SECOND = 40
  const pace = setInterval(() => {
    const [piece, offset, length] = waiting.shift() ?? []
    if (length) seed.send(piece, offset, fx.bytes.subarray(piece * fx.meta.pieceLength + offset, piece * fx.meta.pieceLength + offset + length))
  }, 1000 / PER_SECOND)
  defer(() => clearInterval(pace))
  /** In seconds, the middle of a second's looks. */
  const ahead = async () => {
    const looks = []
    for (let i = 0; i < 11; i++) { looks.push(waiting.length / PER_SECOND); await sleep(100) }
    return looks.sort((a, b) => a - b)[5]
  }

  // slow start asks for more than that and has to run dry first, and the speed is an average that takes seconds to be right
  await sleep(14_000)
  const plain = await ahead()
  session.setStreamWindow(handle, [{ fileIndex: 0, offset: 40 * MiB }])
  await sleep(4000)
  let most = 0
  for (let i = 0; i < 20; i++) { most = Math.max(most, (await session.peers(handle))[0].requestsInFlight / PER_SECOND); await sleep(100) }
  const reading = await ahead()
  session.clearStreamWindow(handle)
  await sleep(3000)
  const after = await ahead()
  assert.ok(plain > 2 && plain < 3.5 && reading > 0.5 && reading < 1.6 && after > 2 && after < 3.5, `${plain}, then ${reading}, then ${after} seconds`)
  assert.ok(most < 2.5, `${most} seconds set aside for one peer while somebody reads`)
})

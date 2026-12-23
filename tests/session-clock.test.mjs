// What libtorrent does by the clock. The engine reads performance.now, so moved ahead, minutes pass at once.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { PRIORITY, TORRENT_FLAG, TORRENT_STATE } from '../build/index.js'
import { countingHost } from './rig/counting-host.mjs'
import { bdecode } from './rig/make-torrent.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, fixture, startEngine, startSeeder, teardown } from './rig/stream-engine.mjs'

const MINUTE = 60_000
const now = performance.now.bind(performance)
let ahead = 0
performance.now = () => now() + ahead

/** An engine that holds the first half of the fixture. */
const startHalf = async (defer, fx, options) => {
  const dir = path.join(fx.root, 'half')
  fs.mkdirSync(path.join(dir, 'dl'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'dl', fx.meta.name), Buffer.from(fx.bytes).fill(0, fx.bytes.length / 2))
  const engine = await startEngine(defer, dir, options)
  const handle = await engine.running(engine.session.addTorrentFile(fx.meta.torrent, '/dl'))
  await waitFor('the check to find half', () => engine.session.status(handle)?.numPiecesHave === fx.meta.pieces / 2)
  return { ...engine, handle }
}

test('a torrent taken in part counts the time since it had that part, as one taken whole does', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, MiB)
  const whole = await startSeeder(defer, fx)
  const part = await startHalf(defer, fx)
  part.session.prioritizePieces(part.handle,
    Uint8Array.from({ length: fx.meta.pieces }, (_, p) => (p < fx.meta.pieces / 2 ? PRIORITY.normal : PRIORITY.skip)))
  await waitFor('the half to be all it wants', () => part.session.status(part.handle)?.state === TORRENT_STATE.finished)

  ahead += 61 * MINUTE
  const minutes = ({ session, handle }) => Math.floor(session.status(handle).seedingSeconds / 60)
  await waitFor('the hour to pass', () => part.session.status(part.handle).activeSeconds >= 61 * 60 && minutes(whole) >= 61)
  assert.equal(minutes(part), 61)
})

test('a torrent put in upload mode stays in it', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, MiB)
  const { session, handle } = await startHalf(defer, fx, { host: countingHost(), reserveListenPort: true })
  session.setFlags(handle, TORRENT_FLAG.uploadMode, TORRENT_FLAG.uploadMode)
  // libtorrent looks at the clock of a torrent that has a peer
  const peer = new ScriptedPeer({ infoHash: fx.meta.infoHash, port: session.reachable().port })
  defer(() => peer.close())
  await peer.connect()
  await waitFor('the peer', () => session.status(handle).numPeers === 1)
  assert.ok(session.status(handle).flags & TORRENT_FLAG.uploadMode)

  ahead += 11 * MINUTE
  // it says nothing in those minutes, and is let go in the same look at the clock
  await waitFor('the peer to time out', () => session.status(handle).numPeers === 0)
  assert.ok(session.status(handle).flags & TORRENT_FLAG.uploadMode, 'upload mode ended by itself')
})

test('a seed that forgets a piece stops counting the time it seeds, and not the time it holds all it wants', async (t) => {
  const defer = teardown(t)
  const { session, handle } = await startSeeder(defer, fixture(defer, MiB))
  assert.deepEqual(session.forgetPieces(handle, [0]), { forgotten: 1, busy: 0 })
  await waitFor('the torrent to read finished', () => session.status(handle)?.state === TORRENT_STATE.finished)

  ahead += 61 * MINUTE
  await waitFor('the hour to pass', () => session.status(handle).activeSeconds >= 61 * 60)
  const saved = bdecode(Buffer.from(await session.saveResumeData(handle)))
  assert.ok(saved.finished_time >= 61 * 60, `finished for ${saved.finished_time} s`)
  assert.ok(saved.seeding_time < 60, `seeding for ${saved.seeding_time} s`)
})

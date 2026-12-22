// What libtorrent does by the clock. The engine reads performance.now, so moved ahead, minutes pass at once.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { PRIORITY, TORRENT_STATE } from '../build/index.js'
import { waitFor } from './rig/peer-handshake.mjs'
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

// What a peer over a `paced` stream, as a data channel's is, has on order. The browser at its other end answers a burst of
// lost packets with seconds at 50 to 100 kB/s, and more on order than the path holds is such a burst: 40 MB at 100 Mbit/s
// and 20 ms took 5 to 31 s, and 5 without it (Chromium 156, 2026-12-25). How much a path holds the blocks themselves say.

import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, fixture, startEngine, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

const BLOCK = 16 * 1024
const BYTES_PER_SECOND = 8 * MiB

/** A seed at the other end of a line: its blocks leave one after the other, and each comes `delay` ms after it left. */
const behindALine = async (t, { delay, paced = true }) => {
  const defer = teardown(t)
  const fx = fixture(defer, 64 * MiB, MiB)
  const { session, running } = await startEngine(defer, fx.root)
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))
  const line = { onOrder: 0, most: 0, came: 0, holds: BYTES_PER_SECOND * delay / 1000 / BLOCK }
  let free = 0
  let over = false
  defer(() => { over = true })
  const [ours, theirs] = streamPipe({ paced })
  const seed = new ScriptedPeer({
    infoHash: fx.meta.infoHash, socket: theirs,
    serve: (piece, offset, length) => {
      line.most = Math.max(line.most, ++line.onOrder)
      const now = performance.now()
      free = Math.max(free, now) + length / BYTES_PER_SECOND * 1000
      const at = piece * fx.meta.pieceLength + offset
      setTimeout(() => {
        if (over) return
        line.onOrder--
        line.came += length
        seed.send(piece, offset, fx.bytes.subarray(at, at + length))
      }, free + delay - now)
      return null
    },
  })
  const open = seed.connect()
  session.addPeerStream(handle, ours)
  await open
  /** The share of the line that is used in the next `ms`. */
  const used = async (ms) => {
    const from = line.came, since = performance.now()
    await sleep(ms)
    return (line.came - from) / ((performance.now() - since) / 1000 * BYTES_PER_SECOND)
  }
  return { session, handle, line, used }
}

test('it has on order what its path holds, and the path stays full, also when a reader comes', async (t) => {
  const { session, handle, line, used } = await behindALine(t, { delay: 60 })
  await sleep(2500)
  const share = await used(1000)
  const { most, onOrder } = line
  assert.ok(most < 3 * line.holds, `${most} blocks on order at once where the path holds ${line.holds}`)
  assert.ok(share > 0.8, `${share} of the line used`)

  // every block of the pieces the reader needs next is urgent, and to an ordinary peer those go out past a full queue
  line.most = 0
  session.setStreamWindow(handle, [{ fileIndex: 0, offset: 48 * MiB }])
  await sleep(500)
  assert.ok(line.most < onOrder + 12, `${line.most} blocks on order once a reader came, ${onOrder} before`)
})

test('a far one fills its line within seconds', async (t) => {
  const { line, used } = await behindALine(t, { delay: 120 })
  await sleep(2500)
  const share = await used(1000)
  assert.ok(share > 0.8, `${share} of the line used, ${line.most} blocks on order at most where the path holds ${line.holds}`)
})

test('a stream that does not say it is paced is an ordinary peer', async (t) => {
  const { line } = await behindALine(t, { delay: 60, paced: false })
  await waitFor('far more on order than the path holds', () => line.most > 5 * line.holds, 7_000)
})

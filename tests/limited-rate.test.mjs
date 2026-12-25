// A limited rate goes out in steps. libtorrent waits until all that a peer asked for is granted, and we let it keep seconds of
// blocks ready for a peer that is far away. So whoever shares at 200 kB/s sent nothing for 2.5 s and then half a megabyte at
// once: a film started and jumped that much later, and a data channel loses packets by the hundred in such a burst (patch 0033).

import assert from 'node:assert/strict'
import test from 'node:test'

import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, fixture, startSeeder, teardown } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

const LIMIT = 200_000
const BLOCK = 16 * 1024

test('a limited sharer sends a little at a time', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, 4 * MiB)
  const { session, handle } = await startSeeder(defer, fx)
  session.setRateLimits({ upload: LIMIT, limitLocalPeers: true })
  const [ours, theirs] = streamPipe()
  const came = []
  const peer = new ScriptedPeer({ infoHash: fx.meta.infoHash, socket: theirs })
  defer(() => peer.close())
  const open = peer.connect()
  session.addPeerStream(handle, ours)
  await open
  await waitFor('the sharer to let it ask', () => peer.unchoked, 40_000)

  const from = performance.now()
  theirs.on('data', (chunk) => came.push([performance.now() - from, chunk.length]))
  const blocks = 80
  for (let i = 0; i < blocks; i++) peer.request(Math.floor(i / 16), (i % 16) * BLOCK, BLOCK)
  const bytes = () => came.reduce((sum, [, n]) => sum + n, 0)
  await waitFor('all of them', () => bytes() >= blocks * BLOCK, 20_000)

  // counted, not timed: a machine that stands still for a second makes one step of two. It was 3, and is 12
  const steps = came.filter(([at], i) => !i || at - came[i - 1][0] > 100).length
  assert.ok(steps >= 7, `1.3 MB came in ${steps} steps`)
  // THE CONTROL: it is limited, and gives what the limit allows
  const all = came.at(-1)[0]
  assert.ok(all > 4500 && all < 15_000, `1.3 MB after ${Math.round(all)} ms`)
})

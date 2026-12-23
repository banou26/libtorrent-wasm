// A uTP acknowledgement lists the packets that came after a missing one, a bit for each, and says in ONE byte how long that
// list is. With a receive window over about 2.7 MiB more than 2040 packets can wait behind a missing one, so the list has to
// stop at 255 bytes (patch 0008): the remote takes the rest of a longer one for the peer's own bytes and closes the connection.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'

import { countingHost } from './rig/counting-host.mjs'
import { magnetFor } from './rig/make-torrent.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { MiB, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'
import { DATA, startUtpRemote } from './rig/utp-remote.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('an acknowledgement is as long as it says with 2300 packets behind a missing one', async (t) => {
  const defer = teardown(t)
  const remote = await startUtpRemote(defer)
  const { session, running } = await startEngine(defer, tempDir(defer), { host: countingHost(), utpReceiveBufferBytes: 4 * MiB })
  await running(session.addMagnet(magnetFor(crypto.randomBytes(20).toString('hex'), 'sack', [remote.peer]), '/dl'))
  await waitFor('the handshake of the engine', () => remote.received.some(({ type }) => type === DATA))

  // the packet numbered 1 stays missing
  for (let seq = 2; seq <= 2300; seq++) {
    remote.send(DATA, seq, Buffer.alloc(1))
    if (seq % 50 === 0) await sleep(5)
  }
  await sleep(500)
  const lists = remote.received.filter(({ type, list }) => type !== DATA && list).map(({ list }) => list)
  assert.deepEqual(lists.filter(({ says, is }) => says !== is).slice(0, 3), [])
  assert.equal(Math.max(...lists.map(({ is }) => is)), 255)
})

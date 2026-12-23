// A uTP packet goes missing, and what comes after it waits in the receive buffer. A remote that goes by an older window than
// the last one, because a packet that stated it was overtaken by others or was sent again, fills that buffer to the brim. The
// missing packet has to be taken then as well, or the connection stands still until the remote gives up on it (patch 0022).

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'

import { countingHost } from './rig/counting-host.mjs'
import { magnetFor } from './rig/make-torrent.mjs'
import { handshake, waitFor } from './rig/peer-handshake.mjs'
import { MiB, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'
import { DATA, startUtpRemote } from './rig/utp-remote.mjs'

const PAYLOAD = 1400

test('the packet that a full receive buffer waits for is taken', async (t) => {
  const defer = teardown(t)
  const remote = await startUtpRemote(defer)
  const infoHash = crypto.randomBytes(20).toString('hex')
  const { session, running } = await startEngine(defer, tempDir(defer), { host: countingHost() })
  await running(session.addMagnet(magnetFor(infoHash, 'utp', [remote.peer]), '/dl'))
  await waitFor('the handshake of the engine', () => remote.received.some(({ type }) => type === DATA))

  // the buffer holds 1 MiB by default, and has no room for one more after these. All of them are keep-alives.
  const last = 1 + Math.floor(MiB / PAYLOAD)
  for (let seq = 2; seq <= last; seq++) {
    remote.send(DATA, seq, Buffer.alloc(PAYLOAD))
    if (seq % 50 === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await waitFor('a full buffer', () => remote.received.at(-1).window === MiB % PAYLOAD)
  assert.equal(remote.received.at(-1).ack, 0)

  const first = Buffer.alloc(PAYLOAD)
  handshake(infoHash, '-SP0001-fullbuffer00').copy(first)
  remote.send(DATA, 1, first)
  await waitFor('all of it to be acknowledged', () => remote.received.at(-1).ack === last, 5000)
})

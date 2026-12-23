// A window that moves on: whenever all it wants is there, the torrent is finished and closes its seeds, and then it wants
// more. The seeds it closed are dialled at once each time. A peer that refuses or hangs up by itself is not: it waits its
// 60 s and more, or it is dialled at every move, and one that is away for a moment is given up after three (patch 0018).

import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { PRIORITY, TORRENT_STATE } from '../build/index.js'
import { countingHost } from './rig/counting-host.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, dialTcp, fixture, listen, startEngine, teardown } from './rig/stream-engine.mjs'

const [SEED, HANGS_UP, REFUSES] = ['203.0.113.1', '203.0.113.2', '203.0.113.3']

test('a window that moves on dials the seed it closed, and no peer that hung up or refused', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, MiB)
  const { infoHash, pieceLength, pieces, torrent } = fx.meta
  const serve = (piece, offset, length) => fx.bytes.subarray(piece * pieceLength + offset, piece * pieceLength + offset + length)
  const ports = {
    [SEED]: await listen(defer, (socket) => new ScriptedPeer({ infoHash, socket, serve }).connect().catch(() => {})),
    [HANGS_UP]: await listen(defer, (socket) => {
      const peer = new ScriptedPeer({ infoHash, socket })
      peer.connect().then(() => peer.close(), () => {})
    }),
    // discard: nobody listens there
    [REFUSES]: 9,
  }
  const host = countingHost({ routes: { [SEED]: '127.0.0.1', [HANGS_UP]: '127.0.0.1', [REFUSES]: '127.0.0.1' } })
  const { session, running } = await startEngine(defer, path.join(fx.root, 'leech'), { host })
  const handle = await running(session.addTorrentFile(torrent, '/dl'))
  const want = (piece) => session.prioritizePieces(handle, new Uint8Array(pieces).fill(PRIORITY.skip).fill(PRIORITY.normal, piece, piece + 1))
  const dials = (address) => host.connects.filter((dial) => dial.address === address).length

  want(0)
  for (const [address, port] of Object.entries(ports)) dialTcp(session, handle, address, port)
  for (let piece = 0; piece < pieces; piece++) {
    if (piece > 0) want(piece)
    await waitFor(`piece ${piece}`, () => session.status(handle).numPiecesHave > piece, 10_000)
    await waitFor('the seed to be let go', () => session.status(handle).state !== TORRENT_STATE.downloading && session.status(handle).numPeers === 0)
  }
  assert.deepEqual([SEED, HANGS_UP, REFUSES].map(dials), [pieces, 1, 1])
})

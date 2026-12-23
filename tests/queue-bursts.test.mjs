// libtorrent's queue runs three downloads (active_downloads), and those that were slow for a minute (auto_manage_startup)
// beside them. One of those has to be fast for a minute before it takes a place again (patch 0019). The engine reads
// performance.now, so moved ahead, minutes pass at once.

import assert from 'node:assert/strict'
import test from 'node:test'

import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { MiB, fixture, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

const now = performance.now.bind(performance)
let ahead = 0
performance.now = () => now() + ahead
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('a few seconds in which four slow downloads get data stop none of them', async (t) => {
  const defer = teardown(t)
  const { session, running } = await startEngine(defer, tempDir(defer))
  const downloads = [1, 2, 3, 4].map((seed) => {
    const fx = fixture(defer, 4 * MiB, undefined, seed)
    return { fx, handle: session.addTorrentFile(fx.meta.torrent, `/${seed}`), asked: [] }
  })
  const minutes = async (count) => {
    for (let i = 0; i < count * 12; i++) { ahead += 5_000; await sleep(50) }
  }
  const all = Promise.all(downloads.map(({ handle }) => running(handle)))
  await minutes(2)
  await all
  // the last to start has to be slow for a minute as well
  await minutes(2)

  for (const download of downloads) {
    const [ours, theirs] = streamPipe()
    download.peer = new ScriptedPeer({
      infoHash: download.fx.meta.infoHash, socket: theirs,
      serve: (...request) => { download.asked.push(request); return null },
    })
    const open = download.peer.connect()
    session.addPeerStream(download.handle, ours)
    await open
  }
  for (let second = 0; second < 6; second++) {
    for (const { fx, asked, peer } of downloads) {
      const [piece, offset, length] = await waitFor('a request', () => asked.shift())
      const at = piece * fx.meta.pieceLength + offset
      peer.send(piece, offset, fx.bytes.subarray(at, at + length))
    }
    await sleep(1000)
  }
  assert.deepEqual(downloads.map(({ handle }) => session.status(handle).paused), [false, false, false, false])
  assert.deepEqual(downloads.map(({ peer }) => peer.closed), [false, false, false, false])
})

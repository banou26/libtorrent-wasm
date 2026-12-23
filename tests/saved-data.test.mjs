// Resume data that version 0.3.37 wrote, whose engine was libtorrent 2.0.12 (d3dac5dfc): the same files as a torrent of each
// kind, taken in part, one of them skipped and one at the highest priority. It lies in people's browsers, so a newer engine
// has to go on where that one stopped.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { FIXTURES, contentFor } from './fixtures/v2.mjs'
import { bdecode } from './rig/make-torrent.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { done, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

const BLOCK = 16 * 1024

// blocks as piece:block, and the totals the old engine gave when it saved
const KINDS = {
  v1: {
    held: '0:0 0:1 3:0 5:0 5:1 7:0',
    missing: '2:0 2:1 3:1 4:0 4:1 6:0 6:1 7:1 8:0 8:1 9:0',
    totals: { numPiecesHave: 2, totalDone: 98_304, totalWanted: 267_721, totalWantedDone: 98_304 },
    // the tier between them held a WebSocket tracker alone, and was saved as an empty string
    trackers: ['udp://one.test:1/announce', 'http://three.test/announce'],
  },
  // every file begins a piece here, and padding fills up its last one
  hybrid: {
    held: '0:0 1:0 3:0 3:1 3:2 3:3 4:0',
    missing: '1:1 4:1 4:2 4:3 5:0 5:1 5:2 5:3 6:0 7:0',
    totals: { numPiecesHave: 2, totalDone: 99_304, totalWanted: 234_953, totalWantedDone: 99_304 },
    trackers: [],
  },
}
KINDS.v2 = KINDS.hybrid

const kept = (resume) => {
  const { pieces, unfinished, piece_priority, file_priority, total_downloaded, active_time } = bdecode(Buffer.from(resume))
  return { pieces, unfinished, piece_priority, file_priority, total_downloaded, minutes: Math.floor(active_time / 60) }
}

test('a download that an older engine saved goes on where it stopped', async (t) => {
  for (const [kind, { held, missing, totals, trackers }] of Object.entries(KINDS)) {
    await t.test(kind, async (t) => {
      const defer = teardown(t)
      const saved = fs.readFileSync(path.join(FIXTURES, '..', 'saved', `${kind}.resume`))
      const { session, storage, running } = await startEngine(defer, tempDir(defer))
      const handle = session.addTorrentWithResume(saved, '/dl')
      const { files, pieceLength, storageIndex, totalSize } = await waitFor('the files', () => session.files(handle))
      const content = Buffer.alloc(totalSize)
      for (const { path: name, size, offset, pad } of files) {
        if (!pad) contentFor(name.replace('Pack', 'pow2-pieces'), size).copy(content, offset)
      }
      for (const [piece, block] of held.split(' ').map((at) => at.split(':').map(Number))) {
        const from = piece * pieceLength + block * BLOCK
        for (const [index, { size, offset, pad }] of files.entries()) {
          const [start, end] = [Math.max(from, offset), Math.min(from + BLOCK, offset + size)]
          if (!pad && start < end) storage.write(storageIndex, index, start - offset, content.subarray(start, end))
        }
      }

      // a check of the files would lose the pieces it has in part
      await running(handle)
      const status = session.status(handle)
      assert.deepEqual(Object.fromEntries(Object.keys(totals).map((key) => [key, status[key]])), totals)
      assert.deepEqual(kept(await session.saveResumeData(handle)), kept(saved))
      assert.deepEqual((await session.trackers(handle)).map(({ url }) => url), trackers)

      const [ours, theirs] = streamPipe()
      const peer = new ScriptedPeer({
        infoHash: session.infohash(handle), socket: theirs,
        serve: (piece, offset, length) => content.subarray(piece * pieceLength + offset, piece * pieceLength + offset + length),
      })
      const open = peer.connect()
      session.addPeerStream(handle, ours)
      await open
      await waitFor('the rest', () => done(session, handle))
      assert.equal(peer.requests.map(({ piece, offset }) => `${piece}:${offset / BLOCK}`).sort().join(' '), missing)
      for (const [index, { path: name, size, offset, pad }] of files.entries()) {
        if (pad || !size || name.endsWith('c-exact-piece.bin')) continue
        assert.ok(content.subarray(offset, offset + size).equals(Buffer.from(await session.read(handle, index, 0, size))), name)
      }
    })
  }
})

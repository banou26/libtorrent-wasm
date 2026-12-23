// A torrent may give two files one name, or names that differ only in the case of a letter, which a Mac, Windows and Safari's
// browser storage take for one. libtorrent then renames the later file, and the disk layer has to use those names.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import test from 'node:test'

import { bencode } from './rig/make-torrent.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { done, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

test('files of one name are kept apart', async (t) => {
  const defer = teardown(t)
  const PIECE = 16 * 1024
  const names = [['readme.txt'], ['readme.txt'], ['ReadMe.txt'], ['extras', 'one.txt'], ['Extras']]
  const bytes = names.map(() => crypto.randomBytes(PIECE))
  const info = {
    name: 'pack', 'piece length': PIECE, files: names.map((path) => ({ length: PIECE, path })),
    pieces: Buffer.concat(bytes.map((file) => crypto.createHash('sha1').update(file).digest())),
  }
  const { session, storage, running } = await startEngine(defer, tempDir(defer))
  const handle = await running(session.addTorrentFile(bencode({ info }), '/dl'))
  const { files, storageIndex } = session.files(handle)
  assert.deepEqual(files.map(({ path }) => path),
    ['pack/readme.txt', 'pack/readme.1.txt', 'pack/ReadMe.2.txt', 'pack/extras/one.txt', 'pack/Extras.1'])

  const [ours, theirs] = streamPipe()
  const peer = new ScriptedPeer({
    infoHash: session.infohash(handle), socket: theirs, serve: (piece, offset, length) => bytes[piece].subarray(offset, offset + length),
  })
  const open = peer.connect()
  session.addPeerStream(handle, ours)
  await open
  await waitFor('every file', () => done(session, handle))
  for (const [n, { path }] of files.entries()) assert.ok(bytes[n].equals(fs.readFileSync(storage.filePath(storageIndex, n))), path)
})

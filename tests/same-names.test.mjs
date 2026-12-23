// A torrent may give two files one name, or names that differ only in the case of a letter, which a Mac, Windows and Safari's
// browser storage take for one. libtorrent then renames the later file, and the disk layer has to use those names.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import test from 'node:test'

import { bdecode, bencode } from './rig/make-torrent.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { done, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'
import { streamPipe } from './rig/stream-pipe.mjs'

const PIECE = 16 * 1024
const names = [['readme.txt'], ['readme.txt'], ['ReadMe.txt'], ['extras', 'one.txt'], ['Extras']]
const bytes = names.map(() => crypto.randomBytes(PIECE))
const info = {
  name: 'pack', 'piece length': PIECE, files: names.map((path) => ({ length: PIECE, path })),
  pieces: Buffer.concat(bytes.map((file) => crypto.createHash('sha1').update(file).digest())),
}

/** An engine that has all of it from one peer. */
const downloaded = async (defer) => {
  const engine = await startEngine(defer, tempDir(defer))
  const { session, running } = engine
  const handle = await running(session.addTorrentFile(bencode({ info }), '/dl'))
  const [ours, theirs] = streamPipe()
  const peer = new ScriptedPeer({
    infoHash: session.infohash(handle), socket: theirs, serve: (piece, offset, length) => bytes[piece].subarray(offset, offset + length),
  })
  const open = peer.connect()
  session.addPeerStream(handle, ours)
  await open
  await waitFor('every file', () => done(session, handle))
  return { ...engine, handle }
}

test('files of one name are kept apart', async (t) => {
  const { session, storage, handle } = await downloaded(teardown(t))
  const { files, storageIndex } = session.files(handle)
  assert.deepEqual(files.map(({ path }) => path),
    ['pack/readme.txt', 'pack/readme.1.txt', 'pack/ReadMe.2.txt', 'pack/extras/one.txt', 'pack/Extras.1'])
  for (const [n, { path }] of files.entries()) assert.ok(bytes[n].equals(fs.readFileSync(storage.filePath(storageIndex, n))), path)
})

test('such a torrent is checked when an older engine saved it, as that one looked for them under one name', async (t) => {
  const defer = teardown(t)
  const { session, storage, handle, dir } = await downloaded(defer)
  const saved = bdecode(Buffer.from(await session.saveResumeData(handle)))
  for (const n of [1, 2, 4]) fs.rmSync(storage.filePath(session.files(handle).storageIndex, n))
  for (const [version, pieces] of [[saved['libtorrent-version'], 5], ['2.0.12.0', 2]]) {
    const next = await startEngine(defer, dir)
    const again = await next.running(next.session.addTorrentWithResume(bencode({ ...saved, 'libtorrent-version': version }), '/dl'))
    await waitFor(`its pieces, saved by ${version}`, () => next.session.status(again)?.numPiecesHave === pieces)
  }
})

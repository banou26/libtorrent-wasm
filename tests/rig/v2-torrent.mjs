// A v2 or hybrid torrent of one file (BEP 52) as its peers hold it: the metadata, and the answers to the engine's requests
// for hashes, which a magnet link leaves to them.

import crypto from 'node:crypto'

import { bencode } from './make-torrent.mjs'

const BLOCK = 16 * 1024
const digest = (kind, ...parts) => parts.reduce((hash, part) => hash.update(part), crypto.createHash(kind)).digest()

/** The layers of a file's hash tree: its block hashes, filled up with zeros to a power of two, first, and its root last. */
const treeOf = (bytes) => {
  const blocks = Math.ceil(bytes.length / BLOCK)
  const layers = [Array.from({ length: 2 ** Math.ceil(Math.log2(blocks)) }, (_, i) =>
    (i < blocks ? digest('sha256', bytes.subarray(i * BLOCK, (i + 1) * BLOCK)) : Buffer.alloc(32)))]
  while (layers.at(-1).length > 1) {
    const below = layers.at(-1)
    layers.push(Array.from({ length: below.length / 2 }, (_, i) => digest('sha256', below[2 * i], below[2 * i + 1])))
  }
  return layers
}

/**
 * `info` is the bencoded info dictionary, `infoHash` its v2 hash and `infoHashV1` the v1 hash a hybrid torrent has as well,
 * both in hex. `hashes(request)` is what a peer answers to a request as ScriptedPeer hands it over.
 */
export const makeV2 = (bytes, pieceLength, { hybrid = false, name = 'fixture.bin' } = {}) => {
  const layers = treeOf(bytes)
  const pieces = Array.from({ length: Math.ceil(bytes.length / pieceLength) }, (_, i) =>
    digest('sha1', bytes.subarray(i * pieceLength, (i + 1) * pieceLength)))
  const info = bencode({
    'file tree': { [name]: { '': { length: bytes.length, 'pieces root': layers.at(-1)[0] } } },
    'meta version': 2,
    name,
    'piece length': pieceLength,
    ...(hybrid ? { length: bytes.length, pieces: Buffer.concat(pieces) } : {}),
  })
  return {
    info,
    infoHash: digest('sha256', info).toString('hex'),
    infoHashV1: hybrid ? digest('sha1', info).toString('hex') : null,
    pieces: pieces.length,
    hashes: ({ base, index, count, proof }) => {
      const out = layers[base].slice(index, index + count)
      // then the hashes on the way up to the root that the asked ones do not give
      for (let up = Math.log2(count); up <= proof && base + up < layers.length - 1; up++) out.push(layers[base + up][(index >> up) ^ 1])
      return Buffer.concat(out)
    },
  }
}

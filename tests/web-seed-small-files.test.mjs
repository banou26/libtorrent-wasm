// A web seed gets one request for every file in a piece, so a piece of very small files takes more bytes to ask for than it
// brings. Upstream leaves such pieces out, and a download with no other source never ended (patch 0023).

import crypto from 'node:crypto'
import http from 'node:http'
import test from 'node:test'

import { countingHost } from './rig/counting-host.mjs'
import { bencode } from './rig/make-torrent.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { done, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'

test('a folder of very small files comes from its web seed alone', async (t) => {
  const defer = teardown(t)
  const PIECE = 16 * 1024
  const files = new Map(Array.from({ length: 200 }, (_, n) => [`note-${n}.txt`, crypto.randomBytes(200)]))
  const content = Buffer.concat([...files.values()])
  const server = http.createServer((request, response) => {
    const bytes = files.get(request.url.replace('/pub/notes/', ''))
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range).map(Number)
    response.writeHead(206, { 'content-range': `bytes ${from}-${to}/${bytes.length}`, 'content-length': to - from + 1 })
    response.end(bytes.subarray(from, to + 1))
  })
  defer(() => { server.closeAllConnections(); server.close() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

  const info = {
    name: 'notes', 'piece length': PIECE, files: [...files].map(([name, bytes]) => ({ length: bytes.length, path: [name] })),
    pieces: Buffer.concat(Array.from({ length: Math.ceil(content.length / PIECE) }, (_, n) => crypto.createHash('sha1').update(content.subarray(n * PIECE, (n + 1) * PIECE)).digest())),
  }
  const { session, running } = await startEngine(defer, tempDir(defer), { host: countingHost() })
  const handle = await running(session.addTorrentFile(bencode({ info, 'url-list': `http://127.0.0.1:${server.address().port}/pub/` }), '/dl'))
  await waitFor('every file', () => done(session, handle))
})

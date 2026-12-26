// How many people a torrent calls the moment a tracker names them. Somebody waits for one that has no file list yet or that is
// watched, and one person in ten answers: such a torrent calls 100, any other 30 (patch 0037).

import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

import { TORRENT_FLAG } from '../build/index.js'
import { countingHost } from './rig/counting-host.mjs'
import { bencode } from './rig/make-torrent.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { MiB, fixture, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'

/** A tracker that names 200 people, none of them on this machine. */
const tracker = (defer) => new Promise((resolve) => {
  const people = Buffer.concat(Array.from({ length: 200 }, (_, i) => Buffer.from([198, 51, 100, i + 1, 0x1a, 0xe1])))
  const server = http.createServer((_, res) => res.end(bencode({ interval: 1800, peers: people })))
  defer(() => { server.closeAllConnections(); server.close() })
  // libtorrent announces to a loopback http tracker only when its path is exactly /announce
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/announce`))
})

for (const [kind, add, atOnce] of [
  ['has no file list yet', (session, fx, url) => session.addMagnet(`magnet:?xt=urn:btih:${fx.meta.infoHash}&tr=${encodeURIComponent(url)}`, '/dl'), 100],
  ['is watched', (session, fx, url) => {
    const handle = session.addTorrentFile(fx.meta.torrent, '/dl')
    session.setFlag(handle, TORRENT_FLAG.stayConnected, true)
    session.addTrackers(handle, [url])
    return handle
  }, 100],
  ['nobody waits for', (session, fx, url) => {
    const handle = session.addTorrentFile(fx.meta.torrent, '/dl')
    session.addTrackers(handle, [url])
    return handle
  }, 30],
]) test(`a torrent that ${kind} calls ${atOnce} people at once`, async (t) => {
  const defer = teardown(t)
  const url = await tracker(defer), fx = fixture(defer, MiB), host = countingHost()
  const { session, running } = await startEngine(defer, tempDir(defer), { host })
  await running(add(session, fx, url))
  const called = () => new Set(host.datagrams.filter(({ address }) => address.startsWith('198.51.100.')).map(({ address }) => address)).size
  await waitFor('the first call', () => called() > 0)
  await sleep(100)
  // and 30 more where a second went by meanwhile
  assert.ok(called() >= atOnce && called() <= atOnce + 30, `${called()} calls`)
})

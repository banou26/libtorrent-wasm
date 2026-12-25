// A relay or tunnel switch can leave the engine on another port: a replaced tunnel's ports are refused
// for good, so the udp socket heals on a new one, and trackers have to be given that one at once or
// every peer they hand out dials a port nobody holds. The real engine in a worker, behind a relay
// taken away and back with its old ports refused, announcing to a tracker on this machine.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'

const ENGINE = new URL('./rig/outage-swarm.mjs', import.meta.url)
const GONE = 'the port is not a public port of the tunnel'
// An announce's reply is let in before anything else happens: while one is in flight a pause sends no 'stopped'
// (announce_infohash::can_announce refuses while updating), and a relay dropped then takes the reply with it.
const REPLY_MS = 2_000

// libtorrent announces to a loopback http tracker only when its path is exactly /announce
const tracker = (t) => new Promise((resolve) => {
  const announces = []
  const server = http.createServer((req, res) => {
    const query = new URL(req.url, 'http://tracker').searchParams
    announces.push({ port: Number(query.get('port')), event: query.get('event') ?? 'none' })
    res.end('d8:intervali1800e5:peers0:e')
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  server.listen(0, '127.0.0.1', () => resolve({ announces, url: `http://127.0.0.1:${server.address().port}/announce` }))
})

/** A leech behind a relay, announced to a tracker of its own. */
const leech = async (t, options) => {
  const { announces, url } = await tracker(t)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-announce-move-'))
  const magnet = `magnet:?xt=urn:btih:${crypto.randomBytes(20).toString('hex')}&dn=move&tr=${encodeURIComponent(url)}`
  const worker = new Worker(ENGINE, { workerData: { role: 'leech', dir, magnet, relay: true, ...options } })
  t.after(async () => {
    await worker.terminate()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  let last = null
  worker.on('message', (report) => { last = report })
  const until = async (what, pass, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      const value = pass()
      if (value) return value
    }
    assert.fail(`${what}: not within ${ms / 1000} s, last report ${JSON.stringify(last)}, announces ${JSON.stringify(announces)}`)
  }
  // a pause and a resume, each announced, and the ports they were announced with
  const pauseResume = async () => {
    await sleep(REPLY_MS)
    const from = announces.length
    worker.postMessage('pause')
    await until('the stopped announce', () => announces.slice(from).some((a) => a.event === 'stopped'), 10_000)
    worker.postMessage('resume')
    await until('the started announce', () => announces.slice(from).some((a) => a.event === 'started'), 10_000)
    return [...new Set(announces.slice(from).map((a) => a.port))]
  }
  return { announces, worker, until, pauseResume, last: () => last }
}

/** A leech announced on its reserved port, then moved: its relay dropped and back with that port refused. */
const moved = async (t, noExport) => {
  const { announces, worker, until, pauseResume, last } = await leech(t, { noExport })
  const old = await until('the first announce', () => last()?.port && announces.some((a) => a.port === last().port) && last().port, 30_000)
  await sleep(REPLY_MS)
  worker.postMessage('drop')
  await sleep(300)
  worker.postMessage({ restore: { portsGone: GONE } })
  const port = await until('the udp socket back on another port', () => {
    const udp = last()?.listeners.find((l) => l.transport === 'udp')
    return udp?.up && udp.port !== old && udp.port
  }, 10_000)
  return { announces, old, port, until, pauseResume, last }
}

describe('the port a tracker is told', { concurrency: true }, () => {
  it('is the new one within seconds of the udp socket healing on another, and on every announce after', async (t) => {
    const { announces, port, until, pauseResume, last } = await moved(t, false)
    const healedAt = Date.now()
    await until('an announce of the new port', () => announces.some((a) => a.port === port), 8_000)
    t.diagnostic(`announced ${Date.now() - healedAt} ms after the socket was back`)
    assert.deepEqual([last().port, last().portOpen], [port, true])
    assert.deepEqual(await pauseResume(), [port])
  })

  it('control: an engine that cannot be told announces the dead port', async (t) => {
    const { announces, old, port, pauseResume } = await moved(t, true)
    assert.deepEqual(await pauseResume(), [old])
    assert.ok(!announces.some((a) => a.port === port), `the new port was announced: ${JSON.stringify(announces)}`)
  })

  it('is the one the udp socket was granted where none was reserved, on the second try at the latest', async (t) => {
    const { announces, until, pauseResume, last } = await leech(t, { reserveListenPort: false })
    const port = await until('the udp socket up', () => last()?.listeners.find((l) => l.transport === 'udp' && l.up)?.port, 10_000)
    // the first announce may be on its way by then, which leaves it to the one ANNOUNCE_AGAIN_MS later
    await until('an announce of its port', () => announces.some((a) => a.port === port), 40_000)
    assert.deepEqual([last().port, last().portOpen], [port, true])
    assert.deepEqual(await pauseResume(), [port])
  })
})

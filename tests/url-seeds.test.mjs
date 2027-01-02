// End-to-end tests for live BEP 19 url seed management (urlSeeds, addUrlSeed, removeUrlSeed),
// covering plain HTTP, verified HTTPS with custom CA, TLS rejection, removal, and validation.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import test from 'node:test'

import { countingHost } from './rig/counting-host.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { done, fixture, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'

// ---------------------------------------------------------------- minimal ASN.1 DER X.509 v3 certs

const derLen = (len) => {
  if (len < 0x80) return Buffer.from([len])
  const bytes = []
  for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
}

const seq = (...parts) => tlv(0x30, ...parts)
const setOf = (...parts) => tlv(0x31, ...parts)
const intBuf = (buf) => {
  let start = 0
  while (start < buf.length - 1 && buf[start] === 0) start++
  const slice = buf.subarray(start)
  return tlv(0x02, slice[0] & 0x80 ? Buffer.concat([Buffer.from([0]), slice]) : slice)
}
const intNum = (n) => {
  const bytes = []
  let v = n
  do { bytes.unshift(v & 0xff); v >>= 8 } while (v > 0)
  return intBuf(Buffer.from(bytes))
}
const oid = (dotted) => {
  const parts = dotted.split('.').map(Number)
  const out = [parts[0] * 40 + parts[1]]
  for (const part of parts.slice(2)) {
    const enc = [part & 0x7f]
    for (let v = part >>> 7; v > 0; v >>>= 7) enc.unshift((v & 0x7f) | 0x80)
    out.push(...enc)
  }
  return tlv(0x06, Buffer.from(out))
}
const bitString = (buf) => tlv(0x03, Buffer.from([0]), buf)
const octetString = (buf) => tlv(0x04, buf)
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'))
const utcTime = (d) => {
  const p = (n) => String(n).padStart(2, '0')
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  return tlv(0x17, Buffer.from(s, 'ascii'))
}
const dn = (cn) => seq(setOf(seq(oid('2.5.4.3'), utf8(cn))))
const ext = (id, critical, value) =>
  seq(oid(id), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), octetString(value))

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'))

const toPem = (der) => {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n')
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`
}

const signCert = ({ subjectCn, issuerCn, publicKey, signerKey, isCa, dnsNames = [] }) => {
  const serial = crypto.randomBytes(12)
  serial[0] &= 0x7f
  serial[0] |= 0x01
  const now = Date.now()
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const exts = [
    ext('2.5.29.19', true, isCa ? seq(tlv(0x01, Buffer.from([0xff]))) : seq()),
    ext('2.5.29.15', true, isCa ? tlv(0x03, Buffer.from([2, 0x04])) : tlv(0x03, Buffer.from([7, 0x80]))),
  ]
  if (dnsNames.length) {
    exts.push(ext('2.5.29.17', false, seq(...dnsNames.map((h) => tlv(0x82, Buffer.from(h, 'ascii'))))))
    exts.push(ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))))
  }
  const tbs = seq(
    tlv(0xa0, intNum(2)),
    intBuf(serial),
    ECDSA_SHA256,
    dn(issuerCn),
    seq(utcTime(new Date(now - 3600_000)), utcTime(new Date(now + 7 * 86400_000))),
    dn(subjectCn),
    spki,
    tlv(0xa3, seq(...exts)),
  )
  const sig = crypto.sign('sha256', tbs, signerKey)
  return toPem(seq(tbs, ECDSA_SHA256, bitString(sig)))
}

const makePki = () => {
  const caKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const caPem = signCert({
    subjectCn: 'Ripple Webseed Test Root CA',
    issuerCn: 'Ripple Webseed Test Root CA',
    publicKey: caKeys.publicKey,
    signerKey: caKeys.privateKey,
    isCa: true,
  })
  const issue = (host) => {
    const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const cert = signCert({
      subjectCn: host,
      issuerCn: 'Ripple Webseed Test Root CA',
      publicKey: keys.publicKey,
      signerKey: caKeys.privateKey,
      isCa: false,
      dnsNames: [host],
    })
    return { cert, key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) }
  }
  return { caPem, issue }
}

const PKI = makePki()
const WEBSEED_HOST = 'webseed.private.test'
const WEBSEED_IP = '203.0.113.11'

const serveRange = (bytes, state, delayMs = 0, beforeSend = undefined) => (req, res) => {
  state.requests.push(req.url)
  if (req.socket?.servername !== undefined) state.snis.push(req.socket.servername ?? null)
  const send = () => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    if (!match) {
      res.writeHead(200, { 'content-length': bytes.length, 'accept-ranges': 'bytes' })
      res.end(bytes)
      return
    }
    const from = Number(match[1])
    const to = match[2] === '' ? bytes.length - 1 : Math.min(Number(match[2]), bytes.length - 1)
    res.writeHead(206, {
      'content-range': `bytes ${from}-${to}/${bytes.length}`,
      'content-length': to - from + 1,
      'accept-ranges': 'bytes',
    })
    res.end(bytes.subarray(from, to + 1))
  }
  const dispatch = () => {
    if (delayMs > 0) setTimeout(send, delayMs)
    else send()
  }
  if (beforeSend) void Promise.resolve(beforeSend(state.requests.length)).then(dispatch, () => res.destroy())
  else dispatch()
}

const waitForAsync = async (what, predicate, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`)
}

const sha256File = (filePath) => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')

test('addUrlSeed downloads a torrent over HTTP and persists in resume data', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, 256 * 1024, 64 * 1024)
  const state = { requests: [], snis: [] }
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  defer(() => releaseFirst())
  const server = http.createServer(serveRange(fx.bytes, state, 0, (count) => count === 1 ? firstGate : undefined))
  defer(() => { server.closeAllConnections(); server.close() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/fixture.bin`

  const dlDir = tempDir(defer)
  const { session, running } = await startEngine(defer, dlDir, { host: countingHost() })
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))
  assert.deepEqual(session.urlSeeds(handle), [])

  assert.equal(session.addUrlSeed(handle, url), true)
  await waitFor('url seed registered', () => session.urlSeeds(handle).includes(url))
  await waitFor('first HTTP web seed request received', () => state.requests.length >= 1, 10_000)
  await waitForAsync(
    'connected peer with connectionType === 1',
    async () => (await session.peers(handle)).some((p) => p.connectionType === 1),
    10_000,
  )
  releaseFirst()

  await waitFor('download completes from HTTP web seed', () => done(session, handle), 15_000)
  assert.equal(sha256File(path.join(dlDir, 'dl', fx.meta.name)), fx.sha256)
  assert.ok(state.requests.length >= 1)

  const resume = await session.saveResumeData(handle)
  const dlDir2 = tempDir(defer)
  const second = await startEngine(defer, dlDir2, { host: countingHost() })
  const handle2 = await second.running(second.session.addTorrentWithResume(resume, '/dl'))
  await waitFor('resume data preserves url seed', () => second.session.urlSeeds(handle2).includes(url), 10_000)
})

test('addUrlSeed downloads over HTTPS with trusted CA and rejects untrusted certificates', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, 256 * 1024, 64 * 1024)
  const leaf = PKI.issue(WEBSEED_HOST)
  const state = { requests: [], snis: [], tlsErrors: [] }
  const server = https.createServer({ cert: leaf.cert, key: leaf.key }, serveRange(fx.bytes, state))
  server.on('tlsClientError', (err) => state.tlsErrors.push(err.message))
  defer(() => { server.closeAllConnections(); server.close() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `https://${WEBSEED_HOST}:${server.address().port}/fixture.bin`

  const hostFactory = () => {
    const base = countingHost({ routes: { [WEBSEED_IP]: '127.0.0.1' } })
    return {
      ...base,
      dnsLookup: async (hostname) => hostname === WEBSEED_HOST ? { address: WEBSEED_IP, family: 4 } : undefined,
    }
  }

  // First verify untrusted certificate is rejected before sending any HTTP request.
  const untrustedHost = hostFactory()
  const untrusted = await startEngine(defer, tempDir(defer), { host: untrustedHost })
  const badHandle = await untrusted.running(untrusted.session.addTorrentFile(fx.meta.torrent, '/dl'))
  assert.equal(untrusted.session.addUrlSeed(badHandle, url), true)
  await waitFor('engine connects to untrusted HTTPS web seed', () => untrustedHost.connects.some((c) => c.address === WEBSEED_IP), 15_000)
  await waitFor('TLS failure alert received by server', () => state.tlsErrors.some((m) => /unknown ca|certificate|alert/i.test(m)), 15_000)
  assert.equal(state.requests.length, 0, 'HTTP request must not be sent over an untrusted certificate')
  assert.equal(untrusted.session.status(badHandle)?.totalDone ?? 0, 0)

  // Next verify hostname mismatch under a trusted CA is rejected before sending any HTTP request.
  const wrongLeaf = PKI.issue('other.private.test')
  const wrongState = { requests: [], snis: [], tlsErrors: [] }
  const wrongServer = https.createServer({ cert: wrongLeaf.cert, key: wrongLeaf.key }, serveRange(fx.bytes, wrongState))
  wrongServer.on('tlsClientError', (err) => wrongState.tlsErrors.push(err.message))
  defer(() => { wrongServer.closeAllConnections(); wrongServer.close() })
  await new Promise((resolve) => wrongServer.listen(0, '127.0.0.1', resolve))
  const wrongUrl = `https://${WEBSEED_HOST}:${wrongServer.address().port}/fixture.bin`
  const wrongHost = hostFactory()
  const wrongEngine = await startEngine(defer, tempDir(defer), { host: wrongHost, extraCaPem: PKI.caPem })
  const wrongHandle = await wrongEngine.running(wrongEngine.session.addTorrentFile(fx.meta.torrent, '/dl'))
  assert.equal(wrongEngine.session.addUrlSeed(wrongHandle, wrongUrl), true)
  await waitFor('engine connects to mismatched-hostname HTTPS web seed', () => wrongHost.connects.some((c) => c.address === WEBSEED_IP), 15_000)
  await waitFor('hostname mismatch TLS alert received by server', () => wrongState.tlsErrors.length >= 1, 15_000)
  assert.equal(wrongState.requests.length, 0, 'HTTP request must not be sent when cert hostname does not match')
  assert.equal(wrongEngine.session.status(wrongHandle)?.totalDone ?? 0, 0)

  // Now verify trusted CA completes the download end-to-end with SNI.
  const trustedDir = tempDir(defer)
  const trusted = await startEngine(defer, trustedDir, { host: hostFactory(), extraCaPem: PKI.caPem })
  const goodHandle = await trusted.running(trusted.session.addTorrentFile(fx.meta.torrent, '/dl'))
  assert.equal(trusted.session.addUrlSeed(goodHandle, url), true)
  await waitFor('download completes from HTTPS web seed', () => done(trusted.session, goodHandle), 15_000)
  assert.equal(state.snis[0], WEBSEED_HOST, 'TLS SNI must carry web seed hostname')
  assert.equal(sha256File(path.join(trustedDir, 'dl', fx.meta.name)), fx.sha256)
})

test('removeUrlSeed removes the seed and stops reading from it', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, 512 * 1024, 64 * 1024)
  const state = { requests: [], snis: [] }
  const server = http.createServer(serveRange(fx.bytes, state, 250))
  defer(() => { server.closeAllConnections(); server.close() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/fixture.bin`

  const { session, running } = await startEngine(defer, tempDir(defer), { host: countingHost() })
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))
  assert.equal(session.addUrlSeed(handle, url), true)
  await waitFor('url seed added', () => session.urlSeeds(handle).includes(url))
  await waitFor('url seed receives a request', () => state.requests.length >= 1, 10_000)

  assert.equal(session.removeUrlSeed(handle, url), true)
  await waitFor('url seed removed', () => !session.urlSeeds(handle).includes(url), 10_000)
  await waitForAsync('web seed peer disconnected', async () => (await session.peers(handle)).every((p) => p.connectionType !== 1), 10_000)
  const requestsAfterDisconnect = state.requests.length
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(state.requests.length, requestsAfterDisconnect, 'removed web seed must stop receiving requests')
})

test('addUrlSeed rejects invalid URLs and unknown handles', async (t) => {
  const defer = teardown(t)
  const fx = fixture(defer, 64 * 1024, 64 * 1024)
  const { session, running } = await startEngine(defer, tempDir(defer))
  const handle = await running(session.addTorrentFile(fx.meta.torrent, '/dl'))

  assert.equal(session.addUrlSeed(handle, 'ftp://example.test/file'), false)
  assert.equal(session.addUrlSeed(handle, 'javascript:alert(1)'), false)
  assert.equal(session.addUrlSeed(handle, ''), false)
  assert.equal(session.addUrlSeed(handle, 'http://example.test/a b'), false)
  assert.equal(session.addUrlSeed(handle, 'http://example.test:0/file'), false)
  assert.equal(session.addUrlSeed(handle, 'http://example.test:70000/file'), false)
  assert.equal(session.addUrlSeed(handle, 'http://example.test/a\nhttp://example.test/b'), false)
  assert.equal(session.addUrlSeed(99999, 'http://example.test/file'), false)
  assert.equal(session.removeUrlSeed(99999, 'http://example.test/file'), false)
  assert.deepEqual(
    session.addUrlSeeds(handle, ['HTTP://example.test/ok', 'ftp://example.test/bad']),
    ['ftp://example.test/bad'],
  )
  await waitFor('valid seed accepted', () => session.urlSeeds(handle).includes('http://example.test/ok'))
})

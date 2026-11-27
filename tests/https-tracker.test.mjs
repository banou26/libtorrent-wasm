// End-to-end HTTPS tracker announces with TLS certificate and hostname verification.
//
// Private trackers overwhelmingly use https:// announce URLs carrying a per-user passkey. Without
// TLS validation, a MitM could steal the passkey; without an embedded CA bundle, every https://
// tracker fails in WASM because Emscripten's MEMFS has no /etc/ssl/certs.
//
// Everything stays on this machine: a countingHost maps a TEST-NET-3 address (203.0.113.10) onto
// 127.0.0.1 and answers DNS for `tracker.private.test`, so libtorrent exercises real DNS lookup,
// SNI, X.509 chain validation, host_name_verification, passkey path/query strings (bypassing the
// loopback-only /announce SSRF restriction), peer connection, and event=stopped without touching
// the public internet.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import test from 'node:test'

import { countingHost } from './rig/counting-host.mjs'
import { bdecode, bencode, makeTorrent, writeFixture } from './rig/make-torrent.mjs'
import { waitFor } from './rig/peer-handshake.mjs'
import { ScriptedPeer } from './rig/scripted-peer.mjs'
import { listen, startEngine, teardown, tempDir } from './rig/stream-engine.mjs'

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
    // basicConstraints: CA:TRUE / CA:FALSE
    ext('2.5.29.19', true, isCa ? seq(tlv(0x01, Buffer.from([0xff]))) : seq()),
    // keyUsage: keyCertSign (bit 5 -> 0x04) for CA, digitalSignature (bit 0 -> 0x80) for leaf
    ext('2.5.29.15', true, isCa ? tlv(0x03, Buffer.from([2, 0x04])) : tlv(0x03, Buffer.from([7, 0x80]))),
  ]
  if (dnsNames.length) {
    // subjectAltName: dNSName [2] IMPLICIT IA5String
    exts.push(ext('2.5.29.17', false, seq(...dnsNames.map((h) => tlv(0x82, Buffer.from(h, 'ascii'))))))
    // extKeyUsage: id-kp-serverAuth
    exts.push(ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))))
  }
  const tbs = seq(
    tlv(0xa0, intNum(2)), // v3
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

const makePki = (caName = 'Ripple Test Root CA') => {
  const caKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const caPem = signCert({
    subjectCn: caName,
    issuerCn: caName,
    publicKey: caKeys.publicKey,
    signerKey: caKeys.privateKey,
    isCa: true,
  })
  const issue = (host) => {
    const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const certPem = signCert({
      subjectCn: host,
      issuerCn: caName,
      publicKey: keys.publicKey,
      signerKey: caKeys.privateKey,
      isCa: false,
      dnsNames: [host],
    })
    // Sanity-check our DER encoding with Node's own OpenSSL parser before blaming the WASM engine.
    const x509 = new crypto.X509Certificate(certPem)
    const caX509 = new crypto.X509Certificate(caPem)
    assert.equal(x509.verify(caX509.publicKey), true)
    assert.equal(x509.checkHost(host), host)
    return { cert: certPem, key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) }
  }
  return { caPem, issue }
}

const PKI = makePki()
const TRACKER_HOST = 'tracker.private.test'
const TRACKER_IP = '203.0.113.10'
const PEER_IP = '203.0.113.20'

const compactPeer = (ip, port) => {
  const buf = Buffer.alloc(6)
  ip.split('.').forEach((octet, i) => { buf[i] = Number(octet) })
  buf.writeUInt16BE(port, 4)
  return buf
}

const httpsHost = () => {
  const base = countingHost({ routes: { [TRACKER_IP]: '127.0.0.1', [PEER_IP]: '127.0.0.1' } })
  return {
    ...base,
    dnsLookup: async (hostname) =>
      hostname === TRACKER_HOST ? { address: TRACKER_IP, family: 4 } : undefined,
  }
}

const startHttpsTracker = (defer, { cert, key, peers = Buffer.alloc(0) }) => new Promise((resolve) => {
  const tracker = { requests: [], events: [], snis: [], tlsErrors: 0 }
  const server = https.createServer({ cert, key }, (req, res) => {
    tracker.requests.push(req.url)
    tracker.events.push(/[?&]event=([a-z]+)/.exec(req.url)?.[1] ?? 'none')
    tracker.snis.push(req.socket.servername ?? null)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(bencode({ interval: 1800, peers }))
  })
  server.on('tlsClientError', () => { tracker.tlsErrors++ })
  defer(() => { server.closeAllConnections(); server.close() })
  server.listen(0, '127.0.0.1', () => resolve(Object.assign(tracker, { port: server.address().port })))
})

const makePrivateTorrent = (dir, announce) => {
  const file = path.join(dir, 'private.bin')
  writeFixture(file, 512 * 1024)
  const meta = makeTorrent({ file, pieceLength: 256 * 1024, private: true })
  const dict = bdecode(meta.torrent)
  const torrent = bencode({ announce, info: dict.info })
  return { ...meta, torrent }
}

const rowsWhen = async (session, handle, settled, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs
  let rows = await session.trackers(handle)
  while (!settled(rows) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100))
    rows = await session.trackers(handle)
  }
  return rows
}

const infoHashOf = (url) => {
  const escaped = /[?&]info_hash=([^&]*)/.exec(url)[1]
  return Buffer.from(escaped.replace(/%(..)/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString('hex')
}

// ---------------------------------------------------------------- tests

test('private torrent announces over HTTPS with trusted CA, discovers peer, and sends stopped', async (t) => {
  const defer = teardown(t)
  const dir = tempDir(defer)
  const leaf = PKI.issue(TRACKER_HOST)

  const connected = []
  let expectedHash = ''
  const peerPort = await listen(defer, (socket) => {
    connected.push(new ScriptedPeer({ infoHash: expectedHash, socket }).connect())
  })

  const tracker = await startHttpsTracker(defer, { ...leaf, peers: compactPeer(PEER_IP, peerPort) })
  const announceUrl = `https://${TRACKER_HOST}:${tracker.port}/deadbeef0123/announce?passkey=secret99`
  const meta = makePrivateTorrent(dir, announceUrl)
  expectedHash = meta.infoHash

  const host = httpsHost()
  const { session, running } = await startEngine(defer, path.join(dir, 'dl'), { host, extraCaPem: PKI.caPem })
  const handle = await running(session.addTorrentFile(meta.torrent, '/dl'))
  assert.equal(session.isPrivate(handle), true)

  await waitFor('HTTPS started announce', () => tracker.requests.length >= 1, 15_000)
  assert.equal(tracker.snis[0], TRACKER_HOST, 'TLS SNI must carry tracker hostname')
  assert.ok(tracker.requests[0].startsWith('/deadbeef0123/announce?passkey=secret99&'), `unexpected request URL: ${tracker.requests[0]}`)
  assert.equal(infoHashOf(tracker.requests[0]), meta.infoHash)
  assert.equal(tracker.events[0], 'started')

  const rows = await rowsWhen(session, handle, (list) => list.some((r) => r.url === announceUrl && r.verified))
  const row = rows.find((r) => r.url === announceUrl)
  assert.ok(row, `tracker row missing: ${JSON.stringify(rows)}`)
  assert.equal(row.verified, true)
  assert.equal(row.fails, 0)
  assert.equal(row.message, '')

  await waitFor('peer returned by HTTPS tracker to connect', () => connected.length >= 1, 15_000)
  await Promise.all(connected)
  await waitFor('session numPeers >= 1', () => (session.status(handle)?.numPeers ?? 0) >= 1, 10_000)

  session.removeTorrent(handle, false)
  await waitFor('HTTPS stopped announce', () => tracker.events.includes('stopped'), 15_000)
})

test('HTTPS tracker with untrusted certificate is rejected before sending passkey', async (t) => {
  const defer = teardown(t)
  const dir = tempDir(defer)
  const leaf = PKI.issue(TRACKER_HOST)

  const tracker = await startHttpsTracker(defer, leaf)
  const announceUrl = `https://${TRACKER_HOST}:${tracker.port}/secretpasskey/announce`
  const meta = makePrivateTorrent(dir, announceUrl)

  const host = httpsHost()
  // No extraCaPem: only the embedded Mozilla root bundle is trusted.
  const { session, running } = await startEngine(defer, path.join(dir, 'dl'), { host })
  const embedded = session.mod._lt_diag_embedded_ca_count()
  assert.ok(embedded >= 100, `expected embedded Mozilla CA bundle to load >=100 certs, got ${embedded}`)
  assert.equal(session.mod._lt_diag_extra_ca_count(), 0)
  assert.equal(session.mod._lt_diag_ssl_store_ca_count(), embedded)
  const handle = await running(session.addTorrentFile(meta.torrent, '/dl'))

  const rows = await rowsWhen(session, handle, (list) => list.some((r) => r.url === announceUrl && r.fails > 0))
  const row = rows.find((r) => r.url === announceUrl)
  assert.ok(row, `tracker row missing: ${JSON.stringify(rows)}`)
  assert.ok(host.connects.some((c) => c.address === TRACKER_IP && c.port === tracker.port), 'engine never connected to HTTPS tracker')
  assert.ok(row.fails >= 1, `expected failure, got ${JSON.stringify(row)}`)
  assert.equal(row.verified, false)
  assert.notEqual(row.message, '', 'TLS verification failure must report a reason')
  assert.equal(tracker.requests.length, 0, 'passkey must never be sent over an unverified certificate')
})

test('HTTPS tracker with wrong certificate hostname is rejected even under trusted CA', async (t) => {
  const defer = teardown(t)
  const dir = tempDir(defer)
  const wrongLeaf = PKI.issue('other.private.test')

  const tracker = await startHttpsTracker(defer, wrongLeaf)
  const announceUrl = `https://${TRACKER_HOST}:${tracker.port}/secretpasskey/announce`
  const meta = makePrivateTorrent(dir, announceUrl)

  const host = httpsHost()
  const { session, running } = await startEngine(defer, path.join(dir, 'dl'), { host, extraCaPem: PKI.caPem })
  const handle = await running(session.addTorrentFile(meta.torrent, '/dl'))

  const rows = await rowsWhen(session, handle, (list) => list.some((r) => r.url === announceUrl && r.fails > 0))
  const row = rows.find((r) => r.url === announceUrl)
  assert.ok(row, `tracker row missing: ${JSON.stringify(rows)}`)
  assert.ok(host.connects.some((c) => c.address === TRACKER_IP && c.port === tracker.port), 'engine never connected to HTTPS tracker')
  assert.ok(row.fails >= 1, `expected failure, got ${JSON.stringify(row)}`)
  assert.equal(row.verified, false)
  assert.notEqual(row.message, '', 'hostname mismatch must report a reason')
  assert.equal(tracker.requests.length, 0, 'passkey must never be sent when cert hostname does not match')
})

test('extraCaPem accepts concatenated PEM certificates', async (t) => {
  const defer = teardown(t)
  const dir = tempDir(defer)
  const decoyPki = makePki('Ripple Decoy Root CA')
  const leaf = PKI.issue(TRACKER_HOST)

  const tracker = await startHttpsTracker(defer, leaf)
  const announceUrl = `https://${TRACKER_HOST}:${tracker.port}/multi/announce?passkey=combo`
  const meta = makePrivateTorrent(dir, announceUrl)

  const host = httpsHost()
  // Decoy CA first, real CA second: verifies the PEM_read_bio_X509_AUX loop loads every cert.
  const { session, running } = await startEngine(defer, path.join(dir, 'dl'), {
    host,
    extraCaPem: `${decoyPki.caPem}\n${PKI.caPem}`,
  })
  const embedded = session.mod._lt_diag_embedded_ca_count()
  assert.ok(embedded >= 100, `expected >=100 embedded certs, got ${embedded}`)
  assert.equal(session.mod._lt_diag_extra_ca_count(), 2)
  assert.equal(session.mod._lt_diag_ssl_store_ca_count(), embedded + 2)
  const handle = await running(session.addTorrentFile(meta.torrent, '/dl'))
  assert.equal(session.isPrivate(handle), true)

  await waitFor('HTTPS announce under second PEM cert', () => tracker.requests.length >= 1, 15_000)
  const rows = await rowsWhen(session, handle, (list) => list.some((r) => r.url === announceUrl && r.verified))
  const row = rows.find((r) => r.url === announceUrl)
  assert.equal(row?.verified, true)
  assert.equal(row?.fails, 0)
})

test('embedded CA bundle loads root certificates into session SSL_CTX without extraCaPem', async (t) => {
  const defer = teardown(t)
  const dir = tempDir(defer)
  const host = httpsHost()

  const { session } = await startEngine(defer, path.join(dir, 'dl'), { host })
  const embedded = session.mod._lt_diag_embedded_ca_count()
  const extra = session.mod._lt_diag_extra_ca_count()
  const store = session.mod._lt_diag_ssl_store_ca_count()

  assert.ok(embedded >= 100, `expected embedded CA bundle to load >=100 certs, got ${embedded}`)
  assert.equal(extra, 0)
  assert.equal(store, embedded)
})

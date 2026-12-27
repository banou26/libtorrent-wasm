// After a relay or tunnel switch the relay can refuse the port a reopen asks for in a way that never
// changes on that session (a tunnel's public ports are its own), so the reopen asks for a new port,
// binds the wildcard rather than an address the old tunnel gave it, and a udp socket that lands on
// another port has the engine announce that one. The broker reports both busy and reserved TCP ports
// as EADDRINUSE. UDP keeps the relay's text.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import test from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'src', 'library_fkn.js'), 'utf8')

const refusal = (message) => Object.assign(new Error(message), { name: 'WebVpnError' })

const GONE = {
  ...Object.fromEntries([
    'the port is not a public port of the tunnel',
    "the port is one of the relay's IP tunnels'",
    'requested port is reserved for node services',
    'requested port is below the minimum bindable port',
    'the tunnel has no such local address',
    'Cannot assign requested address (os error 99)',
  ].map((message) => [message, () => refusal(message)])),
  // a direct @webvpn/net or @webvpn/dgram host, which keeps Node's code
  'code EADDRNOTAVAIL': () => Object.assign(new Error('listen EADDRNOTAVAIL: address not available 0.0.0.0:6882'), { code: 'EADDRNOTAVAIL' }),
  'code EACCES': () => Object.assign(new Error('listen EACCES: permission denied 0.0.0.0:6882'), { code: 'EACCES' }),
}

const HOME = 6882
// what a tunnel's sockets report: the relay's public IPv4
const PUBLIC = '203.0.113.7'

/**
 * A relay answering every bind and listen 30 ms on: with a closed session while `away`, with
 * `refuse(transport, port)` when that returns an error, and otherwise granted, a new number for port 0.
 */
const makeRelay = () => {
  const relay = { away: false, refuse: () => null, asks: [], next: { udp: 50000, tcp: 45678 } }
  const answer = (sock, transport, port, address) => {
    relay.asks.push({ at: Date.now(), transport, port, address })
    setTimeout(() => {
      const err = relay.away ? refusal('WebVPN session closed') : relay.refuse(transport, port)
      if (err) { sock.emit('error', err); return }
      sock.granted = port || relay.next[transport]++
      sock.emit('listening')
    }, 30)
  }
  const socket = (transport) => {
    const sock = new EventEmitter()
    sock.close = () => {}
    sock.send = () => {}
    sock.address = () => sock.granted == null ? null : { address: PUBLIC, port: sock.granted, family: 'IPv4' }
    if (transport === 'udp') sock.bind = (port, address) => answer(sock, 'udp', port, address)
    else sock.listen = (port, address) => answer(sock, 'tcp', port, address)
    return sock
  }
  relay.createSocket = () => socket('udp')
  relay.createServer = () => socket('tcp')
  return relay
}

const STEP = 10
const advance = (t, ms) => { for (let i = 0; i < ms / STEP; i++) t.mock.timers.tick(STEP) }

/** A udp fd and a listener on HOME, the port the engine announced, through a relay that can be refused. */
const rig = (t, family = 'IPv4') => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const relay = makeRelay()
  const calls = []
  let library
  const heap = new Uint8Array(1 << 16)
  new Function('addToLibrary', 'Module', 'HEAPU8', 'HEAPU16', 'HEAP32', 'performance', 'console', source + '\nreturn null')(
    (obj) => { library = obj },
    { fkn: { net: relay, dgram: relay }, _lt_session_set_external_port: (port) => calls.push({ port, at: Date.now() }) },
    heap, new Uint16Array(heap.buffer), new Int32Array(heap.buffer), { now: () => 0 }, { log() {}, warn() {}, error() {} })
  const FKN = library.$FKN
  globalThis.FKN = FKN
  new Function('FKN', library.$FKN__postset)(FKN)
  Object.assign(FKN, { net: relay, dgram: relay, initialized: true, scheduleTick() {} })
  t.after(() => FKN.teardown())

  const udp = { kind: 'udp', family, nonblock: false, socket: null, udpRecv: [], reopenAttempts: 0 }
  FKN.newFd(udp)
  FKN.attachUdp(udp)
  // as adopting the reserved socket leaves it
  FKN.announced = HOME
  udp.socket.bind(HOME, '0.0.0.0')
  udp.bound = true
  const tcp = { kind: 'tcp-listen', family, nonblock: false, acceptQueue: [] }
  const tcpFd = FKN.newFd(tcp)
  FKN.relisten(tcp, HOME)
  advance(t, 30)
  assert.deepEqual([udp.localPort, tcp.localPort, udp.localAddr], [HOME, HOME, PUBLIC])

  // as @fkn/lib ends a socket whose session closed: 'error', then 'close'
  const drop = (...fds) => {
    for (const st of fds) {
      const sock = st.socket ?? st.server
      sock.emit('error', refusal('WebVPN session closed'))
      sock.emit('close')
    }
    return relay.asks.length
  }
  const healed = (st) => st.kind === 'udp' ? !st.dead : !!st.listening
  const heal = (st, ms = 10_000) => { for (let i = 0; i < ms / STEP && !healed(st); i++) t.mock.timers.tick(STEP) }
  const asked = (from, transport) => relay.asks.slice(from).filter((a) => a.transport === transport)
  return { FKN, relay, calls, udp, tcp, tcpFd, drop, heal, healed, asked }
}

test('a reopen binds the wildcard, though the fd reports the tunnel\'s public address', (t) => {
  const { relay, udp, tcp, drop, heal, asked } = rig(t)
  const from = drop(udp, tcp)
  heal(udp)
  heal(tcp)
  assert.deepEqual(relay.asks.slice(from).map((a) => a.address), ['0.0.0.0', '0.0.0.0'])
  assert.deepEqual([asked(from, 'udp')[0].port, asked(from, 'tcp')[0].port], [HOME, HOME])
})

test('an IPv6 fd reopens on the IPv6 wildcard', (t) => {
  const { relay, udp, tcp, drop, heal } = rig(t, 'IPv6')
  const from = drop(udp, tcp)
  heal(udp)
  heal(tcp)
  assert.deepEqual(relay.asks.slice(from).map((a) => a.address), ['::', '::'])
})

for (const transport of ['udp', 'tcp']) {
  for (const [form, make] of Object.entries(GONE)) {
    test(`${transport}: a refusal saying the port is gone ("${form}") asks for any port at once`, (t) => {
      const r = rig(t)
      const st = r[transport]
      r.relay.refuse = (tr, port) => tr === transport && port === HOME ? make() : null
      const lost = Date.now()
      const from = r.drop(st)
      r.heal(st)
      assert.ok(r.healed(st), 'not back 10 s after the drop')
      const asks = r.asked(from, transport)
      assert.deepEqual(asks.map((a) => a.port), [HOME, 0])
      assert.ok(asks[1].at - asks[0].at <= 30 + 2 * STEP, `any port was asked for ${asks[1].at - asks[0].at} ms after the refusal`)
      assert.ok(Date.now() - lost < 400, `back ${Date.now() - lost} ms after the drop`)
      assert.notEqual(st.localPort, HOME)
    })
  }
}

for (const transport of ['udp', 'tcp']) {
  // an IPv6 fd on a relay with no IPv6 address is refused its address whatever port it names
  test(`${transport}: an any-port ask refused for its address takes the ladder, not another ask at once`, (t) => {
    const r = rig(t, 'IPv6')
    const st = r[transport]
    r.relay.refuse = (tr) => tr === transport ? refusal('Cannot assign requested address (os error 99)') : null
    const from = r.drop(st)
    advance(t, 5_000)
    const asks = r.asked(from, transport)
    assert.deepEqual(asks.map((a) => a.port), [HOME, 0, HOME, 0, HOME, 0])
    for (let i = 1; i < asks.length - 1; i += 2) assert.ok(asks[i + 1].at - asks[i].at >= 1000, `asked again ${asks[i + 1].at - asks[i].at} ms after a refused any-port ask`)
  })
}

test('udp: a host whose bind throws that the port is gone asks for any port at once', (t) => {
  const r = rig(t)
  const createSocket = r.relay.createSocket
  r.relay.createSocket = () => {
    const sock = createSocket()
    const bind = sock.bind
    sock.bind = (port, address) => {
      if (port !== HOME) return bind(port, address)
      r.relay.asks.push({ at: Date.now(), transport: 'udp', port, address })
      throw GONE['code EADDRNOTAVAIL']()
    }
    return sock
  }
  const from = r.drop(r.udp)
  r.heal(r.udp)
  const asks = r.asked(from, 'udp')
  assert.deepEqual(asks.map((a) => a.port), [HOME, 0])
  assert.ok(asks[1].at - asks[0].at <= 2 * STEP, `any port was asked for ${asks[1].at - asks[0].at} ms after the throw`)
})

const inUse = () => Object.assign(new Error('listen EADDRINUSE: address already in use 0.0.0.0:' + HOME), { code: 'EADDRINUSE' })

for (const delay of [0, 50]) {
  test(`tcp: follow the new UDP port when EADDRINUSE arrives ${delay ? 'after' : 'before'} the move`, (t) => {
    const { relay, udp, tcp, drop, asked } = rig(t)
    relay.refuse = (tr, port) => port !== HOME ? null
      : tr === 'tcp' ? inUse() : refusal("the port is one of the relay's IP tunnels'")
    const from = drop(udp)
    // At 250 ms UDP asks for HOME. At 280 ms it is refused and at 320 ms the new port arrives.
    advance(t, delay)
    drop(tcp)
    advance(t, 400 - delay)
    assert.deepEqual(asked(from, 'udp').map(a => a.port), [HOME, 0])
    assert.deepEqual(asked(from, 'tcp').map(a => a.port), [HOME, 50000])
    assert.equal(tcp.listening, true)
    assert.equal(tcp.localPort, udp.localPort)
    advance(t, 2_500)
    assert.equal(asked(from, 'tcp').length, 2, 'the old retry fired after the listener recovered')
  })
}

test('tcp: EADDRINUSE without a UDP announcement takes a free port at once', (t) => {
  const { FKN, relay, tcp, drop, asked } = rig(t)
  FKN.announced = 0
  relay.refuse = (tr, port) => port === HOME ? Object.assign(new Error('busy'), { code: 'EADDRINUSE' }) : null
  const from = drop(tcp)
  advance(t, 400)
  assert.deepEqual(asked(from, 'tcp').map(a => a.port), [HOME, 0])
  assert.equal(tcp.localPort, 45678)
})

test('tcp: a second EADDRINUSE on a free-port request backs off', (t) => {
  const { FKN, relay, tcp, drop, asked } = rig(t)
  FKN.announced = 0
  relay.refuse = () => inUse()
  const from = drop(tcp)
  advance(t, 5_000)
  const tries = asked(from, 'tcp')
  assert.deepEqual(tries.map(a => a.port), [HOME, 0, HOME, 0, HOME, 0])
  assert.ok(tries[2].at - tries[1].at >= 2_000)
})

test('tcp: a closed listener stays closed when the UDP port moves', (t) => {
  const { FKN, relay, tcp, tcpFd, drop, asked } = rig(t)
  relay.refuse = () => inUse()
  const from = drop(tcp)
  advance(t, 300)
  FKN.closeFd(tcpFd)
  FKN.announce(50000)
  advance(t, 2_500)
  assert.deepEqual(asked(from, 'tcp').map(a => a.port), [HOME])
})

test('tcp: EADDRINUSE keeps trying the announced port while the previous session holds it', (t) => {
  const { relay, udp, tcp, drop, heal, asked } = rig(t)
  relay.refuse = (tr, port) => port !== HOME ? null : tr === 'tcp' ? inUse() : refusal('the local address is taken')
  const from = drop(tcp, udp)
  advance(t, 30_000)
  const tries = asked(from, 'tcp')
  assert.ok(tries.length > 5)
  assert.ok(tries.every(a => a.port === HOME))
  relay.refuse = () => null
  heal(udp)
  heal(tcp)
  assert.equal(tcp.listening, true)
  assert.equal(tcp.localPort, HOME)
})

for (const transport of ['udp', 'tcp']) {
  for (const message of ['Address already in use (os error 98)', 'the local address is taken']) {
    test(`control, ${transport}: a port the old session holds ("${message}") is asked for alone within KEEP_PORT_MS`, (t) => {
      const r = rig(t)
      const st = r[transport]
      r.relay.refuse = (tr, port) => tr === transport && port === HOME ? refusal(message) : null
      const from = r.drop(st)
      advance(t, r.FKN.KEEP_PORT_MS - 2_500)
      const asks = r.asked(from, transport)
      assert.ok(asks.length >= 20, `${asks.length} asks`)
      assert.deepEqual([...new Set(asks.map((a) => a.port))], [HOME])
      r.relay.refuse = () => null
      r.heal(st)
      assert.equal(st.localPort, HOME)
    })
  }

  test(`control, ${transport}: a closed session keeps the 250, 1000, 2000 ms ladder on the announced port`, (t) => {
    const r = rig(t)
    const st = r[transport]
    r.relay.away = true
    const lost = Date.now()
    const from = r.drop(st)
    advance(t, 250 + 1000 + 2000 + 2000 + 4 * 30)
    const asks = r.asked(from, transport)
    const gaps = asks.map((a, i) => a.at - (i ? asks[i - 1].at + 30 : lost))
    assert.deepEqual(gaps, [250, 1000, 2000, 2000])
    assert.deepEqual([...new Set(asks.map((a) => a.port))], [HOME])
  })
}

test('a udp socket healed on another port is announced, at once and again ANNOUNCE_AGAIN_MS on, and kept from then', (t) => {
  const { FKN, relay, calls, udp, drop, heal, asked } = rig(t)
  assert.deepEqual(calls, [], 'the first bind was announced')
  relay.refuse = (tr, port) => port === HOME ? refusal('the port is not a public port of the tunnel') : null
  drop(udp)
  heal(udp)
  const healedAt = Date.now()
  assert.equal(udp.localPort, 50000)
  assert.deepEqual(calls, [{ port: 50000, at: healedAt }])
  assert.equal(FKN.announced, 50000)

  advance(t, FKN.ANNOUNCE_AGAIN_MS)
  assert.deepEqual(calls, [{ port: 50000, at: healedAt }, { port: 50000, at: healedAt + FKN.ANNOUNCE_AGAIN_MS }])

  // the next outage asks for the announced port, and healing on it announces nothing
  relay.refuse = () => null
  const from = drop(udp)
  heal(udp)
  assert.deepEqual(asked(from, 'udp').map((a) => a.port), [50000])
  advance(t, FKN.ANNOUNCE_AGAIN_MS + STEP)
  assert.equal(calls.length, 2)

  FKN.teardown()
  assert.equal(FKN.announced, 0, 'a destroyed session kept the port it announced')
})

test('with nothing reserved, the port the udp socket is granted in the end is announced', (t) => {
  const { FKN, relay, calls } = rig(t)
  FKN.announced = 0
  const udp = { kind: 'udp', family: 'IPv4', nonblock: false, socket: null, udpRecv: [], reopenAttempts: 0 }
  FKN.newFd(udp)
  FKN.attachUdp(udp)
  udp.socket.bind(0, '0.0.0.0')
  udp.bound = true
  advance(t, 30)
  const at = Date.now()
  assert.equal(udp.localPort, relay.next.udp - 1)
  advance(t, FKN.ANNOUNCE_AGAIN_MS + STEP)
  assert.deepEqual(calls, [{ port: udp.localPort, at }, { port: udp.localPort, at: at + FKN.ANNOUNCE_AGAIN_MS }])
})

test('the announced port given back after more than ten minutes is announced again', (t) => {
  const { FKN, relay, calls, udp, drop, heal } = rig(t)
  relay.away = true
  drop(udp)
  advance(t, FKN.ANNOUNCE_AFTER_MS)
  relay.away = false
  heal(udp)
  const at = Date.now()
  assert.equal(udp.localPort, HOME)
  advance(t, FKN.ANNOUNCE_AGAIN_MS + STEP)
  assert.deepEqual(calls, [{ port: HOME, at }, { port: HOME, at: at + FKN.ANNOUNCE_AGAIN_MS }])
})

test('control: a udp socket healed on the announced port sooner is never announced', (t) => {
  const { FKN, relay, calls, udp, drop, heal } = rig(t)
  relay.away = true
  drop(udp)
  advance(t, 5_000)
  relay.away = false
  heal(udp)
  assert.equal(udp.localPort, HOME)
  advance(t, FKN.ANNOUNCE_AGAIN_MS + STEP)
  assert.deepEqual(calls, [])
})

test('once the udp socket moved, the listener\'s reopen asks for the announced port first, then any port at once', (t) => {
  const { relay, udp, tcp, drop, heal, asked } = rig(t)
  relay.refuse = (tr, port) => port === HOME ? refusal('the port is not a public port of the tunnel') : null
  drop(udp)
  heal(udp)
  assert.equal(udp.localPort, 50000)

  let from = drop(tcp)
  heal(tcp)
  assert.deepEqual(asked(from, 'tcp').map((a) => a.port), [50000], 'the listener did not pair with the udp socket')
  assert.equal(tcp.localPort, 50000)

  // a listener that did not hold the announced port does not wait KEEP_PORT_MS for it
  relay.next.udp = 60000
  relay.refuse = (tr, port) => (tr === 'udp' && port === 50000) || (tr === 'tcp' && port === 60000)
    ? refusal(tr === 'udp' ? 'the port is not a public port of the tunnel' : 'Address already in use (os error 98)')
    : null
  drop(udp)
  heal(udp)
  assert.equal(udp.localPort, 60000)
  from = drop(tcp)
  heal(tcp)
  const asks = asked(from, 'tcp')
  assert.deepEqual(asks.map((a) => a.port), [60000, 0])
  assert.ok(asks[1].at - asks[0].at <= 30 + 2 * STEP, 'any port was not asked for right after the refusal')
})

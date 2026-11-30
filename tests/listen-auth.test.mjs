// A relay session with no signed-in account is refused every listen (WebVPN 0.3.0, AUTH_REQUIRED) until the person
// signs in, which the relay learns in place within a minute. So the listener waits for the account instead of
// reopening every 2 s and reading as healing for good.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { createSession } from '../build/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'src', 'library_fkn.js'), 'utf8')

// Through @fkn/lib's broker only an error's name and message survive; a direct @webvpn/net host gives a
// WebVpnError with the code, here under another message so that the code alone has to be recognised.
const REFUSALS = {
  'the broker form': () => new Error('webvpn: listening needs a signed-in account'),
  'a WebVpnError with code 5': () => Object.assign(new Error('refused'), { name: 'WebVpnError', code: 5 }),
  'the AUTH_REQUIRED code': () => Object.assign(new Error('refused'), { code: 'AUTH_REQUIRED' }),
}
const broker = REFUSALS['the broker form']

// the host createSession hands the shim as Module.fkn, so the shim runs with the predicate the engine gives it
const sessionHost = async (net, prebound = null) => {
  let host
  const moduleFactory = async ({ fkn }) => { host = fkn; throw new Error('only the host was wanted') }
  await createSession({ net, dgram: {}, reserveListenPort: false, moduleFactory }).catch(() => {})
  return { ...host, prebound }
}

const loadShim = (host) => {
  let library
  const warns = []
  const heap = new Uint8Array(1 << 16)
  new Function('addToLibrary', 'Module', 'HEAPU8', 'HEAPU16', 'HEAPU32', 'performance', 'console', source + '\nreturn null')(
    (obj) => { library = obj }, { fkn: host }, heap, new Uint16Array(heap.buffer), new Uint32Array(heap.buffer),
    { now: () => 0 }, { log() {}, warn: (line) => warns.push(line), error() {} })
  const FKN = library.$FKN
  globalThis.FKN = FKN
  new Function('FKN', library.$FKN__postset)(FKN)
  Object.assign(FKN, { host, net: host.net, dgram: host.dgram, prebound: host.prebound, initialized: true, scheduleTick() {} })
  return { FKN, library, warns }
}

/**
 * A relay answering each listen 30 ms on: with `refusal()` while the session is not signed in, then with a closed
 * session while `away`, as a port clash on a port in `taken`, and otherwise granted, a new number for a listen(0).
 * Its close() emits 'close' on a microtask, as @webvpn/net's (and Node's) does for a server whose listen failed.
 */
const makeRelay = (refusal) => {
  const relay = { signedIn: false, away: false, taken: new Set(), listens: [], nextEphemeral: 45678 }
  relay.createServer = () => {
    const srv = new EventEmitter()
    srv.listen = (port) => {
      relay.listens.push({ at: Date.now(), port })
      setTimeout(() => {
        if (!relay.signedIn) srv.emit('error', refusal())
        else if (relay.away) srv.emit('error', new Error('WebVPN session closed'))
        else if (relay.taken.has(port)) srv.emit('error', new Error('Address already in use (os error 98)'))
        else { srv.granted = port || relay.nextEphemeral++; srv.emit('listening') }
      }, 30)
    }
    srv.close = () => { queueMicrotask(() => srv.emit('close')) }
    srv.address = () => srv.granted == null ? null : { address: '0.0.0.0', port: srv.granted, family: 'IPv4' }
    return srv
  }
  return relay
}

const PORT = 41000
// the reservation reserve() returns when its TCP listen was refused for want of an account
const refusedReservation = () => ({ port: PORT, server: null, udp: {}, backlog: [], adopted: false, authRequired: true })

const listenFd = (FKN, library, port = 6882) => {
  const st = { kind: 'tcp-unbound', family: 'IPv4', nonblock: false, pendingBindPort: port, pendingBindAddr: '0.0.0.0', localAddr: '0.0.0.0', localPort: port }
  const fd = FKN.newFd(st)
  assert.equal(library.$FKN_listen(fd), 0)
  return { st, fd }
}

const health = (FKN) => {
  const { up, healing, authRequired } = FKN.listeners()[0]
  return { up, healing, authRequired }
}
const WAITING = { up: false, healing: false, authRequired: true }

// in steps, because a mocked tick runs only the timers due when it started: one set by a timer that
// fired during it waits for the next tick; and with a real event loop turn after each, so that a
// server's deferred 'close' lands between them as it would
const STEP = 10
const advance = async (t, ms) => {
  for (let i = 0; i < ms / STEP; i++) {
    t.mock.timers.tick(STEP)
    await new Promise(setImmediate)
  }
}

const rig = async (t, refusal, prebound) => {
  const relay = makeRelay(refusal)
  const shim = loadShim(await sessionHost(relay, prebound))
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  t.after(() => shim.FKN.teardown())
  return { relay, ...shim }
}

for (const [form, refusal] of Object.entries(REFUSALS)) {
  test(`a listen refused for want of an account (${form}) waits AUTH_RETRY_MS instead of reopening`, async (t) => {
    const { FKN, library, relay, warns } = await rig(t, refusal)
    listenFd(FKN, library)
    await advance(t, 30)
    assert.deepEqual(health(FKN), WAITING)

    // the reopen ladder would have asked again 250 ms, 1.25 s and 3.25 s on, and every 2 s after that
    await advance(t, FKN.AUTH_RETRY_MS - STEP)
    assert.equal(relay.listens.length, 1, `asked ${relay.listens.length} times within AUTH_RETRY_MS`)
    assert.deepEqual(health(FKN), WAITING)

    await advance(t, STEP + 30)
    assert.deepEqual(relay.listens.map((l) => l.port), [0, 0], 'no re-ask at AUTH_RETRY_MS, or one naming a port with no reservation')
    assert.deepEqual(health(FKN), WAITING)
    await advance(t, FKN.AUTH_RETRY_MS)
    assert.equal(relay.listens.length, 3)
    assert.equal(warns.length, 1, `logged ${warns.length} lines`)
  })
}

test('with the reservation refused, the listener asks nothing at startup and names the reserved port a minute on', async (t) => {
  const { FKN, library, relay } = await rig(t, broker, refusedReservation())
  listenFd(FKN, library, PORT)
  assert.deepEqual(relay.listens, [], 'asked at startup although the reservation was refused')
  assert.deepEqual(health(FKN), WAITING)

  await advance(t, FKN.AUTH_RETRY_MS + 30)
  assert.deepEqual(relay.listens.map((l) => l.port), [PORT])
  assert.deepEqual(health(FKN), WAITING)

  relay.signedIn = true
  await advance(t, FKN.AUTH_RETRY_MS + 30)
  assert.deepEqual(relay.listens.map((l) => l.port), [PORT, PORT])
  assert.deepEqual(health(FKN), { up: true, healing: false, authRequired: false })
  assert.equal(FKN.listeners()[0].port, PORT)
})

test('once the udp socket moved, the re-ask names the port it moved to', async (t) => {
  const { FKN, library, relay } = await rig(t, broker, refusedReservation())
  listenFd(FKN, library, PORT)
  FKN.announce(50000)
  relay.signedIn = true
  await advance(t, FKN.AUTH_RETRY_MS + 30)
  assert.deepEqual(relay.listens.map((l) => l.port), [50000])
  assert.equal(FKN.listeners()[0].port, 50000)
})

test('a re-ask refused its named port for another reason asks for any port at once', async (t) => {
  const { FKN, library, relay } = await rig(t, broker, refusedReservation())
  listenFd(FKN, library, PORT)
  relay.signedIn = true
  relay.taken.add(PORT)
  await advance(t, FKN.AUTH_RETRY_MS + 100)
  assert.deepEqual(relay.listens.map((l) => l.port), [PORT, 0])
  assert.ok(relay.listens[1].at - relay.listens[0].at <= 30 + STEP, 'any port was not asked for right after the refusal')
  assert.deepEqual(health(FKN), { up: true, healing: false, authRequired: false })
  assert.equal(FKN.listeners()[0].port, 45678)
})

test('from the any-port ask on, a failure that is not the account refusal takes the reopen ladder', async (t) => {
  const { FKN, library, relay } = await rig(t, broker, refusedReservation())
  listenFd(FKN, library, PORT)
  relay.signedIn = true
  relay.away = true
  await advance(t, FKN.AUTH_RETRY_MS + 30 + 30)
  assert.deepEqual(relay.listens.map((l) => l.port), [PORT, 0])
  assert.deepEqual(health(FKN), { up: false, healing: true, authRequired: false })

  relay.away = false
  await advance(t, FKN.LISTEN_REOPEN_DELAYS[0] + 30)
  assert.equal(relay.listens.length, 3)
  assert.deepEqual(health(FKN), { up: true, healing: false, authRequired: false })
})

for (const message of ['WebVPN session closed', 'Address already in use (os error 98)']) {
  test(`control: a listen refused with "${message}" still takes the 250, 1000, 2000 ms ladder`, async (t) => {
    const { FKN, library, relay } = await rig(t, () => new Error(message))
    listenFd(FKN, library)
    await advance(t, 30)
    assert.deepEqual(health(FKN), { up: false, healing: true, authRequired: false })
    await advance(t, 250 + 1000 + 2000 + 2000 + 4 * 30)
    const gaps = relay.listens.slice(1).map((l, i) => l.at - relay.listens[i].at - 30)
    assert.deepEqual(gaps, [250, 1000, 2000, 2000])
  })
}

test('a waiting listener\'s timer is cleared with its fd, and with the session', async (t) => {
  const relay = makeRelay(broker)
  const { FKN, library } = loadShim(await sessionHost(relay, refusedReservation()))
  // real timers here, so a listener on the reopen ladder would hold the process open after a failed assertion
  t.after(() => FKN.teardown())
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
  const before = timers()
  const { fd } = listenFd(FKN, library, PORT)
  listenFd(FKN, library, PORT)
  assert.deepEqual(FKN.listeners().map((l) => l.authRequired), [true, true])
  assert.equal(timers(), before + 2)
  FKN.closeFd(fd)
  assert.equal(timers(), before + 1, 'a closed fd kept its timer')
  FKN.teardown()
  assert.equal(timers(), before, 'a destroyed session kept a timer')
  assert.deepEqual(relay.listens, [])
})

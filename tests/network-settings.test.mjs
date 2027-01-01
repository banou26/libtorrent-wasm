import assert from 'node:assert/strict'
import test from 'node:test'

import { Session, createSession, offlineHost } from '../build/index.js'

const makeStubModule = () => {
  const calls = { dht: [], conn: [], create: 0 }
  const mod = {
    _lt_set_log: () => {},
    _lt_set_utp_receive_buffer: () => {},
    _lt_set_dht: (on) => { calls.dht.push(on) },
    _lt_set_listen_port: () => {},
    _lt_set_extra_ca_pem: () => {},
    _lt_session_set_rate_limits: () => {},
    _lt_session_set_connections_limit: (limit) => { calls.conn.push(limit) },
    _lt_session_create: () => { calls.create += 1; return 0 },
    _lt_session_destroy: () => 0,
    _lt_session_tick: () => {},
    _lt_session_pump_alerts: () => {},
    _lt_alerts_size: () => 0,
    _lt_alerts_data: () => 0,
    _lt_alerts_clear: () => {},
  }
  return { mod, calls }
}

test('Session constructor and live setters pass DHT and clamped connections limits', () => {
  const first = makeStubModule()
  const s1 = new Session(first.mod, {
    ...offlineHost(),
    enableDht: false,
    connectionsLimit: 42,
    tickIntervalMs: 60_000,
  })
  try {
    assert.deepEqual(first.calls.dht, [0])
    assert.deepEqual(first.calls.conn, [42])
    s1.setDhtEnabled(true)
    s1.setDhtEnabled(false)
    s1.setConnectionsLimit(5)
    s1.setConnectionsLimit(9999)
    s1.setConnectionsLimit(0)
    assert.deepEqual(first.calls.dht, [0, 1, 0])
    assert.deepEqual(first.calls.conn, [42, 10, 2000, 500])
  } finally {
    s1.destroy()
  }

  // Explicitly resets DHT back to 1 when omitted after an earlier false session.
  const second = makeStubModule()
  const s2 = new Session(second.mod, {
    ...offlineHost(),
    tickIntervalMs: 60_000,
  })
  try {
    assert.deepEqual(second.calls.dht, [1])
    assert.deepEqual(second.calls.conn, [500])
  } finally {
    s2.destroy()
  }
})

test('real wasm session applies initial and live DHT and connections limit updates cleanly', async () => {
  const session = await createSession({
    ...offlineHost(),
    enableDht: false,
    connectionsLimit: 64,
    reserveListenPort: false,
    tickIntervalMs: 60_000,
  })
  try {
    session.tick()
    assert.equal(session.dhtNodes(), 0)
    session.setDhtEnabled(true)
    session.tick()
    session.setDhtEnabled(false)
    session.tick()
    session.setConnectionsLimit(120)
    session.tick()
    session.setConnectionsLimit(0)
    session.tick()
  } finally {
    session.destroy()
  }
})

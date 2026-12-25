// A busy engine and the timers beside it. The engine's loop posts to itself, and Safari runs no timer in a worker that
// always has a message waiting: a check of 1 GiB held back every timer of its host for as long as it took. Node looks
// at its timers after 1,000 such messages, so 2 s of them show the same here.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const BUSY_MS = 2_000
const TICK_MS = 2

test('timers have their turn while the engine is busy', async (t) => {
  let library
  let ticks = 0
  const began = performance.now()
  const busy = () => performance.now() - began < BUSY_MS
  const engine = {
    _lt_session_tick: () => {
      ticks++
      const end = performance.now() + TICK_MS
      while (performance.now() < end) ;
      return busy() ? 1 : 0
    },
  }
  new Function('addToLibrary', 'Module', readFileSync(new URL('../src/library_fkn.js', import.meta.url), 'utf8'))(
    (made) => { library = made }, engine)
  // Emscripten emits `$FKN` as a module-level name, which its members call
  const FKN = globalThis.FKN = library.$FKN
  new Function('FKN', library.$FKN__postset)(FKN)
  t.after(() => FKN.teardown())
  FKN._mcInit()

  FKN.scheduleTick()
  let longest = 0
  for (let last = began; busy();) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    longest = Math.max(longest, performance.now() - last)
    last = performance.now()
  }
  assert.ok(longest < BUSY_MS / 2, `a timer of 10 ms took ${Math.round(longest)} ms`)
  // THE CONTROL: the engine was busy all the while, so a loop of messages alone would have held that timer back
  assert.ok(ticks * TICK_MS > BUSY_MS / 2, `the engine ran ${ticks} ticks of ${TICK_MS} ms in ${BUSY_MS} ms`)
})

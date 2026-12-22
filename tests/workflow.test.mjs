import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// GitHub keeps one waiting run per concurrency group and cancels the one that waited before it. With one group for
// everything, the run of a pull request could cancel the waiting run that publishes a release, without an error.
test('a pull request cannot cancel a release that waits its turn', () => {
  const workflow = readFileSync(new URL('../.github/workflows/publish-lib.yml', import.meta.url), 'utf8')
  assert.match(workflow, /^concurrency:\n {2}group: .*github\.ref/m)
})

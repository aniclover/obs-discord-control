const { mock } = require('node:test')

/** Polls `predicate` until it returns truthy, or throws after `timeout` ms. */
async function waitFor(predicate, { timeout = 4000, interval = 10, message = 'condition' } = {}) {
  const deadline = performance.now() + timeout
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${message}`)
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

/** Lets already-queued promise callbacks and I/O callbacks run. */
function settle() {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Minimal stand-in for nconf: `get(key)` over a plain object. */
function fakeNconf(values) {
  return { get: (key) => values[key] }
}

/** The managers log heavily; keep test output readable. Restored by mock.restoreAll(). */
function quietConsole() {
  mock.method(console, 'log', () => {})
}

module.exports = { waitFor, settle, fakeNconf, quietConsole }

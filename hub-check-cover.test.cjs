// hub-check-cover.cjs against the fake OBS client.
const test = require('node:test')
const assert = require('node:assert/strict')
const { runCheck } = require('./hub-check-cover.cjs')
const { FakeObs } = require('./fake-obs.cjs')

// A real OBS announces a program change; the shared fake does not.
function hub() {
  const fake = new FakeObs()
  fake.filters = {}
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => {
    const out = await call(req, data)
    if (req === 'SetCurrentProgramScene') setImmediate(() => fake.emit('SceneTransitionEnded', {}))
    return out
  }
  return fake
}

async function run(fake) {
  const lines = []
  const result = await runCheck(fake, { env: { HUB_CHECK_POLL_SECS: '0.05' }, log: (l) => lines.push(l) })
  return { result, lines }
}
const untouched = (f) => {
  assert.ok(Object.values(f.filters).every((v) => Object.keys(v).length === 0), JSON.stringify(f.filters))
  assert.equal(f.program, 'Scene A')
  assert.equal(f.preview, 'Scene B')
}

test('a good hub passes every step and nothing is left behind', async () => {
  const fake = hub()
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  assert.equal(lines.at(-1), 'RESULT: PASS (16/16 steps)')
  untouched(fake)
})

test('refuses while streaming or recording, and changes nothing', async () => {
  for (const key of ['streaming', 'recording']) {
    const fake = hub()
    fake[key] = true
    const { result, lines } = await run(fake)
    assert.equal(result.passed, false)
    assert.match(lines[0], /^FAIL  not streaming or recording/)
    assert.equal(lines.at(-1), 'RESULT: FAIL (0/1 steps)')
    assert.equal(fake.count('CreateSourceFilter'), 0)
    assert.equal(fake.count('SetSourceFilterEnabled'), 0)
    assert.equal(fake.count('SetCurrentProgramScene'), 0)
  }
})

test('a scene change that dies part-way still has everything restored', async () => {
  const fake = hub()
  let failed = false
  fake.failIf = (req, d) => {
    if (failed || req !== 'SetCurrentProgramScene' || d.sceneName !== 'Scene B') return false
    return (failed = true)
  }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.ok(lines.some((l) => l.startsWith('FAIL  check ran without an exception')), lines.join('\n'))
  untouched(fake)
})

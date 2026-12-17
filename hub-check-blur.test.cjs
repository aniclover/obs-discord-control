// hub-check-blur.cjs against the fake OBS client.
const test = require('node:test')
const assert = require('node:assert/strict')
const { runCheck, sharpness, decodePng } = require('./hub-check-blur.cjs')
const { FakeObs, SRC, encodePng, SHARP_PNG, SOFT_PNG } = require('./fake-obs.cjs')

async function run(fake, env = {}) {
  const lines = []
  const result = await runCheck(fake, { env, log: (l) => lines.push(l) })
  return { result, lines }
}
const fresh = () => { const f = new FakeObs(); f.filters = {}; return f }
const noFilters = (f) => Object.values(f.filters).every((v) => Object.keys(v).length === 0)

test('sharpness: a checkerboard is sharper than a ramp; PNG filters decode', () => {
  assert.ok(sharpness(SHARP_PNG) > 100)
  assert.ok(sharpness(SOFT_PNG) < 10)
  assert.equal(decodePng(SHARP_PNG).width, 32)
})

test('a good hub passes, every step has a PASS line, and nothing is left behind', async () => {
  const fake = fresh()
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  assert.match(lines.at(-1), /^RESULT: PASS \((\d+)\/\1 steps\)$/)
  assert.ok(lines.slice(0, -1).every((l) => l.startsWith('PASS')))
  assert.ok(noFilters(fake), 'created filters removed')
  assert.equal(fake.program, 'Scene A')
  assert.equal(fake.preview, 'Scene B')
})

test('pre-existing filters are kept and put back to their recorded state', async () => {
  const fake = new FakeObs() // each source already has a disabled Blur; RTMP 2 has it enabled
  fake.filters['RTMP 2'].Blur = true
  fake.filters['RTMP 1'].Color = true
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  assert.deepEqual(fake.filters, { 'RTMP 1': { Blur: false, Color: true }, 'RTMP 2': { Blur: true }, 'REC 1': { Blur: false } })
  assert.equal(fake.count('CreateSourceFilter'), 0)
})

test('refuses while streaming or recording, and changes nothing', async () => {
  for (const key of ['streaming', 'recording']) {
    const fake = fresh()
    fake[key] = true
    const { result, lines } = await run(fake)
    assert.equal(result.passed, false)
    assert.match(lines[0], /^FAIL  not streaming or recording/)
    assert.match(lines.at(-1), /^RESULT: FAIL/)
    assert.equal(fake.count('CreateSourceFilter'), 0)
    assert.equal(fake.count('SetSourceFilterEnabled'), 0)
  }
})

test('a blur that does not change the picture fails, and is still cleaned up', async () => {
  const fake = fresh()
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => req === 'GetSourceScreenshot' ? { imageData: 'data:image/png;base64,' + SHARP_PNG.toString('base64') } : call(req, data)
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.ok(lines.some((l) => l.startsWith('FAIL  program picture is clearly less sharp')))
  assert.ok(noFilters(fake))
})

test('a blurred DSK source fails the DSK step', async () => {
  const fake = fresh()
  fake.filters.Header = { Blur: true }
  const { lines } = await run(fake)
  assert.ok(lines.some((l) => l.startsWith('FAIL  no DSK source has Blur enabled') && l.includes('DSK 1 / Header')), lines.join('\n'))
  assert.deepEqual(fake.filters.Header, { Blur: true }) // not the check's to touch
})

test('no DSK scene found fails instead of passing silently; HUB_CHECK_DSK_SCENES names one', async () => {
  const fake = fresh()
  delete fake.scenes['DSK 1']
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.ok(lines[1].includes('HUB_CHECK_DSK_SCENES'))
  const fake2 = fresh()
  fake2.scenes['Keyer'] = fake2.scenes['DSK 1']
  delete fake2.scenes['DSK 1']
  assert.equal((await run(fake2, { HUB_CHECK_DSK_SCENES: 'Keyer' })).result.passed, true)
})

test('a flat starting picture fails: there is nothing to blur', async () => {
  const fake = fresh()
  const flat = 'data:image/png;base64,' + encodePng(32, 18, () => 128).toString('base64')
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => req === 'GetSourceScreenshot' ? { imageData: flat } : call(req, data)
  const { result } = await run(fake)
  assert.equal(result.passed, false)
})

test('setup dying half-way still has its filters removed', async () => {
  const fake = fresh()
  fake.failIf = (req, d) => req === 'CreateSourceFilter' && d.sourceName === 'REC 1'
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  fake.failIf = null
  assert.ok(noFilters(fake), JSON.stringify(fake.filters))
  assert.ok(lines.some((l) => l.startsWith('PASS  filters created by the check removed')), lines.join('\n'))
})

test('a restore OBS did not take is reported as FAIL', async () => {
  const fake = fresh()
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => req === 'RemoveSourceFilter' ? {} : call(req, data) // swallowed
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.ok(lines.some((l) => l.startsWith('FAIL  filters created by the check removed')))
})

// Fails the check part-way (the first screenshot after blur is on), then makes the cleanup read of
// one source fail `reads` times.
function failMidCheckThenRestoreReads(fake, source, reads) {
  let restoring = false
  let left = reads
  fake.failIf = (req, d) => {
    if (req === 'GetSourceScreenshot' && fake.filters['RTMP 1']?.Blur) { restoring = true; return true }
    if (restoring && req === 'GetSourceFilterList' && d.sourceName === source && left > 0) { left--; return true }
    return false
  }
}

test('part-way check, then a transient cleanup read failure on one source: retried, fully restored', async () => {
  const fake = fresh()
  failMidCheckThenRestoreReads(fake, 'RTMP 1', 2)
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false) // the check itself failed part-way
  assert.ok(noFilters(fake), JSON.stringify(fake.filters))
  assert.ok(lines.some((l) => l.startsWith('PASS  filters created by the check removed')), lines.join('\n'))
})

test('part-way check, then a permanent cleanup read failure: other sources still restored, the stuck one is a FAIL', async () => {
  const fake = fresh()
  failMidCheckThenRestoreReads(fake, 'RTMP 1', Infinity)
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.deepEqual(fake.filters['RTMP 2'], {})
  assert.deepEqual(fake.filters['REC 1'], {})
  assert.ok(lines.some((l) => l.startsWith('FAIL  filters restored on RTMP 1')), lines.join('\n'))
  assert.ok(!lines.some((l) => l.startsWith('FAIL  filters restored on RTMP 2')))
  assert.match(lines.at(-1), /^RESULT: FAIL/)
})

test('an unrelated filter that appears during the check is not removed', async () => {
  const fake = fresh()
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => {
    const out = await call(req, data)
    if (req === 'CreateSourceFilter' && data.sourceName === 'RTMP 1') fake.filters['RTMP 1'].Color = true // another operator
    return out
  }
  const { result, lines } = await run(fake)
  assert.equal(fake.filters['RTMP 1'].Color, true)
  assert.equal(fake.filters['RTMP 1'].Blur, undefined)
  assert.equal(result.passed, true, lines.join('\n'))
})

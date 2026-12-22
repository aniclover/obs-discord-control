// The hub checks' filter helper against the fake OBS client. Clean-up after a check that fails half-way is in
// hub-check-blur.test.cjs and hub-check-cover.test.cjs.
const test = require('node:test')
const assert = require('node:assert/strict')
const { addBlurFilters } = require('./hub-check-filters.cjs')
const { FakeObs } = require('./fake-obs.cjs')

const SOURCES = ['RTMP 1', 'RTMP 2', 'REC 1']
const writes = (fake) => fake.log.filter(([r]) => !r.startsWith('Get'))

test('running it twice creates each filter once, disabled, 96x54 bilinear', async () => {
  const fake = new FakeObs()
  fake.filters = {}
  assert.deepEqual(await addBlurFilters(fake, SOURCES), { created: SOURCES })
  assert.deepEqual(await addBlurFilters(fake, SOURCES), { created: [] })
  const creates = fake.log.filter(([r]) => r === 'CreateSourceFilter').map(([, d]) => d)
  assert.deepEqual(creates, SOURCES.map((sourceName) => ({
    sourceName, filterName: 'Blur', filterKind: 'scale_filter', filterSettings: { resolution: '96x54', sampling: 'bilinear' }
  })))
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('filters that were already there are not written to', async () => {
  const fake = new FakeObs()
  fake.filters = { 'RTMP 1': { Blur: true }, 'RTMP 2': { Blur: false } }
  assert.deepEqual(await addBlurFilters(fake, SOURCES), { created: ['REC 1'] })
  assert.deepEqual(writes(fake).map(([r, d]) => [r, d.sourceName]), [['CreateSourceFilter', 'REC 1'], ['SetSourceFilterEnabled', 'REC 1']])
  assert.deepEqual(fake.enabled(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false })
})

test('refuses while the stream is active and changes nothing', async () => {
  const fake = new FakeObs()
  fake.streaming = true
  fake.filters = {}
  const r = await addBlurFilters(fake, SOURCES)
  assert.ok(r.refused)
  assert.deepEqual(r.created, [])
  assert.deepEqual(writes(fake), [])
})

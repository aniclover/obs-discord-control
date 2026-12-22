// The hub checks' filter helper against the fake OBS client. Clean-up after a check that fails half-way is in
// hub-check-blur.test.cjs and hub-check-cover.test.cjs.
const test = require('node:test')
const assert = require('node:assert/strict')
const { addBlurFilters, HELPER_FILTER_NAME } = require('./hub-check-filters.cjs')
const { FakeObs } = require('./fake-obs.cjs')

const SOURCES = ['RTMP 1', 'RTMP 2', 'REC 1']
const writes = (fake) => fake.log.filter(([r]) => !r.startsWith('Get'))

test('running it twice creates Blur disabled 96x54 bilinear and the helper enabled after it, once', async () => {
  const fake = new FakeObs()
  fake.filters = {}
  const created = []
  const first = await addBlurFilters(fake, SOURCES, { created })
  assert.deepEqual(first.created, created)
  assert.deepEqual(created, SOURCES.flatMap((sourceName) => [
    { sourceName, filterName: 'Blur' },
    { sourceName, filterName: HELPER_FILTER_NAME },
  ]))
  assert.deepEqual(await addBlurFilters(fake, SOURCES), { created: [] })
  const creates = fake.log.filter(([r]) => r === 'CreateSourceFilter').map(([, d]) => d)
  assert.deepEqual(creates, SOURCES.flatMap((sourceName) => [
    {
      sourceName, filterName: 'Blur', filterKind: 'scale_filter',
      filterSettings: { resolution: '96x54', sampling: 'bilinear' }
    },
    { sourceName, filterName: HELPER_FILTER_NAME, filterKind: 'color_filter_v2' },
  ]))
  for (const source of SOURCES) {
    assert.deepEqual(fake.filters[source], { Blur: false, [HELPER_FILTER_NAME]: true })
    assert.deepEqual(Object.keys(fake.filters[source]), ['Blur', HELPER_FILTER_NAME])
  }
})

test('filters that were already there are not written to', async () => {
  const fake = new FakeObs()
  fake.filters = { 'RTMP 1': { Blur: true }, 'RTMP 2': { Blur: false } }
  assert.deepEqual(await addBlurFilters(fake, SOURCES), {
    created: [
      { sourceName: 'REC 1', filterName: 'Blur' },
      { sourceName: 'REC 1', filterName: HELPER_FILTER_NAME },
    ]
  })
  assert.deepEqual(writes(fake).map(([r, d]) => [r, d.sourceName]), [
    ['CreateSourceFilter', 'REC 1'], ['SetSourceFilterEnabled', 'REC 1'],
    ['CreateSourceFilter', 'REC 1'], ['SetSourceFilterEnabled', 'REC 1'],
  ])
  assert.deepEqual(fake.filters, {
    'RTMP 1': { Blur: true },
    'RTMP 2': { Blur: false },
    'REC 1': { Blur: false, [HELPER_FILTER_NAME]: true },
  })
})

test('a helper that is already there is kept and Blur is moved ahead of it', async () => {
  const fake = new FakeObs()
  fake.filters = { 'RTMP 1': { [HELPER_FILTER_NAME]: true } }
  const created = []
  assert.deepEqual(await addBlurFilters(fake, ['RTMP 1'], { created }), {
    created: [{ sourceName: 'RTMP 1', filterName: 'Blur' }]
  })
  assert.deepEqual(created, [{ sourceName: 'RTMP 1', filterName: 'Blur' }])
  assert.deepEqual(Object.keys(fake.filters['RTMP 1']), ['Blur', HELPER_FILTER_NAME])
  assert.equal(fake.count('SetSourceFilterIndex'), 1)
})

test('a create that took effect then returned an error is still recorded as ours', async () => {
  const fake = new FakeObs()
  fake.filters = {}
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => {
    const out = await call(req, data)
    if (req === 'CreateSourceFilter') throw Object.assign(new Error('500 response lost'), { code: 500 })
    return out
  }
  const created = []
  await assert.rejects(addBlurFilters(fake, ['RTMP 1'], { created }))
  assert.deepEqual(created, [{ sourceName: 'RTMP 1', filterName: 'Blur' }])
  assert.equal(fake.filters['RTMP 1'].Blur, true)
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

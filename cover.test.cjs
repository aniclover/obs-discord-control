const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { CoverWatcher } = require('./cover.cjs')
const { FakeObs } = require('./fake-obs.cjs')
const { FakeCover } = require('./fake-cover.cjs')

const OFF = { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false }
const ON_A = { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false }
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms))

async function setup(cfg = {}, { url = true, saved = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-'))
  const stateFile = path.join(dir, 'state.json')
  if (saved) fs.writeFileSync(stateFile, JSON.stringify(saved))
  const endpoint = new FakeCover()
  await endpoint.listen()
  const conf = { blur_state_file: stateFile, unison_cover_token: 'test-token', cover_poll_secs: 0.02, ...cfg }
  if (url) conf.unison_cover_url = endpoint.url
  const fake = new FakeObs()
  const m = new ObsManager({ get: k => conf[k] }, null, { client: fake, autoConnect: false })
  m.isConnected = true
  m.programSceneName = 'Scene A'
  const posts = []
  const w = new CoverWatcher({ get: k => conf[k] }, m, async t => { posts.push(t) })
  test.after(async () => { w.stop(); await endpoint.close() })
  return { m, fake, w, endpoint, posts, stateFile }
}

test('polling: with a url it polls on its interval with the bearer token; without one it never requests', async () => {
  const a = await setup()
  a.w.start()
  await tick(150)
  a.w.stop()
  assert.ok(a.endpoint.requests.length >= 2)
  assert.ok(a.endpoint.requests.every(r => r.auth === 'Bearer test-token'))
  const n = a.endpoint.requests.length
  await tick(80)
  assert.equal(a.endpoint.requests.length, n, 'stop() ends polling')

  const b = await setup({}, { url: false })
  b.w.start()
  await tick(80)
  b.w.stop()
  assert.equal(b.endpoint.requests.length, 0)
})

test('cover true turns blur on via setBlur, cover false turns it off (auto)', async () => {
  const { m, fake, w, endpoint } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(m.blurOn, true)
  assert.equal(m.blurSource, 'auto')
  endpoint.set({ cover: false })
  await w.poll()
  assert.deepEqual(fake.enabled(), OFF)
  assert.equal(m.blurOn, false)
})

test('a poll that agrees with the state does not switch again', async () => {
  const { fake, w, endpoint } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  const n = fake.count('SetSourceFilterEnabled')
  await w.poll()
  await w.poll()
  assert.equal(fake.count('SetSourceFilterEnabled'), n)
})

test('stale changes nothing and posts once per stale episode', async () => {
  const { m, fake, w, endpoint, posts } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  endpoint.set({ cover: false, stale: true })
  await w.poll(); await w.poll(); await w.poll()
  assert.equal(m.blurOn, true)
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(posts.filter(p => /stale/.test(p)).length, 1)
  // fresh again, then stale again: a new episode posts again
  endpoint.set({ stale: false })
  await w.poll()
  assert.equal(m.blurOn, false)
  endpoint.set({ stale: true })
  await w.poll()
  assert.equal(posts.filter(p => /stale/.test(p)).length, 2)
})

test('outage keeps the state and posts once per outage', async () => {
  const { m, fake, w, endpoint, posts } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  endpoint.down = true
  await w.poll(); await w.poll(); await w.poll()
  assert.equal(m.blurOn, true)
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(posts.filter(p => /unreachable/.test(p)).length, 1)
  endpoint.down = false
  endpoint.set({ cover: false })
  await w.poll()
  assert.equal(m.blurOn, false)
  endpoint.down = true
  await w.poll()
  assert.equal(posts.filter(p => /unreachable/.test(p)).length, 2, 'a second outage posts again')
})

test('a wrong token counts as an outage, not as cover:false', async () => {
  const { m, w, endpoint, posts } = await setup({ unison_cover_token: 'wrong' })
  endpoint.set({ cover: true })
  await m.setBlur(true, 'auto')
  await w.poll()
  assert.equal(m.blurOn, true)
  assert.equal(posts.length, 1)
})

test('a manual press holds against the endpoint until auto', async () => {
  const { m, fake, w, endpoint } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  await m.setBlur(false) // manual off
  assert.equal(m.blurSource, 'manual')
  await w.poll(); await w.poll()
  assert.equal(m.blurOn, false, 'endpoint still says cover but the press holds')
  await m.releaseBlurHold() // /obs blur state:auto
  assert.equal(m.blurSource, 'auto')
  assert.equal(m.blurOn, true, 'the endpoint state applies')
  assert.deepEqual(fake.enabled(), ON_A)
})

test('auto with the endpoint saying no cover turns a manual blur off', async () => {
  const { m, w, endpoint } = await setup()
  await w.poll()
  await m.setBlur(true)
  await m.releaseBlurHold()
  assert.equal(m.blurOn, false)
  assert.equal(m.blurSource, 'auto')
})

test('a manual press holds until the next scene, then the endpoint state applies', async () => {
  const { m, fake, w, endpoint } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  await m.setBlur(false) // manual off on Scene A
  fake.emit('SceneTransitionEnded', {}) // same scene: still held
  await tick()
  assert.equal(m.blurOn, false)
  fake.program = 'Scene B'; m.programSceneName = 'Scene B'
  fake.emit('SceneTransitionEnded', {})
  await tick()
  assert.equal(m.blurSource, 'auto')
  assert.equal(m.blurOn, true)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': true, 'REC 1': false })
})

test('a manual on is released at the next scene to cover:false', async () => {
  const { m, fake, w } = await setup()
  await w.poll()
  await m.setBlur(true)
  fake.program = 'Scene B'; m.programSceneName = 'Scene B'
  fake.emit('SceneTransitionEnded', {})
  await tick()
  assert.equal(m.blurOn, false)
  assert.equal(m.blurSource, 'auto')
})

test('while the endpoint says cover, blur follows the program to each new scene', async () => {
  const { m, fake, w, endpoint } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  fake.program = 'Scene B'; m.programSceneName = 'Scene B'
  fake.emit('SceneTransitionEnded', {})
  await tick()
  assert.equal(m.blurOn, true)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': true, 'REC 1': false })
  assert.equal(m.blurSource, 'auto')
})

test('the source is saved: auto and manual survive in the state file', async () => {
  const { m, stateFile, w, endpoint } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), { on: true, scene: 'Scene A', source: 'auto' })
  await m.setBlur(false)
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), { on: false, scene: 'Scene A', source: 'manual' })
})

test('startup: endpoint unreachable and saved auto-on state: nothing is switched off', async () => {
  const { m, fake, w, endpoint } = await setup({}, { saved: { on: true, scene: 'Scene A', source: 'auto' } })
  fake.filters['RTMP 1'].Blur = true
  endpoint.down = true
  await w.poll()
  await m.reconcileBlur()
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(fake.count('SetSourceFilterEnabled'), 0)
})

test('startup: a stale endpoint does not switch anything off either', async () => {
  const { m, fake, w, endpoint } = await setup({}, { saved: { on: true, scene: 'Scene A', source: 'auto' } })
  fake.filters['RTMP 1'].Blur = true
  endpoint.set({ cover: false, stale: true })
  await w.poll()
  await m.reconcileBlur()
  assert.deepEqual(fake.enabled(), ON_A)
})

test('startup: cover:false and no manual state switches off', async () => {
  const { m, fake, w } = await setup({}, { saved: { on: true, scene: 'Scene A', source: 'auto' } })
  fake.filters['RTMP 1'].Blur = true
  await w.poll() // cover:false
  await m.reconcileBlur()
  assert.deepEqual(fake.enabled(), OFF)
})

test('startup: the endpoint answers after OBS connected: off only then', async () => {
  const { m, fake, w } = await setup({}, { saved: { on: true, scene: 'Scene A', source: 'auto' } })
  fake.filters['RTMP 1'].Blur = true
  await m.reconcileBlur() // OBS first, no endpoint answer yet
  assert.deepEqual(fake.enabled(), ON_A)
  await w.poll()
  assert.deepEqual(fake.enabled(), OFF)
})

test('startup: cover:false does not override a saved manual on for the current scene', async () => {
  const { m, fake, w } = await setup({}, { saved: { on: true, scene: 'Scene A', source: 'manual' } })
  await w.poll()
  await m.reconcileBlur()
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(m.blurSource, 'manual')
  await w.poll()
  assert.deepEqual(fake.enabled(), ON_A)
})

test('startup: a saved manual off holds against cover:true for the current scene', async () => {
  const { m, fake, w, endpoint } = await setup({}, { saved: { on: false, scene: 'Scene A', source: 'manual' } })
  endpoint.set({ cover: true })
  m.isConnected = false // the poll lands before OBS connects
  await w.poll()
  m.isConnected = true
  await m.reconcileBlur()
  assert.deepEqual(fake.enabled(), OFF)
  assert.equal(m.blurSource, 'manual')
})

test('startup: a saved manual state for another scene has expired and the endpoint applies', async () => {
  const { m, fake, w, endpoint } = await setup({}, { saved: { on: false, scene: 'Scene B', source: 'manual' } })
  endpoint.set({ cover: true })
  await w.poll()
  await m.reconcileBlur()
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(m.blurSource, 'auto')
})

test('without a cover url the old startup rule stands: off unless saved manual on for this scene', async () => {
  const { m, fake } = await setup({}, { url: false, saved: { on: true, scene: 'Scene B', source: 'manual' } })
  fake.filters['RTMP 2'].Blur = true
  await m.reconcileBlur()
  assert.deepEqual(fake.enabled(), OFF)
})

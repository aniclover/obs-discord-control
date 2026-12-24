const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { CoverWatcher } = require('./cover.cjs')
const { FakeObs } = require('./fake-obs.cjs')
const { FakeCover } = require('./fake-cover.cjs')
const { waitFor } = require('./test/helpers.cjs')

const OFF = { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false }
const ON_A = { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false }
const { mock } = require('node:test')
const { isDeepStrictEqual } = require('node:util')
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms))
const flush = () => new Promise(setImmediate)

// A watcher on a fake clock and a fake fetch, so the outage timer can be driven without real waiting.
function fakeClock(t, cfg = {}, { saved = null } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-'))
  const stateFile = path.join(dir, 'state.json')
  if (saved) fs.writeFileSync(stateFile, JSON.stringify(saved))
  const conf = {
    blur_state_file: stateFile, unison_cover_url: 'http://example.invalid/cover',
    unison_cover_token: 'test-token', cover_poll_secs: 2, ...cfg,
  }
  const posts = []
  const postCtl = { fail: 0, hold: null, attempts: [] }
  const post = async text => {
    postCtl.attempts.push(text)
    const hold = postCtl.hold
    if (hold) await hold
    if (postCtl.fail > 0) { postCtl.fail--; throw new Error('post failed') }
    posts.push(text)
  }
  const ctl = {
    down: false, status: 200,
    state: { cover: false, since: '2026-01-01T00:00:00Z', checkedAt: '2026-01-01T00:00:05Z', stale: false },
  }
  const fetchSpy = mock.method(global, 'fetch', async () => {
    if (ctl.down) throw new TypeError('fetch failed')
    if (ctl.status !== 200) return { ok: false, status: ctl.status }
    return { ok: true, json: async () => ({ ...ctl.state }) }
  })
  const watchers = []
  const spawn = () => {
    const fake = new FakeObs()
    const m = new ObsManager({ get: k => conf[k] }, null, { client: fake, autoConnect: false })
    m.isConnected = true
    m.programSceneName = 'Scene A'
    const w = new CoverWatcher({ get: k => conf[k] }, m, post)
    watchers.push(w)
    return { m, fake, w }
  }
  const first = spawn()
  t.after(() => { for (const w of watchers) w.stop(); fetchSpy.mock.restore(); t.mock.timers.reset() })
  return { ...first, spawn, posts, postCtl, ctl, stateFile, conf }
}

const NOT_WORKING = suffix => `⚠️ The copyright watch is not working (${suffix}). Blur stays as it is. Watch YouTube Studio yourself and use the buttons. I will post here when it is back.`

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

test('defaults: poll every 2 s and give up a poll after 1.5 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timeouts = []
  const timeoutSpy = mock.method(AbortSignal, 'timeout', (ms) => {
    timeouts.push(ms)
    return new AbortController().signal
  })
  let requests = 0
  const fetchSpy = mock.method(global, 'fetch', async () => {
    requests++
    return { ok: true, json: async () => ({ cover: false }) }
  })
  try {
    const obs = { blurOn: false, muteOn: false, setCoverState: async () => {} }
    const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-')), 'state.json')
    const w = new CoverWatcher({ get: (k) => k === 'unison_cover_url' ? 'http://example.invalid/cover' : k === 'blur_state_file' ? stateFile : undefined }, obs, async () => {})
    w.start()
    await new Promise(setImmediate)
    assert.equal(requests, 1)
    assert.deepEqual(timeouts, [1500])
    t.mock.timers.tick(1999)
    await new Promise(setImmediate)
    assert.equal(requests, 1)
    t.mock.timers.tick(1)
    await new Promise(setImmediate)
    assert.equal(requests, 2)
    w.stop()
  } finally {
    timeoutSpy.mock.restore()
    fetchSpy.mock.restore()
  }
})

test('a failing endpoint backs off to 10 s and returns to the normal interval on the first good answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let requests = 0
  let fail = true
  const fetchSpy = mock.method(global, 'fetch', async () => {
    requests++
    if (fail) return { ok: false, status: 503 }
    return { ok: true, json: async () => ({ cover: false }) }
  })
  try {
    const obs = { blurOn: false, muteOn: false, coverConfigured: false, setCoverState: async () => {} }
    const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-')), 'state.json')
    const w = new CoverWatcher({ get: (k) => k === 'unison_cover_url' ? 'http://example.invalid/cover' : k === 'cover_poll_secs' ? 2 : k === 'blur_state_file' ? stateFile : undefined }, obs, async () => {})
    w.start()
    await new Promise(setImmediate)
    assert.equal(requests, 1)
    t.mock.timers.tick(3999)
    await new Promise(setImmediate)
    assert.equal(requests, 1, 'first failure waits 4 s, not 2 s')
    t.mock.timers.tick(1)
    await new Promise(setImmediate)
    assert.equal(requests, 2)
    t.mock.timers.tick(8000)
    await new Promise(setImmediate)
    assert.equal(requests, 3)
    t.mock.timers.tick(10000)
    await new Promise(setImmediate)
    assert.equal(requests, 4)
    t.mock.timers.tick(10000)
    await new Promise(setImmediate)
    assert.equal(requests, 5, 'backoff stays capped at 10 s')
    fail = false
    t.mock.timers.tick(10000)
    await new Promise(setImmediate)
    assert.equal(requests, 6, 'first good answer returns to the normal interval')
    t.mock.timers.tick(2000)
    await new Promise(setImmediate)
    assert.equal(requests, 7)
    w.stop()
  } finally {
    fetchSpy.mock.restore()
  }
})

test('polling: with a url it polls on its interval with the bearer token; without one it never requests', async () => {
  const a = await setup()
  // A fetch already on its way can reach the endpoint after stop(): count once it has settled.
  const poll = a.w.poll.bind(a.w)
  let polled
  a.w.poll = () => (polled = poll())
  a.w.start()
  await tick(150)
  a.w.stop()
  await polled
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

test('cover true blurs only; cover false turns blur off; no mute post', async () => {
  const { m, fake, w, endpoint, posts } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(m.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
  assert.equal(posts.length, 1)
  assert.match(posts[0], /Blur turned on by the copyright watch/)
  endpoint.set({ cover: false })
  await w.poll()
  await flush()
  assert.equal(m.muteOn, false)
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), OFF)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
  assert.equal(posts.length, 2)
  assert.match(posts[1], /Blur turned off by the copyright watch/)
})

test('stale and outage change nothing while a person holds mute', async () => {
  const { m, fake, w, endpoint } = await setup()
  await m.setMute(true)
  endpoint.set({ cover: true })
  await w.poll()
  endpoint.down = true
  await w.poll(); await w.poll()
  assert.equal(m.muteOn, true)
  assert.equal(m.muteSource, 'manual')
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  endpoint.down = false
  endpoint.set({ cover: false, stale: true })
  await w.poll(); await w.poll()
  assert.equal(m.muteOn, true)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  endpoint.set({ cover: false, stale: false })
  await w.poll()
  assert.equal(m.muteOn, true, 'a person holds mute when the cover ends')
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
})

test('cover: true for 60 s never mutes or writes a fader, also after an outage or stale answer', async (t) => {
  const { m, fake, w, ctl } = fakeClock(t, { cover_outage_notice_secs: 5 })
  const faderWrites = () => fake.log.filter(([r]) => r === 'SetInputVolume').length
  ctl.state.cover = true
  await w.poll()
  t.mock.timers.tick(60000)
  await flush()
  assert.equal(m.blurOn, true)
  assert.equal(m.muteOn, false)
  assert.equal(faderWrites(), 0)
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  ctl.down = false
  ctl.state.stale = true
  ctl.state.checkedAt = '2026-01-01T22:46:00Z'
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  ctl.state.stale = false
  ctl.state.cover = true
  await w.poll()
  t.mock.timers.tick(60000)
  await flush()
  assert.equal(m.blurOn, true)
  assert.equal(m.muteOn, false)
  assert.equal(faderWrites(), 0)
})

test('stop() mid-poll applies neither blur nor mute', async () => {
  const { m, fake, w, endpoint } = await setup({ cover_poll_secs: 0.01, cover_timeout_secs: 1 })
  endpoint.delayMs = 60
  endpoint.set({ cover: true })
  w.start()
  await tick(30)
  w.stop()
  await tick(200)
  assert.equal(m.blurOn, false)
  assert.equal(m.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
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

test('stale changes nothing and posts once per stale episode', async (t) => {
  const { m, fake, w, posts, ctl } = fakeClock(t)
  ctl.state.cover = true
  await w.poll()
  ctl.state.cover = false
  ctl.state.stale = true
  await w.poll(); await w.poll(); await w.poll()
  await flush()
  assert.equal(m.blurOn, true)
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(notWorking(posts).length, 1)
  // fresh again, then stale again after the flap window: a new episode posts again
  ctl.state.stale = false
  await w.poll()
  await flush()
  assert.equal(m.blurOn, false)
  t.mock.timers.tick(5 * 60 * 1000)
  ctl.state.stale = true
  await w.poll()
  await flush()
  assert.equal(notWorking(posts).length, 2)
})

test('outage keeps the state and posts once per outage', async (t) => {
  const { m, fake, w, posts, ctl } = fakeClock(t)
  ctl.state.cover = true
  await w.poll()
  ctl.down = true
  await w.poll(); await w.poll(); await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(m.blurOn, true)
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(notWorking(posts).length, 1)
  assert.match(notWorking(posts)[0], /Blur stays as it is/)
  ctl.down = false
  ctl.state.cover = false
  await w.poll()
  await flush()
  assert.equal(m.blurOn, false)
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 2, 'a second outage posts again')
})

test('a 10 s gap posts nothing; a 40 s gap posts not working and working again with the length', async (t) => {
  const { w, posts, ctl } = fakeClock(t)
  await w.poll() // fresh answer at 0 s
  ctl.down = true
  t.mock.timers.tick(2000)
  await w.poll() // fails at 2 s
  t.mock.timers.tick(8000)
  await w.poll() // fails at 10 s
  assert.deepEqual(posts, [], 'a 10 s gap posts nothing')
  ctl.down = false
  await w.poll() // fresh again at 10 s
  assert.deepEqual(posts, [])

  ctl.down = true
  await w.poll() // fails at 10 s
  t.mock.timers.tick(10000) // 20 s: 10 s into the outage
  await w.poll()
  assert.deepEqual(posts, [], 'still under the notice time')
  t.mock.timers.tick(10000) // 30 s: 20 s into the outage
  await flush()
  assert.deepEqual(posts, [])
  t.mock.timers.tick(10000) // 40 s: 30 s after the last good answer; the timer posts, no poll needed
  await flush()
  assert.deepEqual(posts, [NOT_WORKING('no answer for 30 s')])
  t.mock.timers.tick(10000) // 50 s: 40 s into the outage
  await w.poll() // still down: no second line
  assert.equal(posts.length, 1)
  ctl.down = false
  await w.poll() // fresh at 50 s, 40 s after the last good answer
  assert.deepEqual(posts, [
    NOT_WORKING('no answer for 30 s'),
    '✅ The copyright watch is working again, after 40 s.',
  ])
})

test('stale posts at once; recovery posts once; stale turning into no answer posts nothing more', async (t) => {
  const { w, posts, ctl } = fakeClock(t)
  await w.poll()
  ctl.state.stale = true
  ctl.state.checkedAt = '2026-01-01T22:46:00Z'
  await w.poll()
  const since = Math.floor(Date.parse('2026-01-01T22:46:00Z') / 1000)
  assert.deepEqual(posts, [NOT_WORKING(`no fresh reading from YouTube since <t:${since}:t>`)])
  await w.poll() // still stale: no new line
  assert.equal(posts.length, 1)
  ctl.down = true
  await w.poll() // stale -> no answer: no new line
  t.mock.timers.tick(31000) // and no outage timer was armed
  await flush()
  assert.equal(posts.length, 1)
  ctl.down = false
  ctl.state.stale = false
  await w.poll() // fresh at 31 s
  assert.deepEqual(posts.slice(1), ['✅ The copyright watch is working again, after 31 s.'])
  await w.poll() // still fresh: no new line
  assert.equal(posts.length, 2)
})

test('an outage at start-up follows the same rule, and the saved blur and manual mute stay as they are', async (t) => {
  const { m, fake, w, posts, ctl, stateFile } = fakeClock(t, {}, { saved: { on: true, scene: 'Scene A', source: 'auto' } })
  fs.writeFileSync(path.join(path.dirname(stateFile), 'mute-state.json'), JSON.stringify({
    on: true, scene: 'Scene A', source: 'manual', sources: { 'RTMP 1': { base: -6, at: -100 } },
  }))
  fake.filters['RTMP 1'].Blur = true
  fake.inputs['RTMP 1'].volumeDb = -100
  await m.reconcileBlur()
  await m.reconcileMute()
  ctl.down = true
  w.start()
  await flush()
  assert.deepEqual(posts, [])
  t.mock.timers.tick(29000)
  await flush()
  assert.deepEqual(posts, [])
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(posts, [NOT_WORKING('no answer for 30 s')])
  assert.equal(m.blurOn, true)
  assert.equal(m.muteOn, true)
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
})

test('stop() during an outage posts nothing', async (t) => {
  const { w, posts, ctl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(10000)
  w.stop()
  t.mock.timers.tick(60000)
  await flush()
  assert.deepEqual(posts, [])
})

test('a recovery before the notice time clears the outage timer', async (t) => {
  const { w, posts, ctl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(10000)
  ctl.down = false
  await w.poll()
  t.mock.timers.tick(60000)
  await flush()
  assert.deepEqual(posts, [])
})

test('stale before the notice time posts at once and clears the no-answer timer', async (t) => {
  const { w, posts, ctl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(5000)
  ctl.down = false
  ctl.state.stale = true
  ctl.state.checkedAt = '2026-01-01T22:46:00Z'
  await w.poll()
  await flush()
  const since = Math.floor(Date.parse('2026-01-01T22:46:00Z') / 1000)
  assert.deepEqual(posts, [NOT_WORKING(`no fresh reading from YouTube since <t:${since}:t>`)])
  t.mock.timers.tick(60000)
  await flush()
  assert.equal(posts.length, 1, 'the old outage timer did not post another line')
  ctl.down = false
  ctl.state.stale = false
  await w.poll()
  await flush()
  assert.deepEqual(posts.slice(1), ['✅ The copyright watch is working again, after 1 min 5 s.'])
})

test('a post that does not resolve does not delay the blur switch', async (t) => {
  const { m, fake, w, posts, ctl, postCtl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 1)
  postCtl.hold = new Promise(() => {})
  ctl.down = false
  ctl.state.cover = true
  await w.poll()
  await flush()
  assert.equal(m.blurOn, true)
  assert.deepEqual(fake.enabled(), ON_A)
  assert.ok(postCtl.attempts.some(p => /working again/.test(p)))
  const before = fake.count('SetSourceFilterEnabled')
  w.stop()
  await flush()
  assert.equal(fake.count('SetSourceFilterEnabled'), before)
})

test('a failed not-working post is retried on the next poll while the outage lasts', async (t) => {
  const { w, posts, ctl, postCtl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  postCtl.fail = 1
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 0)
  assert.equal(postCtl.attempts.filter(p => /not working/.test(p)).length, 1)
  await w.poll()
  await flush()
  assert.equal(notWorking(posts).length, 1)
  assert.equal(postCtl.attempts.filter(p => /not working/.test(p)).length, 2)
  ctl.down = false
  await w.poll()
  await flush()
  assert.match(posts.at(-1), /^✅ The copyright watch is working again/)
})

test('a retried not-working line names the current cause', async (t) => {
  const { w, posts, ctl, postCtl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  postCtl.fail = 1
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 0)
  ctl.down = false
  ctl.state.stale = true
  ctl.state.checkedAt = '2026-01-01T22:46:00Z'
  await w.poll()
  await flush()
  const since = Math.floor(Date.parse('2026-01-01T22:46:00Z') / 1000)
  assert.deepEqual(posts, [NOT_WORKING(`no fresh reading from YouTube since <t:${since}:t>`)])
})

test('no working-again line goes out if the not-working line was never accepted', async (t) => {
  const { w, posts, ctl, postCtl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  postCtl.fail = 10
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 0)
  ctl.down = false
  await w.poll()
  await flush()
  assert.ok(!posts.some(p => /working again/.test(p)))
})

test('a failed working-again post is retried on the next good poll', async (t) => {
  const { w, posts, ctl, postCtl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 1)
  postCtl.fail = 1
  ctl.down = false
  await w.poll()
  await flush()
  assert.ok(!posts.some(p => /working again/.test(p)))
  await w.poll()
  await flush()
  assert.deepEqual(posts.filter(p => /working again/.test(p)), [
    '✅ The copyright watch is working again, after 30 s.',
  ])
  await w.poll()
  await flush()
  assert.equal(posts.filter(p => /working again/.test(p)).length, 1)
})

test('a send still in progress is not sent a second time', async (t) => {
  const { w, posts, ctl, postCtl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  let release
  postCtl.hold = new Promise(r => { release = r })
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  await w.poll(); await w.poll()
  assert.equal(postCtl.attempts.filter(p => /not working/.test(p)).length, 1)
  postCtl.hold = null
  release()
  await flush(); await flush()
  assert.equal(notWorking(posts).length, 1)
})

test('a restart during an outage remembers the posted line and its start time', async (t) => {
  const { w, posts, ctl, stateFile, spawn } = fakeClock(t)
  const start = Date.now()
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 1)
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(saved.coverOutage.since, start)
  w.stop()
  t.mock.timers.tick(60000)
  const b = spawn()
  await b.w.poll() // still down: nothing new
  await flush()
  assert.equal(notWorking(posts).length, 1)
  ctl.down = false
  await b.w.poll() // first good answer: recovery with the length from the saved start
  await flush()
  assert.equal(posts.at(-1), '✅ The copyright watch is working again, after 1 min 30 s.')
  assert.ok(!('coverOutage' in JSON.parse(fs.readFileSync(stateFile, 'utf8'))))
})

test('saving blur state keeps the saved cover outage', async (t) => {
  const { m, w, ctl, stateFile } = fakeClock(t)
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  await m.setBlur(true)
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(saved.on, true)
  assert.ok(saved.coverOutage)
})

test('an outage save keeps the saved button blur across a restart', async (t) => {
  const { m, fake, w, posts, ctl, stateFile, spawn } = fakeClock(t, {}, { saved: { on: true, scene: 'Scene A', source: 'manual' } })
  fake.filters['RTMP 1'].Blur = true
  await m.reconcileBlur()
  assert.equal(m.blurSource, 'button')
  assert.equal(m.blurOn, true)
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 1)
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(saved.on, true)
  assert.equal(saved.source, 'button')
  assert.ok(saved.coverOutage)
  w.stop()
  t.mock.timers.tick(60000)
  const b = spawn()
  b.fake.filters['RTMP 1'].Blur = true
  await b.m.reconcileBlur()
  assert.equal(b.m.blurSource, 'button')
  assert.equal(b.m.blurOn, true)
  ctl.down = false
  await b.w.poll()
  await flush()
  assert.equal(posts.at(-1), '✅ The copyright watch is working again, after 1 min 30 s.')
  const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  assert.equal(after.on, true)
  assert.equal(after.source, 'button')
  assert.ok(!('coverOutage' in after))
  await b.m.reconcileBlur()
  assert.equal(b.m.blurSource, 'button')
  assert.equal(b.m.blurOn, true)
})

test('a failed state write leaves the old state file intact', async (t) => {
  const { w, ctl, stateFile } = fakeClock(t, {}, { saved: { on: true, scene: 'Scene A', source: 'manual' } })
  const realWrite = fs.writeFileSync
  const spy = mock.method(fs, 'writeFileSync', (file, data) => {
    if (file === stateFile || file === `${stateFile}.tmp`) {
      realWrite(file, '')
      throw new Error('disk full')
    }
    return realWrite(file, data)
  })
  try {
    ctl.down = true
    await w.poll()
    t.mock.timers.tick(30000)
    await flush()
  } finally { spy.mock.restore() }
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), { on: true, scene: 'Scene A', source: 'manual' })
})

test('stale without a checkedAt follows the 30 s rule, not at once', async (t) => {
  const { w, posts, ctl } = fakeClock(t)
  await w.poll()
  ctl.state.stale = true
  ctl.state.checkedAt = null
  await w.poll()
  await flush()
  assert.deepEqual(posts, [])
  t.mock.timers.tick(29999)
  await flush()
  assert.deepEqual(posts, [])
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(posts, [NOT_WORKING('no fresh reading from YouTube since unknown')])
})

test('active: false posts nothing and starts no outage; a missing active means true', async (t) => {
  const { m, w, posts, ctl } = fakeClock(t)
  ctl.state.active = false
  ctl.state.cover = true
  await w.poll()
  await flush()
  assert.deepEqual(posts, [])
  assert.equal(m.blurOn, false)
  t.mock.timers.tick(60000)
  await flush()
  assert.deepEqual(posts, [])
  delete ctl.state.active
  await w.poll()
  await flush()
  assert.equal(m.blurOn, true)
  assert.equal(notWorking(posts).length, 0)
})

test('active: false before the notice time cancels the outage', async (t) => {
  const { w, posts, ctl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(10000)
  ctl.down = false
  ctl.state.active = false
  await w.poll()
  t.mock.timers.tick(60000)
  await flush()
  assert.deepEqual(posts, [])
})

test('active: false ends a posted not-working line with one off line; blur and manual mute stay', async (t) => {
  const { m, fake, w, posts, ctl } = fakeClock(t)
  ctl.state.cover = true
  await w.poll()
  await m.setMute(true)
  await flush()
  const blurCalls = fake.count('SetSourceFilterEnabled')
  const faderWrites = fake.log.filter(([r]) => r === 'SetInputVolume').length
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 1)
  ctl.down = false
  ctl.state.active = false
  ctl.state.cover = false
  await w.poll()
  await flush()
  assert.equal(posts.at(-1), 'ℹ️ The copyright watch is off now: there is no stream to watch.')
  assert.equal(m.blurOn, true)
  assert.equal(m.muteOn, true)
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(fake.count('SetSourceFilterEnabled'), blurCalls)
  assert.equal(fake.log.filter(([r]) => r === 'SetInputVolume').length, faderWrites)
  const n = posts.length
  t.mock.timers.tick(60000)
  await flush()
  assert.equal(posts.length, n)
  ctl.state.active = true
  ctl.state.cover = true
  await w.poll()
  await flush()
  assert.ok(!posts.some(p => /working again/.test(p)))
})

test('the duration rounds to the nearest second', async (t) => {
  const { w, posts, ctl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(119600)
  await flush()
  ctl.down = false
  await w.poll()
  await flush()
  assert.equal(posts.at(-1), '✅ The copyright watch is working again, after 2 min.')
})

test('the no-answer line names the configured time, even when posted later', async (t) => {
  const { w, posts, ctl, postCtl } = fakeClock(t, { cover_outage_notice_secs: 5 })
  await w.poll()
  ctl.down = true
  postCtl.fail = 1
  await w.poll()
  t.mock.timers.tick(5000)
  await flush()
  t.mock.timers.tick(5000)
  await w.poll()
  await flush()
  assert.equal(posts.at(-1), NOT_WORKING('no answer for 5 s'))
})

test('for 5 minutes after working again, stale waits 30 s; no answer keeps its 30 s', async (t) => {
  const { w, posts, ctl } = fakeClock(t)
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 1)
  ctl.down = false
  await w.poll() // working again at 30 s
  await flush()
  assert.match(posts.at(-1), /^✅/)
  ctl.state.stale = true
  ctl.state.checkedAt = '2026-01-01T22:46:00Z'
  t.mock.timers.tick(2000)
  await w.poll() // stale at 32 s, inside the flap window: waits
  await flush()
  assert.equal(notWorking(posts).length, 1)
  t.mock.timers.tick(27999)
  await flush()
  assert.equal(notWorking(posts).length, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(notWorking(posts).length, 2)
  assert.match(posts.at(-1), /no fresh reading from YouTube since/)
  ctl.state.stale = false
  await w.poll() // working again at 60 s
  await flush()
  assert.equal(posts.filter(p => /working again/.test(p)).length, 2)
  ctl.down = true
  await w.poll() // no answer at 60 s
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 3)
  assert.equal(posts.at(-1), NOT_WORKING('no answer for 30 s'))
  ctl.down = false
  await w.poll() // working again at 90 s
  await flush()
  assert.equal(posts.filter(p => /working again/.test(p)).length, 3)
  t.mock.timers.tick(5 * 60 * 1000)
  ctl.state.stale = true
  await w.poll() // after the 5 minute window: stale posts at once
  await flush()
  assert.equal(notWorking(posts).length, 4)
})

for (const [label, cfg] of [
  ['unset', {}],
  ['null', { cover_outage_notice_secs: null }],
  ['empty', { cover_outage_notice_secs: '' }],
  ['negative', { cover_outage_notice_secs: -1 }],
  ['not a number', { cover_outage_notice_secs: 'abc' }],
]) {
  test(`cover_outage_notice_secs ${label} means 30 s`, async (t) => {
    const { w, posts, ctl } = fakeClock(t, cfg)
    await w.poll()
    ctl.down = true
    await w.poll()
    t.mock.timers.tick(29999)
    await flush()
    assert.deepEqual(posts, [])
    t.mock.timers.tick(1)
    await flush()
    assert.deepEqual(posts, [NOT_WORKING('no answer for 30 s')])
  })
}

test('cover_outage_notice_secs sets the notice time', async (t) => {
  const { w, posts, ctl } = fakeClock(t, { cover_outage_notice_secs: 5 })
  await w.poll()
  ctl.down = true
  await w.poll()
  t.mock.timers.tick(4999)
  await flush()
  assert.deepEqual(posts, [])
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(posts, [NOT_WORKING('no answer for 5 s')])
})

test('a wrong token counts as an outage, not as cover:false', async (t) => {
  const { m, w, posts, ctl } = fakeClock(t)
  ctl.status = 401
  ctl.state.cover = true
  await m.setBlur(true, 'auto')
  await w.poll()
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(m.blurOn, true)
  assert.equal(notWorking(posts).length, 1)
})

test('a button off during a warning holds against the endpoint until auto', async () => {
  const { m, fake, w, endpoint } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  await m.setBlur(false) // off for this warning
  assert.equal(m.blurSource, 'off')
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

test('the source is saved: auto and off survive in the state file', async () => {
  const { m, stateFile, w, endpoint } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), { on: true, scene: 'Scene A', source: 'auto' })
  await m.setBlur(false)
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), { on: false, scene: 'Scene A', source: 'off', offSince: '2026-01-01T00:00:00Z' })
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

test('startup: cover:false does not override a saved button blur', async () => {
  const { m, fake, w } = await setup({}, { saved: { on: true, scene: 'Scene A', source: 'manual' } })
  await w.poll()
  await m.reconcileBlur()
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(m.blurSource, 'button')
  await w.poll()
  assert.deepEqual(fake.enabled(), ON_A)
})

test('startup: a saved off for this warning holds against cover:true for the current scene', async () => {
  const { m, fake, w, endpoint } = await setup({}, { saved: { on: false, scene: 'Scene A', source: 'off' } })
  endpoint.set({ cover: true })
  m.isConnected = false // the poll lands before OBS connects
  await w.poll()
  m.isConnected = true
  await m.reconcileBlur()
  assert.deepEqual(fake.enabled(), OFF)
  assert.equal(m.blurSource, 'off')
})

test('without a cover url a saved button blur is restored on the scene now in program', async () => {
  const { m, fake } = await setup({}, { url: false, saved: { on: true, scene: 'Scene B', source: 'manual' } })
  fake.filters['RTMP 2'].Blur = true
  await m.reconcileBlur()
  assert.deepEqual(fake.enabled(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false })
})

const notWorking = posts => posts.filter(p => /not working/.test(p))

test('a token the HTTP client rejects never reaches the channel or the log', async () => {
  const logs = []
  const spy = mock.method(console, 'log', (...a) => logs.push(a.join(' ')))
  try {
    for (const token of ['SECRET\nTOKEN123', 'SECRET\u20acTOKEN123']) {
      const { w, posts } = await setup({ unison_cover_token: token, cover_outage_notice_secs: 0.01 })
      await w.poll()
      await waitFor(() => notWorking(posts).length === 1, { message: 'not working post' })
      assert.ok(![...posts, ...logs].some(l => /SECRET|TOKEN123/.test(l)), 'token text leaked')
    }
  } finally { spy.mock.restore() }
})

test('a hung request is aborted by the timeout and counts as an outage', async () => {
  const logs = []
  const spy = mock.method(console, 'log', (...a) => logs.push(a.join(' ')))
  try {
    const { m, w, endpoint, posts } = await setup({ cover_timeout_secs: 0.05, cover_outage_notice_secs: 0.01 })
    endpoint.delayMs = 400
    endpoint.set({ cover: true })
    const t0 = Date.now()
    await w.poll()
    assert.ok(Date.now() - t0 < 300, 'poll returned at the timeout, not at the answer')
    assert.equal(m.blurOn, false)
    await waitFor(() => notWorking(posts).length === 1, { message: 'not working post' })
    assert.doesNotMatch(notWorking(posts)[0], /timed out/)
    assert.ok(logs.some(l => /timed out/.test(l)))
  } finally { spy.mock.restore() }
})

test('a slow endpoint never has two requests in flight', async () => {
  const { w, endpoint } = await setup({ cover_poll_secs: 0.01, cover_timeout_secs: 1 })
  endpoint.delayMs = 60
  w.start()
  await tick(300)
  w.stop()
  assert.ok(endpoint.requests.length >= 2)
  assert.equal(endpoint.maxInFlight, 1)
})

test('stop() mid-poll reschedules nothing and applies nothing', async () => {
  const { m, fake, w, endpoint } = await setup({ cover_poll_secs: 0.01, cover_timeout_secs: 1 })
  endpoint.delayMs = 60
  endpoint.set({ cover: true })
  w.start()
  await tick(30) // request in flight
  w.stop()
  await tick(200)
  assert.equal(endpoint.requests.length, 1)
  assert.equal(m.blurOn, false)
  assert.equal(fake.count('SetSourceFilterEnabled'), 0)
})

test('a malformed answer and a non-2xx with a JSON body are outages that change nothing', async (t) => {
  const { m, w, posts, ctl } = fakeClock(t)
  ctl.state = { cover: 'no', stale: false } // truthy, but not an answer
  await w.poll()
  assert.equal(m.blurOn, false)
  await m.setBlur(true, 'auto')
  ctl.state = { cover: false, stale: false }
  ctl.status = 503
  await w.poll()
  assert.equal(m.blurOn, true, 'a 503 carrying cover:false is not an answer')
  t.mock.timers.tick(30000)
  await flush()
  assert.equal(notWorking(posts).length, 1)
})

test('the watch posts when it switches blur, and not when nothing changes', async () => {
  const { w, endpoint, posts } = await setup()
  endpoint.set({ cover: true })
  await w.poll(); await w.poll()
  assert.deepEqual(posts, ['Blur turned on by the copyright watch.'])
  endpoint.set({ cover: false })
  await w.poll()
  assert.equal(posts.length, 2)
  assert.match(posts[1], /turned off/)
})

test('a state file from before the cover (no source) is read as a button blur', async () => {
  const { m, fake } = await setup({}, { saved: { on: true, scene: 'Scene A' } })
  m.isConnected = true
  await m.reconcileBlur() // endpoint answers cover:false later; the blur must hold
  assert.equal(m.blurSource, 'button')
  assert.deepEqual(fake.enabled(), ON_A)
})

test('a press that joins an in-flight automatic switch takes the hold', async () => {
  const { m, fake, stateFile } = await setup()
  fake.delayMs = 5
  const auto = m.setBlur(true, 'auto')
  await tick(2)
  const press = m.setBlur(true) // button, same target, joins
  await Promise.all([auto, press])
  assert.equal(m.blurSource, 'button')
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).source, 'button')
})

test('auto does not act while OBS is still reconciling after a connect', async () => {
  // The real connect path, with the reconnect timer driven by hand.
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-'))
    const stateFile = path.join(dir, 'state.json')
    fs.writeFileSync(stateFile, JSON.stringify({ on: false, scene: 'Scene A', source: 'off' }))
    const endpoint = new FakeCover()
    await endpoint.listen()
    test.after(() => endpoint.close())
    const conf = { blur_state_file: stateFile, unison_cover_url: endpoint.url, unison_cover_token: 'test-token' }
    const fake = new FakeObs()
    fake.connect = async () => {}
    fake.disconnect = () => {}
    const m = new ObsManager({ get: k => conf[k] }, null, { client: fake })
    const w = new CoverWatcher({ get: k => conf[k] }, m, async () => {})
    endpoint.set({ cover: true })
    fake.delayMs = 15
    mock.timers.tick(5000) // reconnect fires; connect resolves; onOBSConnected starts
    await tick(10)
    assert.equal(m.isConnected, true)
    m.programSceneName = 'Scene A' // as if the connect had got that far
    await w.poll() // lands mid-connect, before reconcile: must not switch blur on
    assert.equal(fake.count('SetSourceFilterEnabled'), 0)
    await tick(400) // connect finishes and reconciles
    assert.deepEqual(fake.enabled(), OFF)
    assert.equal(m.blurSource, 'off')
  } finally { mock.timers.reset() }
})

const BAD_URLS = [
  'SECRETURL123',                               // not a URL
  'http://user:SECRETURL123@127.0.0.1:1/x',     // credentials, which fetch refuses by quoting the URL
  'ftp://127.0.0.1/SECRETURL123',
  'http://127.0.0.1:1/SECRETURL123',            // refused connection (error with a cause)
]

test('a bad URL never puts the URL or the token in the channel or the log', async () => {
  const logs = []
  const spies = ['log', 'error', 'warn'].map(f => mock.method(console, f, (...a) => logs.push(a.join(' '))))
  try {
    for (const url of BAD_URLS) {
      const { w, posts } = await setup({ unison_cover_url: url, unison_cover_token: 'SECRETTOKEN123', cover_outage_notice_secs: 0.01 })
      await w.poll()
      await waitFor(() => notWorking(posts).length === 1, { message: `not working post for ${url}` })
      assert.ok(![...posts, ...logs].some(l => /SECRET/.test(l)), `leaked for ${url}`)
    }
  } finally { spies.forEach(s => s.mock.restore()) }
})

test('a checkedAt that is not a timestamp is not repeated in the stale post', async (t) => {
  const { w, posts, ctl } = fakeClock(t)
  await w.poll()
  ctl.state.stale = true
  ctl.state.checkedAt = 'Bearer SECRETTOKEN123' // e.g. a URL that echoes headers
  await w.poll()
  assert.deepEqual(posts, [])
  t.mock.timers.tick(30000)
  await flush()
  assert.deepEqual(posts, [NOT_WORKING('no fresh reading from YouTube since unknown')])
})

// A manager driven through the real connect path, with the reconnect timer fired by hand.
async function connecting(failIf, { saved = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-'))
  const stateFile = path.join(dir, 'state.json')
  if (saved) fs.writeFileSync(stateFile, JSON.stringify(saved))
  const endpoint = new FakeCover()
  await endpoint.listen()
  test.after(() => endpoint.close())
  const conf = { blur_state_file: stateFile, unison_cover_url: endpoint.url, unison_cover_token: 'test-token' }
  const fake = new FakeObs()
  fake.connect = async () => {}
  fake.disconnect = () => {}
  fake.failIf = failIf
  mock.timers.enable({ apis: ['setInterval'] })
  const m = new ObsManager({ get: k => conf[k] }, null, { client: fake })
  const w = new CoverWatcher({ get: k => conf[k] }, m, async () => {})
  mock.timers.tick(5000)
  await tick(50)
  mock.timers.reset()
  return { m, fake, w, endpoint }
}

test('a connect that fails half-way is retried and does not leave the cover blocked', async () => {
  const endpoint = new FakeCover()
  await endpoint.listen()
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-')), 'state.json')
  const conf = { blur_state_file: stateFile, unison_cover_url: endpoint.url, unison_cover_token: 'test-token' }
  const fake = new FakeObs()
  let open = false
  fake.connect = async () => { open = true }
  fake.disconnect = () => { if (open) { open = false; fake.emit('ConnectionClosed') } }
  let refusals = 1
  fake.failIf = req => req === 'GetCurrentProgramScene' && refusals-- > 0
  const m = new ObsManager({ get: k => conf[k] }, null, { client: fake, reconnectIntervalMs: 20 })
  test.after(() => { m.close(); return endpoint.close() })
  const w = new CoverWatcher({ get: k => conf[k] }, m, async () => {})
  await tick(150)
  assert.equal(refusals, -1, 'the setup ran again')
  assert.equal(m.isConnected, true)
  endpoint.set({ cover: true })
  await w.poll()
  assert.deepEqual(fake.enabled(), ON_A)
})

test('the first answer re-checks the filters again if its switch failed', async () => {
  const { fake, w } = await connecting(null)
  fake.filters['RTMP 1'].Blur = true // left on by a crash; no saved state
  fake.failIf = req => req === 'SetSourceFilterEnabled'
  await w.poll() // cover:false, the switch fails
  fake.failIf = null
  await w.poll()
  assert.deepEqual(fake.enabled(), OFF)
})

// #20: OBS sends no SceneTransitionEnded for an interrupted transition, and the protocol states no order between it and
// CurrentProgramSceneChanged.
const ON_B = { 'RTMP 1': false, 'RTMP 2': true, 'REC 1': false }
const programChanged = (fake, scene) => {
  fake.program = scene
  fake.emit('CurrentProgramSceneChanged', { sceneName: scene })
}
const ended = (fake) => fake.emit('SceneTransitionEnded', {})
const savedState = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
test('#20: after an interrupted transition (no SceneTransitionEnded) a button blur follows', async () => {
  const { m, fake, w, stateFile } = await setup()
  await w.poll()
  await m.setBlur(true)
  programChanged(fake, 'Scene B')
  await tick()
  assert.equal(m.blurSource, 'button')
  assert.deepEqual(fake.enabled(), ON_B)
  assert.equal(savedState(stateFile).source, 'button')
})

test('#20: after an interrupted transition off for this warning stays off', async () => {
  const { m, fake, w, endpoint } = await setup()
  endpoint.set({ cover: true })
  await w.poll()
  await m.setBlur(false)
  programChanged(fake, 'Scene B')
  await tick()
  assert.equal(m.blurSource, 'off')
  assert.deepEqual(fake.enabled(), OFF)
})

for (const [name, events] of [
  ['changed then ended', [(fake) => programChanged(fake, 'Scene B'), ended]],
  ['ended then changed', [(fake) => { fake.program = 'Scene B'; ended(fake) }, (fake) => programChanged(fake, 'Scene B')]],
]) {
  test(`#20: a completed transition or Cut moves the blur once (${name})`, async () => {
    const { m, fake, w } = await setup()
    await w.poll()
    await m.setBlur(true)
    const before = fake.count('SetSourceFilterEnabled')
    for (const event of events) event(fake)
    await tick()
    assert.deepEqual(fake.enabled(), ON_B)
    assert.equal(fake.count('SetSourceFilterEnabled') - before, 3) // one pass over 3 sources
  })
}

test('#20: a press made after the scene change is kept when SceneTransitionEnded arrives', async () => {
  const { m, fake, w, stateFile } = await setup()
  await w.poll()
  programChanged(fake, 'Scene B')
  await m.setBlur(true)
  ended(fake)
  await tick()
  assert.equal(m.blurSource, 'button')
  assert.deepEqual(fake.enabled(), ON_B)
  assert.equal(savedState(stateFile).scene, 'Scene B')
})

// A switch still writing when the program moves: the press holds on the new scene.
for (const [name, cover, on, holder, expected] of [
  ['button on, cover off', false, true, 'button', ON_B],
  ['button on, cover on', true, true, 'button', ON_B],
  ['button off, cover off', false, false, 'auto', OFF],
  ['button off, cover on', true, false, 'off', OFF],
]) {
  test(`#20: a press in flight at the scene change holds (${name})`, async () => {
    const { m, fake, w, endpoint } = await setup()
    endpoint.set({ cover })
    await w.poll()
    fake.delayMs = 5
    const press = m.setBlur(on)
    programChanged(fake, 'Scene B') // before the switch has read anything
    await press
    await tick(100)
    assert.equal(m.blurSource, holder)
    assert.deepEqual(fake.enabled(), expected)
  })
}

test('#20: a press on the new scene does not join the switch started on the old one', async () => {
  const { m, fake, w } = await setup()
  await w.poll()
  fake.delayMs = 5
  const old = m.setBlur(true, 'auto')
  programChanged(fake, 'Scene B')
  const press = m.setBlur(true)
  await Promise.all([old, press])
  await tick(100)
  assert.equal(m.blurSource, 'button')
  assert.equal(m.blurScene, 'Scene B')
  assert.deepEqual(fake.enabled(), ON_B)
})

test('#20: a press that joined an automatic switch before the scene changed keeps the hold', async () => {
  const { m, fake, w } = await setup({}, { url: false })
  fake.delayMs = 5
  const auto = m.setBlur(true, 'auto')
  const press = m.setBlur(true)
  programChanged(fake, 'Scene B')
  await Promise.all([auto, press])
  await tick(100)
  assert.equal(m.blurSource, 'button')
  assert.deepEqual(fake.enabled(), ON_B)
})

test('#20: a scene change while a saved button blur is being restored moves it', async () => {
  // The real connect path, which holds auto off until the reconcile ends.
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-'))
    const stateFile = path.join(dir, 'state.json')
    fs.writeFileSync(stateFile, JSON.stringify({ on: true, scene: 'Scene A', source: 'manual' }))
    const fake = new FakeObs()
    fake.connect = async () => {}
    const call = fake.call.bind(fake)
    let changed = false
    fake.call = async (req, data) => {
      if (req === 'SetSourceFilterEnabled' && !changed) {
        changed = true
        programChanged(fake, 'Scene B')
      }
      return call(req, data)
    }
    const conf = { blur_state_file: stateFile }
    const m = new ObsManager({ get: k => conf[k] }, null, { client: fake, reconnectIntervalMs: 10 })
    new CoverWatcher({ get: k => conf[k] }, m, async () => {})
    mock.timers.tick(10)
    await tick(100)
    m.close()
    assert.equal(m.blurSource, 'button')
    assert.equal(m.blurOn, true)
    assert.deepEqual(fake.enabled(), ON_B)
  } finally {
    mock.timers.reset()
  }
})

// Review of #20: the blur never comes off while the picture it hides can still be on the stream.
const started = (fake) => fake.emit('SceneTransitionStarted', {})
const OUT_A = 'RTMP 1' // the outgoing scene's source

/** Press Transition (Scene A -> Scene B) and wait until OBS has been told to switch. */
async function botTransition(m, fake, { fadeSecs = 0.4, change = true } = {}) {
  m.transitionVisualDelaySecs = 0.01
  m.transitionCrossfadeDurationSecs = fadeSecs
  m.previewSceneName = fake.preview // connecting() does not read the preview
  if (fadeSecs > 0) {
    m.programSources = [{ sourceName: 'RTMP 1', dB: -6 }]
    m.previewSources = [{ sourceName: 'RTMP 2', dB: -12 }]
  }
  await m.transition()
  await tick(50)
  // The injected fake does not deliver its own events to the manager.
  if (change) {
    assert.equal(fake.program, 'Scene B')
    programChanged(fake, 'Scene B')
  }
  await tick()
}

async function onA({ cover, manual }) {
  const s = await setup()
  s.endpoint.set({ cover })
  await s.w.poll()
  if (manual !== undefined) await s.m.setBlur(manual)
  assert.equal(s.fake.enabled()[OUT_A], true)
  return s
}

// The fake's trigger sends CurrentProgramSceneChanged at once, mid-fade.
for (const [name, state, after] of [
  ['button on, cover off', { cover: false, manual: true }, ON_B],
  ['button on, cover on', { cover: true, manual: true }, ON_B],
  ['auto, cover on', { cover: true }, ON_B],
]) {
  test(`review: bot transition, program change before ended: nothing comes off until ended (${name})`, async () => {
    const { m, fake, w } = await onA(state)
    started(fake)
    await botTransition(m, fake)
    await w.poll() // a poll mid-fade must not move the filters either
    await tick()
    assert.deepEqual(fake.enabled(), ON_A)
    ended(fake)
    await tick(50)
    assert.equal(m.blurSource, state.manual ? 'button' : 'auto')
    assert.deepEqual(fake.enabled(), after)
    await tick(500)
    assert.deepEqual(fake.enabled(), after)
  })

  test(`review: bot transition, ended before program change (${name})`, async () => {
    const { m, fake } = await onA(state)
    const call = fake.call.bind(fake)
    let triggered = 0
    fake.call = async (req, data) => {
      if (req !== 'TriggerStudioModeTransition') return call(req, data)
      triggered++
      started(fake)
      fake.program = 'Scene B'
      ended(fake)
      setImmediate(() => programChanged(fake, 'Scene B'))
      return {}
    }
    await botTransition(m, fake, { change: false })
    assert.equal(triggered, 1)
    await tick(50)
    assert.equal(m.blurSource, state.manual ? 'button' : 'auto')
    assert.deepEqual(fake.enabled(), after) // without waiting for the guard
  })

  test(`review: interrupted bot transition: moved when the guard ends (${name})`, async () => {
    const { m, fake } = await onA(state)
    started(fake)
    await botTransition(m, fake)
    assert.deepEqual(fake.enabled(), ON_A)
    // The fade's timers can run late on a busy host: wait for the blur to move, not for a time.
    await waitFor(() => isDeepStrictEqual(fake.enabled(), after), { message: 'the guard ends' })
    assert.equal(m.blurSource, state.manual ? 'button' : 'auto')
    assert.deepEqual(fake.enabled(), after)
  })
}

test('review: with no audio to fade the guard ends at the trigger; the blur still waits out the OBS transition', async () => {
  const { m, fake } = await onA({ cover: false, manual: true })
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => req === 'GetCurrentSceneTransition' ? { transitionDuration: 300 } : call(req, data)
  started(fake)
  await botTransition(m, fake, { fadeSecs: 0 })
  await tick(100)
  assert.deepEqual(fake.enabled(), ON_A)
  await tick(400)
  assert.deepEqual(fake.enabled(), ON_B)
})

test('review: a press made on the new scene mid-fade is kept', async () => {
  for (const finish of [ended, () => {}]) {
    const { m, fake } = await onA({ cover: false, manual: true })
    await botTransition(m, fake)
    await m.setBlur(true)
    finish(fake)
    await tick(600)
    assert.equal(m.blurSource, 'button')
    assert.deepEqual(fake.enabled(), ON_B)
  }
})

test('review: a transition made in OBS holds the blur where it is until it has ended', async () => {
  for (const state of [{ cover: false, manual: true }, { cover: true }]) {
    const { m, fake, w } = await onA(state)
    started(fake)
    programChanged(fake, 'Scene B')
    await w.poll()
    await tick()
    assert.deepEqual(fake.enabled(), ON_A)
    ended(fake)
    await tick()
    assert.equal(m.blurSource, state.manual ? 'button' : 'auto')
    assert.deepEqual(fake.enabled(), ON_B)
  }
})

for (const [name, state, release] of [
  ['a clear reading', { cover: true }, ({ w, endpoint }) => { endpoint.set({ cover: false }); return w.poll() }],
  ['/obs blur state:auto', { cover: false, manual: true }, ({ m }) => m.releaseBlurHold()],
]) {
  test(`review: ${name} during a transition takes the blur off only once it has ended`, async () => {
    const s = await onA(state)
    started(s.fake)
    programChanged(s.fake, 'Scene B')
    await release(s)
    await tick()
    assert.deepEqual(s.fake.enabled(), ON_A)
    ended(s.fake)
    await tick(50)
    assert.deepEqual(s.fake.enabled(), OFF)
  })
}

test('review: cover turning on during a transition still blurs at once', async () => {
  const { m, fake, w, endpoint } = await setup()
  await w.poll()
  started(fake)
  endpoint.set({ cover: true })
  await w.poll()
  assert.deepEqual(fake.enabled(), ON_A)
  assert.equal(m.blurOn, true)
})

// A switch queued behind another one when the program moves must not be written for the old scene.
for (const [name, on, source] of [['button on', true, 'button'], ['button off', false, 'button'], ['auto on', true, 'auto']]) {
  test(`review: a queued switch from the old scene writes nothing for it (${name})`, async () => {
    const { m, fake, w, endpoint } = await setup()
    endpoint.set({ cover: true })
    await w.poll()
    fake.delayMs = 5
    const first = m.setBlur(!on, 'auto')
    const queued = m.setBlur(on, source)
    programChanged(fake, 'Scene B')
    const from = fake.log.length
    await Promise.all([first, queued])
    await tick(100)
    const enabledOld = fake.log.slice(from).filter(([r, d]) => r === 'SetSourceFilterEnabled' && d.sourceName === OUT_A && d.filterEnabled)
    assert.equal(enabledOld.length, on ? 0 : 1) // !on: the switch already in flight was itself an "on" for the old scene
    assert.equal(m.blurSource, source === 'auto' ? 'auto' : on ? 'button' : 'off')
    assert.deepEqual(fake.enabled(), on ? ON_B : OFF)
  })
}

test('#54: each request says whether the bot reaches OBS', async (t) => {
  const endpoint = new FakeCover()
  await endpoint.listen()
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-')), 'state.json')
  const conf = { blur_state_file: stateFile, unison_cover_url: endpoint.url, unison_cover_token: 'test-token' }
  const fake = new FakeObs()
  let reachable = false
  fake.connect = async () => { if (!reachable) throw new Error('synthetic: no OBS') }
  fake.disconnect = () => {}
  const m = new ObsManager({ get: k => conf[k] }, null, { client: fake, reconnectIntervalMs: 20 })
  t.after(() => { m.close(); return endpoint.close() })
  const w = new CoverWatcher({ get: k => conf[k] }, m, async () => {})
  const said = async () => { await w.poll(); return endpoint.requests.at(-1).obs }

  assert.equal(await said(), 'no', 'not connected yet')
  reachable = true
  await waitFor(() => m.isConnected, { message: 'connect' })
  assert.equal(await said(), 'yes')
  reachable = false
  fake.emit('ConnectionClosed')
  assert.equal(await said(), 'no', 'the connection closed')
  reachable = true
  await waitFor(() => m.isConnected, { message: 'reconnect' })
  assert.equal(await said(), 'yes')
})

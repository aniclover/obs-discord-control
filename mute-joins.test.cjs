// #41: the joins between mute, a running transition, a manual press, a refused or unanswered write and a restart.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs } = require('./fake-obs.cjs')
const { waitFor } = require('./test/helpers.cjs')

const INF = -100
const TARGET = -12
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const source = (fake, sourceName) => ({ sourceName, dB: fake.inputs[sourceName].volumeDb, muted: false })
const level = (fake, n) => fake.inputs[`RTMP ${n}`].volumeDb
const levels = (fake) => [level(fake, 1), level(fake, 2)]
const isWrite = (name) => (req, data) => req === 'SetInputVolume' && data.inputName === name

// RTMP 1 at -6 dB in program, RTMP 2 at -inf in preview.
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mute-joins-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json'), unison_cover_url: 'http://example.invalid/cover' }
  const fake = new FakeObs()
  fake.inputs['RTMP 2'].volumeDb = INF
  // hooks: (req, data) => a promise or nothing; runs before the fake applies the request.
  const hooks = []
  const call = fake.call.bind(fake)
  fake.call = async (req, data = {}) => {
    for (const hook of hooks) await hook(req, data)
    const out = await call(req, data)
    if (req === 'TriggerStudioModeTransition') {
      fake.emit('SceneTransitionStarted', {})
      fake.emit('CurrentProgramSceneChanged', { sceneName: fake.program })
      setImmediate(() => fake.emit('SceneTransitionEnded', {}))
    }
    return out
  }
  const managers = []
  const start = () => {
    const m = new ObsManager({ get: (k) => conf[k] }, null, { client: fake, autoConnect: false })
    m.isConnected = true
    m.coverConfigured = true
    m.programSceneName = fake.program
    m.previewSceneName = fake.preview
    m.programSources = [source(fake, fake.program === 'Scene A' ? 'RTMP 1' : 'RTMP 2')]
    m.previewSources = [source(fake, 'RTMP 2')]
    m.transitionTargetDB = TARGET
    m.transitionCrossfadeDurationSecs = 0.04
    m.transitionVisualDelaySecs = 0.1
    managers.push(m)
    return m
  }
  t.after(() => {
    for (const m of managers) m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { m: start(), fake, hooks, start }
}

// Holds the first matching request until release() is called.
function gate(hooks, match) {
  const g = { held: false }
  const open = new Promise((resolve) => { g.release = resolve })
  hooks.push((req, data) => {
    if (g.held || !match(req, data)) return
    g.held = true
    return open
  })
  return g
}

const refusal = () => Object.assign(new Error('500 request failed'), { code: 500 })
const noAnswer = () => Object.assign(new Error('no answer from OBS'), { unanswered: true })

// Fails matching requests, without applying them, until stop() is called.
function fail(hooks, match, error = refusal, times = Infinity) {
  const f = { count: 0, stop: () => { times = 0 } }
  hooks.push((req, data) => {
    if (times <= 0 || !match(req, data)) return
    times--
    f.count++
    throw error()
  })
  return f
}

// --- 1. An automatic step never undoes a manual press that is in flight. ---

test('1a: a cover:true poll during a manual mute off leaves it off', async (t) => {
  const { m, fake, hooks } = setup(t)
  await m.setMute(true)
  const g = gate(hooks, isWrite('RTMP 1'))
  const press = m.toggleMute()
  await waitFor(() => g.held)
  const poll = m.setCoverState(true)
  await tick(5)
  g.release()
  await Promise.all([press, poll])
  assert.deepEqual([m.muteOn, m.muteSource, level(fake, 1)], [false, 'manual', -6])
})

test('1b: a cover:false poll during a manual mute on leaves it on', async (t) => {
  const { m, fake, hooks } = setup(t)
  const g = gate(hooks, isWrite('RTMP 1'))
  const press = m.setMute(true)
  await waitFor(() => g.held)
  const poll = m.setCoverState(false)
  await tick(5)
  g.release()
  await Promise.all([press, poll])
  assert.deepEqual([m.muteOn, m.muteSource, level(fake, 1)], [true, 'manual', INF])
})

// --- 2. A mute that fails leaves the transition to finish. ---

// Starts a transition and waits until both fades are under way. `done` resolves when it is over.
async function midFade(s) {
  s.m.transitionCrossfadeDurationSecs = 0.5
  s.m.transitionVisualDelaySecs = 0.3
  const { failure } = await s.m.transition()
  await waitFor(() => level(s.fake, 1) < -10 && level(s.fake, 2) > -78, { message: 'fade in progress' })
  return { done: failure }
}

for (const n of [1, 2]) {
  test(`2: a mute refused on RTMP ${n} mid-fade leaves the transition to finish`, async (t) => {
    const s = setup(t)
    const { done } = await midFade(s)
    const f = fail(s.hooks, (req, data) => isWrite(`RTMP ${n}`)(req, data) && data.inputVolumeMul === 0)
    await assert.rejects(s.m.setMute(true))
    f.stop()
    await done
    await tick(100)
    assert.equal(s.m.muteOn, false)
    assert.deepEqual(levels(s.fake), [INF, TARGET])
  })
}

test('2: a mute pressed while the program cannot be read leaves the transition to finish', async (t) => {
  const s = setup(t)
  const { done } = await midFade(s)
  s.m.programSources = []
  const f = fail(s.hooks, (req) => req === 'GetSceneItemList')
  await assert.rejects(s.m.setMute(true), /program/)
  f.stop()
  s.m.programSources = [source(s.fake, 'RTMP 1')]
  await done
  await tick(100)
  assert.deepEqual(levels(s.fake), [INF, TARGET])
})

// --- 3. A transition that stops before the switch leaves the program at its own level. ---

test('3a: mute mid-fade, trigger refused, unmute: the program is back', async (t) => {
  const s = setup(t)
  fail(s.hooks, (req) => req === 'TriggerStudioModeTransition')
  const { done } = await midFade(s)
  await s.m.setMute(true)
  await done
  await s.m.setMute(false)
  assert.deepEqual(levels(s.fake), [-6, INF])
})

test('3b: muted, transition, unmute mid-fade, trigger refused: the program is back', async (t) => {
  const s = setup(t)
  fail(s.hooks, (req) => req === 'TriggerStudioModeTransition')
  await s.m.setMute(true)
  const { failure } = await s.m.transition()
  await tick(30)
  await s.m.setMute(false)
  await failure
  assert.deepEqual(levels(s.fake), [-6, INF])
})

// --- 4. A crash inside an unmute is finished after the restart. ---

for (const [label, cover] of [['no endpoint answer', null], ['cover:false', false]]) {
  test(`4: a crash inside a manual unmute, then a restart with ${label}, restores the fader`, async (t) => {
    const s = setup(t)
    await s.m.setMute(true)
    const g = gate(s.hooks, isWrite('RTMP 1')) // never released: the process dies here
    s.m.setMute(false)
    await waitFor(() => g.held)
    s.m.close()
    const m2 = s.start()
    m2.coverState = cover
    await m2.reconcileMute()
    assert.deepEqual([m2.muteOn, level(s.fake, 1)], [false, -6])
  })
}

// --- 5. A silence that was not answered and did not take effect is not called mute. ---

for (const [label, error] of [['unanswered', noAnswer], ['on a lost connection', () => new Error('connection closed')]]) {
  test(`5: a silence ${label} that did not take effect is not confirmed, and is sent again`, async (t) => {
    const s = setup(t)
    const f = fail(s.hooks, isWrite('RTMP 1'), error)
    await s.m.setMute(true).catch(() => {})
    assert.equal(level(s.fake, 1), -6)
    assert.equal(s.m.muteOn && !s.m.muteUnconfirmed, false, 'must not say it is muted')
    f.stop()
    await s.m.setMute(true)
    assert.deepEqual([s.m.muteOn, s.m.muteUnconfirmed, level(s.fake, 1)], [true, false, INF])
  })
}

test('5: an unanswered silence that did not take effect is sent again by the next press', async (t) => {
  const s = setup(t)
  fail(s.hooks, isWrite('RTMP 1'), noAnswer, 1)
  await s.m.setMute(true).catch(() => {})
  assert.equal(s.m.muteUnconfirmed, true)
  await s.m.setMute(true)
  assert.deepEqual([s.m.muteOn, s.m.muteUnconfirmed, level(s.fake, 1)], [true, false, INF])
})

// --- What the model also answers. ---

test('a muted fader that OBS brings back at its old level after a restart is silenced again', async (t) => {
  const s = setup(t)
  await s.m.setMute(true)
  s.fake.inputs['RTMP 1'].volumeDb = -6
  await s.m.setMute(true)
  assert.equal(level(s.fake, 1), INF)
})

test('a fader a person raised is reported, left alone, and silenced by the next press', async (t) => {
  const s = setup(t)
  await s.m.setMute(true)
  s.fake.inputs['RTMP 1'].volumeDb = -20
  s.fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene A' })
  await tick(100)
  assert.deepEqual([level(s.fake, 1), s.m.muteUnconfirmed], [-20, true])
  await s.m.setMute(true)
  assert.deepEqual([level(s.fake, 1), s.m.muteUnconfirmed], [INF, false])
  await s.m.setMute(false)
  assert.equal(level(s.fake, 1), -20)
})

test('a refused write is tried again without a poll, and until then is not called done', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const s = setup(t)
  await s.m.setMute(true)
  fail(s.hooks, isWrite('RTMP 1'), refusal, 1)
  await s.m.setMute(false)
  assert.deepEqual([level(s.fake, 1), s.m.muteOn, s.m.muteUnconfirmed], [INF, false, true])
  t.mock.timers.tick(2000)
  for (let i = 0; i < 20; i++) await new Promise(setImmediate)
  assert.deepEqual([level(s.fake, 1), s.m.muteUnconfirmed], [-6, false])
})


// --- A refused mute press during a release after a cut never leaves an automatic mute on. ---

test('2: a refused mute press during a release after a cut never leaves the program silent', async (t) => {
  const { m, fake, hooks } = setup(t)
  fake.inputs['RTMP 2'].volumeDb = TARGET
  m.previewSources[0].dB = TARGET
  await m.setMute(true)
  let releaseApplied
  const applied = new Promise((resolve) => { releaseApplied = resolve })
  const orig = fake.call.bind(fake)
  let delayed = false
  fake.call = async (req, data = {}) => {
    const out = await orig(req, data)
    if (!delayed && req === 'SetInputVolume' && data.inputName === 'RTMP 2' && data.inputVolumeMul !== 0) {
      delayed = true
      releaseApplied()
      await tick(80)
    }
    return out
  }
  fake.program = 'Scene B'
  fake.emit('SceneTransitionStarted', {})
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
  await waitFor(() => m.programSceneName === 'Scene B' && m.programSources.some((s) => s.sourceName === 'RTMP 2'))
  const f = fail(hooks, (req, data) => isWrite('RTMP 2')(req, data) && data.inputVolumeMul === 0, refusal)
  fake.emit('SceneTransitionEnded', {})
  await applied
  const press = m.setMute(true)
  await assert.rejects(press)
  f.stop()
  await tick(3000)
  assert.deepEqual([m.muteOn, m.muteSource, level(fake, 1), level(fake, 2)], [false, 'auto', -6, TARGET])
})

test('2: a manual press while a release after a cut is in flight repeats the release', async (t) => {
  const { m, fake, hooks } = setup(t)
  fake.inputs['RTMP 2'].volumeDb = TARGET
  m.previewSources[0].dB = TARGET
  await m.setMute(true)
  fake.program = 'Scene B'
  fake.emit('SceneTransitionStarted', {})
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
  await waitFor(() => m.programSceneName === 'Scene B' && m.programSources.some((s) => s.sourceName === 'RTMP 2'))
  const g = gate(hooks, (req, data) => isWrite('RTMP 2')(req, data) && data.inputVolumeMul !== 0)
  fake.emit('SceneTransitionEnded', {})
  await waitFor(() => g.held)
  const press = m.toggleMute()
  g.release()
  await press
  await tick(100)
  assert.deepEqual([m.muteOn, level(fake, 1), level(fake, 2)], [false, -6, TARGET])
})

// --- The joins, one row each. ---
// The mute step `op` happens before, during or after a transition from RTMP 1 to RTMP 2, or during one whose trigger
// OBS refuses. The first fader write it sends to the program source succeeds, is refused, or is not answered (and not
// applied). Then, with or without a restart, the mute state is reconciled, and finally mute is taken off.
const rows = []
for (const op of ['on', 'off']) {
  for (const phase of ['before', 'during', 'after', 'refused']) {
    for (const write of ['ok', 'refused', 'unanswered']) {
      for (const restart of [false, true]) rows.push({ op, phase, write, restart })
    }
  }
}

test('mute joins', async (t) => {
  for (const row of rows) {
    const { op, phase, write, restart } = row
    await t.test(`mute ${op} (manual), ${phase} transition, write ${write}${restart ? ', restart' : ''}`, async (t) => {
      const s = setup(t)
      const { fake, hooks } = s
      let m = s.m
      const on = op === 'on'
      const cover = !on
      if (!on) await m.setMute(true) // op off starts muted manually
      await m.setCoverState(cover)

      let fault = null
      const step = async () => {
        if (write !== 'ok') {
          const program = fake.program === 'Scene A' ? 'RTMP 1' : 'RTMP 2'
          fault = fail(hooks, isWrite(program), write === 'refused' ? refusal : noAnswer, 1)
        }
        await m.setMute(on).catch(() => {})
      }
      const run = async (during) => {
        if (phase === 'refused') fail(hooks, (req) => req === 'TriggerStudioModeTransition')
        const { failure } = await m.transition()
        if (during) {
          await tick(30)
          await step()
        }
        await failure
        await tick(80) // a stopped transition waits for OBS's transition time before it counts as over
      }
      if (phase === 'before') { await step(); await run(false) }
      else if (phase === 'after') { await run(false); await step() }
      else await run(true)
      fault?.stop()

      if (restart) {
        m.close()
        m = s.start()
        m.coverState = cover
        await m.reconcileMute()
      }
      await m.reconcileMute()

      const switched = phase !== 'refused'
      const released = phase === 'before' || phase === 'during'
      // A refused manual mute on did not happen. Writes are only sent, so only refused, when there is one to send.
      const failed = on && write === 'refused' && fault?.count > 0
      const muted = on && !failed && !released
      const program = switched ? 2 : 1
      const own = switched ? TARGET : -6
      const other = INF
      assert.equal(m.muteOn, muted, 'mute flag')
      assert.equal(m.muteUnconfirmed, false, 'confirmed')
      assert.equal(level(fake, program), muted ? INF : own, 'program fader')
      assert.equal(level(fake, 3 - program), other, 'other fader')

      await m.setMute(false)
      assert.equal(level(fake, program), own, 'program fader after mute off')
      assert.equal(level(fake, 3 - program), other, 'other fader after mute off')
    })
  }
})

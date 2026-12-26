// #68: a request that OBS answers very late, or refuses, at the moment of a Transition. Mocked clock: t = 0 is the
// press, the fade time is 10 s, OBS gets the time limit of 5 s.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')

const OFF = -100

// Program RTMP 1, preview RTMP 2 (or the local file REC 1 in "Scene C"). `hook(req, data, send)` takes a request
// over; undefined leaves it to OBS. `connect` runs the connect setup, as the bot always does.
async function studio(t, { program = -6, preview = OFF, target = -6, scene = 'Scene B', connect = false } = {}) {
  t.mock.method(console, 'log', () => {})
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-answers-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json'), transition_advance_enabled: false, tt_transition_direction: 'none' }
  const fake = new FakeObs()
  fake.scenes['Scene C'] = [SRC('REC 1')]
  Object.assign(fake.inputs['RTMP 1'], { volumeDb: program })
  Object.assign(fake.inputs['RTMP 2'], { volumeDb: OFF })
  Object.assign(fake.inputs['REC 1'], { volumeDb: OFF })
  const incoming = scene === 'Scene C' ? 'REC 1' : 'RTMP 2'
  fake.inputs[incoming].volumeDb = preview
  const m = new ObsManager({ get: (key) => conf[key] }, null,
    { client: fake, autoConnect: false, reconnectIntervalMs: 3600_000, now: () => Date.now() })
  m.isConnected = true
  t.after(() => {
    m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const writes = [] // {name, dB, at}: every volume write sent, -100 is -inf
  let pressedAt = 0
  let hook = () => undefined
  const call = fake.call.bind(fake)
  fake.call = (req, data = {}) => {
    if (req === 'SetInputVolume') {
      writes.push({ name: data.inputName, dB: data.inputVolumeMul === 0 ? OFF : data.inputVolumeDb, at: Date.now() - pressedAt })
    }
    return hook(req, data, () => call(req, data)) ?? call(req, data)
  }
  fake.on('obsEvent', (type, data) => { if (type === 'InputVolumeChanged') fake.emit(type, data) })
  const s = {
    m, fake, writes, ended: null,
    hook: (h) => { hook = h },
    level: (name) => fake.inputs[name].volumeDb,
    of: (name) => writes.filter((w) => w.name === name),
    advance: async (ms) => {
      for (let i = 0; i < ms; i += 10) {
        await new Promise(setImmediate)
        t.mock.timers.tick(10)
      }
      await new Promise(setImmediate)
    },
    until: (ms) => s.advance(ms - (Date.now() - pressedAt)),
    show: (side, sceneName) => {
      fake[side] = sceneName
      fake.emit(side === 'program' ? 'CurrentProgramSceneChanged' : 'CurrentPreviewSceneChanged', { sceneName })
    },
    press: async () => {
      writes.length = 0
      pressedAt = Date.now()
      // Not awaited: a press with an unanswered play request resolves only once the clock has moved.
      m.transition().then(({ failure }) => failure).then((notice) => { s.ended = { at: Date.now() - pressedAt, notice } })
      await s.advance(10)
    },
  }
  if (connect) {
    await m.connectNow()
    await s.advance(500)
  }
  s.show('program', 'Scene A')
  s.show('preview', scene)
  await s.advance(100)
  m.transitionTargetDB = target
  return s
}

const never = () => new Promise(() => {})
const refusal = () => Object.assign(new Error('synthetic refusal'), { code: 500 })

// Fault 1. The incoming fade has given up on an unanswered request and has only its final write left.
for (const [what, lostAt, end, lose] of [
  ['the lift', 0, 15000, (w) => w.name === 'RTMP 2' && w.at === 0],
  ['a step at 3 s', 3000, 10000, (w) => w.name === 'RTMP 2' && w.at === 3000],
]) {
  test(`#68 no answer to ${what}: the incoming source goes to the target only at the end of the curve`, async (t) => {
    const s = await studio(t)
    const incoming = 'RTMP 2'
    s.hook((req) => {
      return req === 'SetInputVolume' && lose(s.writes.at(-1)) ? never() : undefined
    })
    await s.press()
    await s.until(end - 100)
    assert.deepEqual(s.of(incoming).filter((w) => w.at > lostAt), [], 'nothing more while the program source is loud')
    assert.ok(s.level('RTMP 1') > -50, `the program source is still going down: ${s.level('RTMP 1')}`)
    await s.until(end + 100)
    assert.deepEqual(s.of(incoming).filter((w) => w.at > lostAt), [{ name: incoming, dB: -6, at: end }])
    await s.until(end + 6000)
    assert.equal(s.level('RTMP 1'), OFF)
    assert.equal(s.level(incoming), -6)
    assert.ok(s.ended, 'the transition has ended')
  })
}

test('#68 no answer to the lift, preview changed: stopped, without waiting for the end of the curve', async (t) => {
  const s = await studio(t)
  s.hook((req) => req === 'SetInputVolume' && s.writes.length === 1 ? never() : undefined)
  await s.press()
  await s.until(2000)
  s.show('preview', 'Scene C')
  await s.until(6000)
  assert.match(s.ended.notice, /preview scene changed/)
})

test('#68 no answer to the lift and no program source to fade: the target goes out at once', async (t) => {
  const s = await studio(t, { program: OFF })
  s.fake.scenes['Scene A'] = []
  s.show('program', 'Scene A')
  s.show('program', 'DSK 1')
  await s.advance(100)
  s.hook((req) => req === 'SetInputVolume' && s.writes.length === 1 ? never() : undefined)
  await s.press()
  await s.until(5100)
  assert.deepEqual(s.of('RTMP 2').map((w) => [w.dB, w.at]), [[-80, 0], [-6, 5000]])
  await s.until(16000)
})

// Fault 2. A silence of the source is out at the press; OBS refuses it 1 s later.
for (const [side, name, send] of [
  ['incoming', 'RTMP 2', (m) => m.mutePreviewSource()],
  ['outgoing', 'RTMP 1', (m) => m.setLevelForTest(m.programSources[0], OFF, () => true).catch(() => {})],
]) {
  test(`#68 a refused silence of the ${side} source, out at the press: its fade starts at its real level`, async (t) => {
    const s = await studio(t, { program: -6, preview: -12, target: -3 })
    let refuse
    s.hook((req, data) => {
      if (req !== 'SetInputVolume' || data.inputName !== name) return
      // The silence is held; the lift that used to follow it is refused too.
      if (data.inputVolumeMul === 0 && !refuse) return new Promise((resolve, reject) => { refuse = () => reject(refusal()) })
      if (data.inputVolumeDb === -80 && side === 'incoming') return Promise.reject(refusal())
    })
    send(s.m)
    await s.advance(10)
    await s.press()
    await s.until(1000)
    assert.deepEqual(s.writes, [], 'nothing until OBS has answered the silence')
    refuse()
    await s.until(12000)
    const sent = s.of(name).map((w) => w.dB)
    if (side === 'incoming') {
      assert.ok(sent.every((dB) => dB > -12), `only up from -12 dB: ${sent[0]}`)
      assert.equal(s.level('RTMP 2'), -3)
    } else {
      assert.ok(sent.length > 10, 'faded, not cut')
      assert.ok(sent[0] <= -6 && sent[0] > -7, `down from -6 dB: ${sent[0]}`)
    }
    assert.equal(s.level('RTMP 1'), OFF)
  })
}

test('#68 a refused silence out at the press, then a stop: the level before it is put back', async (t) => {
  const s = await studio(t, { preview: -12, target: -3 })
  let refuse
  s.hook((req, data) => {
    if (req === 'SetInputVolume' && data.inputVolumeMul === 0 && !refuse) {
      return new Promise((resolve, reject) => { refuse = () => reject(refusal()) })
    }
  })
  s.m.mutePreviewSource()
  await s.advance(10)
  await s.press()
  refuse()
  await s.until(3000)
  s.show('preview', 'Scene C')
  await s.until(8000)
  assert.match(s.ended.notice, /back to what they were/)
  assert.equal(s.level('RTMP 2'), -12)
  assert.equal(s.level('RTMP 1'), -6)
})

// Fault 3. With the connect setup the bot always runs, the late scene event brings a fader pass; after a reconnect
// that has already read the third scene it is the unanswered trigger that asks for one.
for (const eventAfter of [100, 3000, 30000]) {
  test(`#68 a trigger that switches after the fades, the third scene's event ${eventAfter} ms later: both go to -inf`, async (t) => {
    const s = await studio(t, { target: 0, connect: true })
    const held = {}
    let holding = true
    s.hook((req, data, send) => {
      if (!holding || held[req] || !['GetCurrentPreviewScene', 'TriggerStudioModeTransition'].includes(req)) return
      return new Promise((resolve, reject) => { held[req] = () => send().then(resolve, reject) })
    })
    await s.press()
    await s.until(8000)
    await held.GetCurrentPreviewScene() // the trigger goes out 3 s late, within the time limit of its answer
    await s.until(11000)
    s.fake.preview = 'Scene C' // edited in OBS after the trigger was sent
    holding = false
    await held.TriggerStudioModeTransition()
    await s.until(11000 + eventAfter)
    assert.match(s.ended.notice, /not on the incoming scene/)
    s.show('program', 'Scene C')
    await s.until(11000 + eventAfter + 1000)
    assert.equal(s.level('RTMP 1'), OFF)
    assert.equal(s.level('RTMP 2'), OFF)
  })
}

const nesting = (name) => ({ sourceName: name, sourceType: 'OBS_SOURCE_TYPE_SCENE', inputKind: null, sceneItemId: 2, sceneItemEnabled: true })
const reconnect = async (s) => {
  s.fake.emit('ConnectionClosed')
  await s.advance(20)
  await s.m.connectNow()
  await s.advance(50)
}
const events = (s) => {
  s.fake.on('obsEvent', (type, data) => {
    if (type !== 'InputVolumeChanged') s.fake.emit(type, data)
  })
}

test('#68 no answer to a silence and no volume event: the fader is read, and the fade starts at its real level', async (t) => {
  const s = await studio(t, { preview: -12, target: -3 })
  let held = false
  s.hook((req, data) => {
    if (req !== 'SetInputVolume' || data.inputName !== 'RTMP 2') return
    if (data.inputVolumeMul === 0 && !held) {
      held = true
      s.fake.inputs['RTMP 2'].volumeDb = OFF
      return never()
    }
  })
  void s.m.mutePreviewSource()
  await s.advance(10)
  await s.press()
  await s.until(7200)
  assert.ok(s.of('RTMP 2').some(w => w.dB === -80), 'fade did not read the actual silent level')
})

test('#68 no answer to the play request while volume writes are answered: the incoming source follows the curve', async (t) => {
  const s = await studio(t, { connect: true, scene: 'Scene C' })
  events(s)
  s.hook((req, _, send) => {
    if (req === 'TriggerMediaInputAction') {
      void send()
      return never()
    }
  })
  await s.press()
  await s.until(12500)
  assert.ok(s.level('REC 1') > -10, 'at 75% of the fade the incoming should be about -8.5 dB')
})

test('#68 a level write still queued at the stop deadline is not sent after the notice', async (t) => {
  const s = await studio(t, { connect: true })
  s.fake.scenes['Scene N'] = [nesting('Scene A')]
  events(s)
  s.hook((req, data) => {
    if (req !== 'SetInputVolume') return
    if (data.inputVolumeDb === -80 && data.inputName === 'RTMP 2') return never()
    if (data.inputName === 'RTMP 2' && data.inputVolumeDb === -6) return never()
    if (data.inputName === 'RTMP 1' && data.inputVolumeMul === 0) return never()
  })
  await s.press()
  await s.until(20100)
  s.show('program', 'Scene N')
  await s.until(21100)
  assert.ok(s.ended)
  s.fake.inputs['RTMP 1'].volumeDb = -22
  s.fake.emit('InputVolumeChanged', { inputName: 'RTMP 1', inputVolumeDb: -22, inputVolumeMul: Math.pow(10, -22/20) })
  await s.until(26000)
  assert.ok(!s.writes.some(w => w.at > s.ended.at && w.name === 'RTMP 1'))
})

for (const mode of ['before press', 'during fade before cut', 'during trigger across cut', 'while trigger pending across cut']) {
  test(`#68 a third scene after a reconnect ${mode}: both go to -inf`, async (t) => {
    const s = await studio(t, { connect: true, target: 0 })
    s.fake.scenes['Nested C'] = [SRC('REC 1')]
    s.fake.scenes['Scene C'] = [nesting('Nested C')]
    if (mode === 'before press') await reconnect(s)
    let late
    s.hook((req, data, send) => {
      if (req === 'TriggerStudioModeTransition' && !late) return new Promise(resolve => { late = () => send().then(resolve) })
    })
    await s.press()
    if (mode === 'during fade before cut') {
      await s.until(5500)
      await reconnect(s)
    } else if (mode === 'while trigger pending across cut') {
      await s.until(5500)
      assert.equal(s.ended, null)
    } else {
      await s.until(10500)
      assert.ok(s.ended)
      assert.ok(s.level('RTMP 1') > OFF && s.level('RTMP 2') > OFF)
    }
    assert.ok(late)
    if (mode.endsWith('across cut')) {
      s.fake.emit('ConnectionClosed')
      await s.advance(20)
    }
    s.fake.preview = 'Scene C'
    await late()
    assert.equal(s.fake.program, 'Scene C')
    if (mode.endsWith('across cut')) await s.m.connectNow()
    await s.until(40000)
    s.show('program', 'Scene C')
    await s.until(52000)
    assert.deepEqual([s.level('RTMP 1'), s.level('RTMP 2')], [OFF, OFF])
  })
}

// A silence that OBS never answers, then a read of that fader that fails too. The program source is silenced on the
// same lines as the incoming one. OBS applied the silence of the incoming source, not that of the program source.
for (const [side, name, applied, send] of [
  ['incoming', 'RTMP 2', true, (m) => m.mutePreviewSource()],
  ['outgoing', 'RTMP 1', false, (m) => m.setLevelForTest(m.programSources[0], OFF, () => true)],
]) {
  for (const [how, answer] of [['is refused', () => Promise.reject(refusal())], ['gets no answer', never]]) {
    test(`#68 the ${side} fader read after an unanswered silence ${how}: the fade runs from the last known level`, async (t) => {
      const s = await studio(t, { preview: -12, target: -3, connect: true })
      events(s)
      let silenced = false
      let pressed = false
      s.hook((req, data) => {
        if (req === 'SetInputVolume' && data.inputName === name && data.inputVolumeMul === 0 && !silenced) {
          silenced = true
          if (applied) s.fake.inputs[name].volumeDb = OFF
          return never()
        }
        if (req === 'GetInputVolume' && data.inputName === name && pressed) {
          pressed = false
          return answer()
        }
      })
      send(s.m).catch(() => {})
      await s.advance(10)
      pressed = true
      await s.press()
      await s.until(30000)
      assert.equal(pressed, false, 'the fader was read')
      assert.ok(s.of(name).length > 10, 'the source was faded')
      assert.equal(s.level('RTMP 1'), OFF)
      assert.equal(s.level('RTMP 2'), -3)
    })
  }
}

// A cut in OBS while the fades have sent nothing: the silence, or the read after it, is still out. The stop does not
// wait for either, and Program comes up. After the cut the only level above -inf is that of "Scene C", which is scene
// clean-up: any other would be a fade write or a rollback. The notice follows the clean-up, which has to wait where it
// writes to the source whose silence is still out.
for (const [when, cutAt, noticeBy, then] of [
  ['the silence', 2000, 7500, () => {}],
  ['the fader read', 5500, 6000, () => {}],
  ['the fader read, answered later', 5500, 6000, (held) => held.send()],
  ['the fader read, refused later', 5500, 6000, (held) => held.reject(refusal())],
]) {
  test(`#68 a cut while OBS has not answered ${when}: Program comes up at once, no fade write`, async (t) => {
    const s = await studio(t, { preview: -12, target: -3, connect: true })
    events(s)
    let silenced = false
    let pressed = false
    let held
    s.hook((req, data, send) => {
      if (req === 'SetInputVolume' && data.inputVolumeMul === 0 && !silenced) {
        silenced = true
        return never()
      }
      if (req === 'GetInputVolume' && data.inputName === 'RTMP 2' && pressed && !held) {
        return new Promise((resolve, reject) => { held = { send: () => send().then(resolve, reject), reject } })
      }
    })
    s.m.mutePreviewSource().catch(() => {})
    await s.advance(10)
    pressed = true
    await s.press()
    await s.until(cutAt)
    s.show('program', 'Scene C')
    await s.until(cutAt + 500) // well before the time limit of what is out
    assert.equal(s.level('REC 1'), -3)
    await s.until(noticeBy)
    assert.match(s.ended?.notice ?? '', /^Transition stopped/)
    await s.until(Math.max(6500, noticeBy))
    if (held) then(held)
    await s.until(30000)
    assert.deepEqual(s.writes.filter((w) => w.name !== 'REC 1' && w.dB !== OFF), [])
    assert.equal(s.level('REC 1'), -3)
  })
}

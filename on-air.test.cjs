// #62: nothing but the transition's own fades moves the source on air, and one refused request does not leave the
// stream silent.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC, INPUT } = require('./fake-obs.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const OFF = -100
const TARGET = -12.5
const refusal = () => Object.assign(new Error('500 synthetic'), { code: 500 })
const nestedScene = (sourceName, isGroup) =>
  ({ sourceName, sourceType: 'OBS_SOURCE_TYPE_SCENE', isGroup, inputKind: null, sceneItemId: 1, sceneItemEnabled: true })

/** "Scene A" (RTMP 1 at -6 dB) on program, "Scene B" (RTMP 2 at -inf) in preview, REC 1 and REC 2 at -inf. */
async function studio(t) {
  t.mock.method(console, 'log', () => {})
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'on-air-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json'), transition_advance_enabled: false, tt_transition_direction: 'none' }
  const fake = new FakeObs()
  fake.inputs['REC 2'] = INPUT(OFF)
  fake.scenes['RTMP All'].push({ ...SRC('REC 2'), sceneItemId: 4 })
  Object.assign(fake.scenes, {
    'A again': [SRC('RTMP 1')],
    'Scene C': [SRC('REC 1')],
    Pair: [SRC('REC 1'), { ...SRC('REC 2'), sceneItemId: 2 }],
    'C with A': [SRC('REC 1'), { ...SRC('RTMP 1'), sceneItemId: 2 }],
    Overlay: [nestedScene('RTMP All', false)],
    Nested: [nestedScene('Scene A', false), { ...nestedScene('Overlay', false), sceneItemId: 2 }],
    Grouped: [nestedScene('Group', true)],
  })
  fake.groups.Group = [SRC('RTMP 1')]
  for (const [name, dB] of Object.entries({ 'RTMP 1': -6, 'RTMP 2': OFF, 'REC 1': OFF })) fake.inputs[name].volumeDb = dB
  fake.on('obsEvent', (type, data) => { if (type === 'InputVolumeChanged') fake.emit(type, data) })
  const call = fake.call.bind(fake)
  let hook = null
  fake.call = (req, data = {}) => hook ? hook(req, data, call) : call(req, data)
  const m = new ObsManager({ get: (key) => conf[key] }, null,
    { client: fake, autoConnect: false, rtmpRetryMs: 50, reconnectIntervalMs: 3600_000 })
  m.isConnected = true
  t.after(() => {
    m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const idle = async () => {
    let count = -1
    while (count !== fake.log.length) {
      count = fake.log.length
      await sleep(120)
    }
  }
  const show = (side, sceneName) => {
    fake[side] = sceneName
    fake.emit(side === 'program' ? 'CurrentProgramSceneChanged' : 'CurrentPreviewSceneChanged', { sceneName })
  }
  await m.connectNow()
  await idle()
  m.transitionTargetDB = TARGET
  m.transitionCrossfadeDurationSecs = 0.4
  m.transitionVisualDelaySecs = 0.05
  const written = (name, from = 0) => fake.log.slice(from).filter(([r, d]) => r === 'SetInputVolume' && d.inputName === name)
    .map(([, d]) => d.inputVolumeMul === 0 ? OFF : d.inputVolumeDb)
  return { m, fake, idle, show, written, level: (name) => fake.inputs[name].volumeDb, setHook: (h) => { hook = h } }
}

// OBS can leave the scene that has just gone on air in Preview too.
for (const scene of ['Scene A', 'A again']) {
  test(`a preview press does not move the source on air: "${scene}" in preview`, async (t) => {
    const s = await studio(t)
    s.show('preview', scene)
    await s.idle()
    const from = s.fake.log.length
    const pick = await s.m.setPreviewSourceVolume(-30)
    assert.deepEqual([pick.moved, pick.stays, pick.targetDB], [false, 'program', -30])
    assert.equal(s.m.transitionTargetDB, -30)
    const nudge = await s.m.nudgePreviewSofter()
    assert.deepEqual([nudge.moved, nudge.targetDB], [false, -30.5])
    assert.deepEqual(s.written('RTMP 1', from), [])
  })
}

test('a pick is not sent once its source has come into Program', async (t) => {
  const s = await studio(t)
  await s.m.unmutePreviewSource() // audible at the target
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let held = false
  s.setHook(async (req, data, call) => {
    if (!held && req === 'SetInputVolume') {
      held = true
      await gate
    }
    return call(req, data)
  })
  const nudge = s.m.nudgePreviewSofter()
  const pick = s.m.setPreviewSourceVolume(-30)
  s.show('program', 'Scene B')
  await s.idle()
  release()
  await nudge
  assert.equal((await pick).moved, false)
  await s.idle()
  assert.equal(s.written('RTMP 2').includes(-30), false)
})

test('a pick never raises an audible preview; it does lower one', async (t) => {
  const s = await studio(t)
  await s.m.unmutePreviewSource()
  const from = s.fake.log.length
  const up = await s.m.setPreviewSourceVolume(-2.5)
  assert.deepEqual([up.moved, up.stays], [false, 'lower'])
  assert.equal(s.m.transitionTargetDB, -2.5)
  assert.deepEqual(s.written('RTMP 2', from), [])
  assert.equal((await s.m.setPreviewSourceVolume(-20)).moved, true)
  assert.equal(s.level('RTMP 2'), -20)
})

for (const scene of ['Nested', 'Grouped']) {
  test(`a source that Program shows inside another scene or a group is not lowered: ${scene}`, async (t) => {
    const s = await studio(t)
    s.fake.inputs['REC 2'].volumeDb = -3
    s.show('program', scene)
    await s.idle()
    assert.deepEqual(s.written('RTMP 1'), [])
    assert.equal(s.level('REC 2'), OFF, 'the pass ran; "RTMP All" inside an overlay does not count')
    s.show('program', 'Scene C')
    await s.idle()
    assert.equal(s.level('RTMP 1'), OFF)
    s.show('program', scene)
    await s.idle()
    assert.deepEqual(s.m.silentInProgram, ['RTMP 1'], 'named: nothing raises it')
  })
}

test('Transition is refused when the program changes while OBS is asked: the source on air is not faded', async (t) => {
  const s = await studio(t)
  let asked = false
  s.setHook(async (req, data, call) => {
    if (req === 'GetSceneList' && !asked) {
      asked = true
      s.show('program', 'C with A')
      await sleep(30)
    }
    return call(req, data)
  })
  const result = await s.m.transition()
  assert.equal(result.ignored, true)
  assert.match(result.notice, /have just changed, so nothing was sent/)
  await s.idle()
  assert.deepEqual(s.written('RTMP 1'), [])
  assert.equal(s.level('RTMP 1'), -6)
})

test('a second press while the first is still asking OBS is refused', async (t) => {
  const s = await studio(t)
  const [first, second] = await Promise.all([s.m.transition(), s.m.transition()])
  assert.equal(first.ignored, false)
  assert.deepEqual([second.ignored, second.notice], [true, 'A transition is already running.'])
  await first.failure
})

test('the old scene back on program during the crossfade: its source comes straight back up', async (t) => {
  const s = await studio(t)
  s.setHook((req, data, call) => {
    if (req !== 'TriggerStudioModeTransition') return call(req, data)
    s.show('program', 'Scene B')
    return {}
  })
  const { failure } = await s.m.transition()
  await sleep(200)
  const from = s.fake.log.length
  const level = s.level('RTMP 1')
  assert.ok(level < -6 && level > OFF, String(level))
  s.show('program', 'Scene A')
  assert.match(await failure, /^Transition stopped: the program is not on the incoming scene\./)
  await s.idle()
  // One step may be out already.
  assert.ok(s.written('RTMP 1', from).every((dB) => dB > level - 2), String(s.written('RTMP 1', from)))
  assert.equal(s.level('RTMP 1'), -6)
})

test('a transition stopped by a third scene: the next pass brings that one up before it lowers the rest', async (t) => {
  const s = await studio(t)
  const { failure } = await s.m.transition()
  s.show('program', 'Scene C')
  assert.match(await failure, /^Transition stopped/)
  await s.idle()
  s.show('preview', 'A again')
  await s.idle()
  assert.deepEqual([s.level('REC 1'), s.level('RTMP 1'), s.level('RTMP 2')], [TARGET, OFF, OFF])
})

test('preview mute is refused while a transition brings the preview on air', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Pair')
  await s.idle()
  s.fake.inputs['REC 2'].volumeDb = -9
  s.fake.emit('SceneTransitionStarted', {})
  assert.deepEqual(await s.m.mutePreviewSource(), { refused: 'a transition is running' })
  assert.equal(s.level('REC 2'), -9)
})

test('preview mute under the stream mute stays when that goes off', async (t) => {
  const s = await studio(t)
  await s.m.unmutePreviewSource()
  await s.m.setMute(true)
  await s.m.mutePreviewSource()
  await s.m.setMute(false)
  await s.idle()
  assert.deepEqual([s.level('RTMP 1'), s.level('RTMP 2')], [-6, OFF])
})

for (const [what, matches] of [
  ['the raise', (req, data) => req === 'SetInputVolume' && data.inputName === 'RTMP 2'],
  ['the look at the transition', (req) => req === 'GetCurrentSceneTransitionCursor'],
]) {
  test(`one refused request after a cut does not leave the stream silent: ${what}`, async (t) => {
    const s = await studio(t)
    let refused = false
    s.setHook((req, data, call) => {
      if (refused || !matches(req, data)) return call(req, data)
      refused = true
      return Promise.reject(refusal())
    })
    s.show('program', 'Scene B')
    await s.idle()
    assert.equal(refused, true)
    assert.equal(s.level('RTMP 2'), TARGET)
    assert.equal(s.level('RTMP 1'), OFF)
    assert.equal(s.m.faderNotice, null)
  })
}

for (const side of ['preview', 'program']) {
  test(`an older read of the ${side} scene that ends after the newer one does not lose the pass`, async (t) => {
    const s = await studio(t)
    let release
    const gate = new Promise((resolve) => { release = resolve })
    let held = false
    s.setHook(async (req, data, call) => {
      if (!held && req === 'GetSceneItemList' && data.sceneName === 'Pair') {
        held = true
        await gate
      }
      return call(req, data)
    })
    s.show(side, 'Pair')
    if (side === 'preview') s.show('program', 'Scene B')
    s.show(side, side === 'preview' ? 'Scene C' : 'Scene B')
    await s.idle()
    release()
    await s.idle()
    assert.deepEqual([s.level('RTMP 2'), s.level('RTMP 1')], [TARGET, OFF])
  })
}

const volume = (name) => (req, data) => req === 'SetInputVolume' && data.inputName === name
const move = (s, name, dB) => {
  s.fake.inputs[name].volumeDb = dB
  s.fake.emit('InputVolumeChanged', { inputName: name, inputVolumeDb: dB })
}
/** Hold the first request that matches, until release(). */
function holdFirst(s, matches, then = (req, data, call) => call(req, data)) {
  let release, seen = false
  const gate = new Promise((resolve) => { release = resolve })
  s.setHook(async (req, data, call) => {
    if (seen || !matches(req, data)) return then(req, data, call)
    seen = true
    await gate
    return call(req, data)
  })
  return { release, held: () => seen }
}

test('a pass tried again does not raise a source on air that a person has silenced since it was brought up', async (t) => {
  const s = await studio(t)
  let refused = false
  s.setHook((req, data, call) => {
    if (refused || !volume('RTMP 1')(req, data)) return call(req, data)
    refused = true
    move(s, 'REC 1', OFF) // the raise is done; someone takes it down again by hand
    return Promise.reject(refusal())
  })
  s.show('program', 'Scene C')
  await s.idle()
  assert.equal(refused, true)
  assert.deepEqual([s.level('REC 1'), s.level('RTMP 1')], [OFF, OFF])
})

test('a transition stopped by a third scene: that source comes up at once, the other two stay', async (t) => {
  const s = await studio(t)
  const { failure } = await s.m.transition()
  s.show('program', 'Scene C')
  assert.match(await failure, /^Transition stopped/)
  await s.idle()
  assert.equal(s.level('REC 1'), TARGET)
  assert.ok(s.level('RTMP 1') > OFF && s.level('RTMP 2') > OFF, 'nothing is lowered (#30)')
  move(s, 'REC 1', OFF) // on purpose: a later preview change does not bring it back
  s.show('preview', 'Pair')
  await s.idle()
  assert.equal(s.level('REC 1'), OFF)
})

/** REC 1 at -3 dB in neither scene, its silence held, then Program cuts to `scene`. */
async function silenceOnTheWay(s, scene, then) {
  s.show('preview', 'Scene C')
  await s.idle()
  s.fake.inputs['REC 1'].volumeDb = -3
  const silence = holdFirst(s, volume('REC 1'), then)
  s.show('preview', 'Scene B')
  while (!silence.held()) await sleep(5)
  s.show('program', scene)
  await s.idle()
  silence.release()
  await s.idle()
}

test('a refused write that would undo a silence which met Program is tried again', async (t) => {
  const s = await studio(t)
  let refused = false
  await silenceOnTheWay(s, 'Scene C', (req, data, call) => {
    if (refused || !volume('REC 1')(req, data)) return call(req, data)
    refused = true
    return Promise.reject(refusal())
  })
  assert.equal(refused, true)
  assert.equal(s.level('REC 1'), -3)
  assert.equal(s.m.faderNotice, null)
})

test('a silence on its way to a source that Program then shows in a nested scene is undone', async (t) => {
  const s = await studio(t)
  s.fake.scenes['Nesting C'] = [nestedScene('Scene C', false)]
  await silenceOnTheWay(s, 'Nesting C')
  assert.equal(s.level('REC 1'), -3)
})

test('a source added to a nested scene that is on air is not lowered', async (t) => {
  const s = await studio(t)
  s.show('program', 'Nested')
  await s.idle()
  s.fake.scenes['Scene A'] = [...s.fake.scenes['Scene A'], { ...SRC('REC 2'), sceneItemId: 9 }]
  s.fake.inputs['REC 2'].volumeDb = -4
  s.fake.emit('SceneItemCreated', { sceneName: 'Scene A' })
  await s.idle()
  s.show('preview', 'Scene C')
  await s.idle()
  assert.equal(s.level('REC 2'), -4)
})

test('a crossfade does not fade down a source that the incoming scene shows in a nested scene', async (t) => {
  const s = await studio(t)
  s.fake.scenes['B with A'] = [SRC('RTMP 2'), { ...nestedScene('Scene A', false), sceneItemId: 2 }]
  s.show('preview', 'B with A')
  await s.idle()
  s.m.transitionTargetDB = TARGET
  s.setHook((req, data, call) => {
    if (req !== 'TriggerStudioModeTransition') return call(req, data)
    s.show('program', 'B with A')
    s.show('preview', 'Scene A')
    return {}
  })
  const from = s.fake.log.length
  const { failure } = await s.m.transition()
  assert.equal(await failure, null)
  await s.idle()
  assert.deepEqual(s.written('RTMP 1', from), [])
  assert.deepEqual([s.level('RTMP 1'), s.level('RTMP 2')], [-6, TARGET])
})

test('a nudge that is not sent because its source has come into Program leaves the level as it was', async (t) => {
  const s = await studio(t)
  await s.m.unmutePreviewSource() // audible at the target
  const write = holdFirst(s, volume('RTMP 2'))
  const first = s.m.nudgePreviewSofter()
  const second = s.m.nudgePreviewSofter()
  const source = s.m.previewSources[0]
  s.show('program', 'Scene B')
  await s.idle()
  write.release()
  await first
  const result = await second
  await s.idle()
  assert.deepEqual([result.moved, result.stays], [false, 'program'])
  assert.equal(source.dB, s.level('RTMP 2'))
})

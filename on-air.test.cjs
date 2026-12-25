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
    Break: [{ sourceName: 'Header', inputKind: 'image_source', sceneItemId: 1, sceneItemEnabled: true }],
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

test('a transition stopped by a third scene: that source comes up, the other two go to -inf', async (t) => {
  const s = await studio(t)
  const { failure } = await s.m.transition()
  s.show('program', 'Scene C')
  assert.match(await failure, /^Transition stopped/)
  await s.idle()
  assert.equal(s.level('REC 1'), TARGET)
  assert.deepEqual([s.level('RTMP 1'), s.level('RTMP 2')], [OFF, OFF])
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

// ---- State read before a wait and used after it ----

const trigger = (req) => req === 'TriggerStudioModeTransition'
const sent = (s) => s.fake.log.filter(([r]) => trigger(r)).length

test('a level write that states no guard throws, and nothing is written', async (t) => {
  const s = await studio(t)
  const from = s.fake.log.length
  assert.throws(() => s.m.setLevelForTest({ sourceName: 'RTMP 1', dB: -6 }, -20), TypeError)
  await s.idle()
  assert.deepEqual(s.written('RTMP 1', from), [])
})

test('the old scene put back while the trigger is unanswered ends the fades there and then', async (t) => {
  const s = await studio(t)
  s.setHook(async (req, data, call) => {
    if (!trigger(req)) return call(req, data)
    s.show('program', 'Scene B')
    await sleep(20)
    s.show('program', 'Scene A')
    await sleep(250)
    return {}
  })
  const from = s.fake.log.length
  const { failure } = await s.m.transition()
  assert.match(await failure, /^Transition stopped: the program is not on the incoming scene\./)
  await s.idle()
  assert.ok(s.written('RTMP 1', from).every((dB) => dB > -40), String(s.written('RTMP 1', from)))
  assert.equal(s.level('RTMP 1'), -6)
})

test('a third scene during the visual delay stops the transition at once: no trigger, and it comes up', async (t) => {
  const s = await studio(t)
  s.m.transitionVisualDelaySecs = 5
  const { failure } = await s.m.transition()
  await sleep(20)
  s.show('program', 'Scene C')
  const notice = await Promise.race([failure, sleep(1000).then(() => 'still waiting')])
  assert.match(notice, /^Transition stopped: the program scene changed before the switch\./)
  await s.idle()
  assert.equal(s.level('REC 1'), TARGET)
  assert.equal(sent(s), 0)
})

test('the old scene back during the visual delay, after OBS had the incoming one, stops the transition', async (t) => {
  const s = await studio(t)
  s.m.transitionVisualDelaySecs = 5
  const { failure } = await s.m.transition()
  await sleep(20)
  s.show('program', 'Scene B')
  await sleep(20)
  s.show('program', 'Scene A')
  const notice = await Promise.race([failure, sleep(1000).then(() => 'still waiting')])
  assert.match(notice, /^Transition stopped/)
  await s.idle()
  assert.deepEqual([s.level('RTMP 1'), sent(s)], [-6, 0])
})

test('a stop does not wait for a trigger that OBS has not answered', async (t) => {
  const s = await studio(t)
  let release
  s.setHook((req, data, call) => trigger(req) ? new Promise((resolve) => { release = () => resolve({}) }) : call(req, data))
  const { failure } = await s.m.transition()
  while (!release) await sleep(5)
  s.show('program', 'Scene C')
  const notice = await Promise.race([failure, sleep(2000).then(() => 'still waiting')])
  assert.match(notice, /^Transition stopped/)
  release()
  await s.idle()
  assert.equal(s.level('REC 1'), TARGET)
})

test('OBS switching after all, while a stopped transition puts the levels back, is followed by the pass', async (t) => {
  const s = await studio(t)
  let switched = false
  s.setHook((req, data, call) => {
    if (trigger(req)) {
      s.show('program', 'Scene C')
      return {}
    }
    if (!switched && s.fake.program === 'Scene C' && volume('RTMP 1')(req, data)) {
      switched = true
      s.show('program', 'Scene B')
    }
    return call(req, data)
  })
  const { failure } = await s.m.transition()
  assert.match(await failure, /^Transition stopped/)
  await s.idle()
  assert.equal(switched, true)
  assert.ok(s.level('RTMP 2') > OFF, String(s.level('RTMP 2')))
  assert.deepEqual([s.level('RTMP 1'), s.level('REC 1')], [OFF, OFF])
})

test('a short refusal after a cut, with other checks coming in, does not use up the tries', async (t) => {
  const s = await studio(t)
  const until = Date.now() + 80
  s.setHook((req, data, call) => volume('RTMP 2')(req, data) && Date.now() < until ? Promise.reject(refusal()) : call(req, data))
  s.show('program', 'Scene B')
  for (let i = 0; i < 6; i++) {
    await sleep(8)
    s.fake.emit('SceneTransitionEnded', {})
  }
  await sleep(400)
  await s.idle()
  assert.equal(s.level('RTMP 2'), TARGET)
  assert.equal(s.m.faderNotice, null)
})

test('a level heard of while a silence is on its way is the one that is put back', async (t) => {
  const s = await studio(t)
  s.fake.scenes.Two = [SRC('RTMP 2'), { ...SRC('REC 1'), sceneItemId: 2 }]
  s.show('preview', 'Scene C')
  await s.idle()
  s.fake.inputs['REC 1'].volumeDb = -3
  const silence = holdFirst(s, volume('REC 1'))
  s.show('preview', 'Scene B')
  while (!silence.held()) await sleep(5)
  s.fake.emit('InputVolumeChanged', { inputName: 'REC 1', inputVolumeDb: -5.5 })
  s.show('program', 'Two')
  await s.idle()
  silence.release()
  await s.idle()
  assert.equal(s.level('REC 1'), -5.5)
})

test('preview unmute, waiting behind another write, does not move a source that has come on air', async (t) => {
  const s = await studio(t)
  const silence = holdFirst(s, volume('RTMP 2'))
  const muted = s.m.mutePreviewSource()
  while (!silence.held()) await sleep(5)
  const unmuted = s.m.unmutePreviewSource()
  await sleep(10)
  s.m.transitionTargetDB = -20 // what the cut brings it up to, to tell the two writes apart
  s.show('program', 'Scene B')
  await sleep(50)
  const from = s.fake.log.length
  silence.release()
  await Promise.all([muted, unmuted])
  await s.idle()
  assert.ok(!s.written('RTMP 2', from).includes(TARGET), String(s.written('RTMP 2', from)))
  assert.equal(s.level('RTMP 2'), -20)
})

test('a refused preview nudge changes no level, and the next one counts from where the fader is', async (t) => {
  const s = await studio(t)
  move(s, 'RTMP 2', -12)
  let refuse = true
  s.setHook((req, data, call) => refuse && volume('RTMP 2')(req, data) ? Promise.reject(refusal()) : call(req, data))
  assert.equal((await s.m.nudgePreviewSofter()).failed, 'refused')
  assert.equal(s.m.previewSources[0].dB, -12)
  refuse = false
  assert.equal((await s.m.nudgePreviewSofter()).dB, -12.5)
  assert.equal(s.level('RTMP 2'), -12.5)
})

test('program nudges pressed in a row add up, and a refused one under mute leaves the base alone', async (t) => {
  const s = await studio(t)
  await Promise.all([s.m.nudgeProgramSofter(), s.m.nudgeProgramSofter()])
  assert.equal(s.level('RTMP 1'), -7)
  await s.m.setMute(true)
  await s.m.setMute(false)
  s.setHook((req, data, call) => volume('RTMP 1')(req, data) ? Promise.reject(refusal()) : call(req, data))
  await s.m.nudgeProgramLouder()
  s.setHook(null)
  await s.m.nudgeProgramLouder()
  assert.equal(s.level('RTMP 1'), -6.5)
})

test('a second preview pick, waiting behind a lower one, does not raise the source again', async (t) => {
  const s = await studio(t)
  move(s, 'RTMP 2', -6)
  const first = holdFirst(s, volume('RTMP 2'))
  const low = s.m.setPreviewSourceVolume(-30)
  while (!first.held()) await sleep(5)
  const higher = s.m.setPreviewSourceVolume(-10)
  first.release()
  await Promise.all([low, higher])
  await s.idle()
  assert.equal(s.level('RTMP 2'), -30)
})

test('a program nudge up, waiting while the program moves on, raises nothing off air', async (t) => {
  const s = await studio(t)
  const first = holdFirst(s, volume('RTMP 1'))
  const one = s.m.nudgeProgramSofter()
  while (!first.held()) await sleep(5)
  const two = s.m.nudgeProgramLouder()
  s.show('program', 'Scene C')
  await sleep(100)
  first.release()
  await one
  assert.match(await two, /program scene has just changed/)
  await s.idle()
  assert.equal(s.level('RTMP 1'), OFF)
})

test('a Transition pressed before a cut was followed up, then stopped, still brings the source on air up', async (t) => {
  const s = await studio(t)
  // The pass for the cut is still asking OBS when Transition is pressed.
  const pass = holdFirst(s, (req) => req === 'GetCurrentSceneTransitionCursor')
  s.show('program', 'Scene C')
  while (!pass.held()) await sleep(5)
  s.show('preview', 'Scene B')
  await sleep(30)
  s.m.transitionVisualDelaySecs = 0.2
  const { failure } = await s.m.transition()
  pass.release()
  await sleep(30)
  s.show('preview', 'Pair')
  assert.match(await failure, /^Transition stopped: the preview scene changed/)
  await s.idle()
  assert.equal(s.level('REC 1'), TARGET)
})

test('a stopped Transition does not write over a level set by hand while the new scene is still being read', async (t) => {
  const s = await studio(t)
  let read
  const reading = new Promise((resolve) => { read = resolve })
  s.m.transitionVisualDelaySecs = 0.6
  s.show('preview', 'Scene C')
  await s.idle()
  s.m.transitionTargetDB = -40
  const { failure } = await s.m.transition()
  await sleep(30)
  s.show('preview', 'Scene B') // REC 1 is now in neither scene the bot has read
  await sleep(60)
  // A step of the other fade is still out, so the stop's level writes have to wait for its answer.
  let answer
  s.setHook(async (req, data, call) => {
    if (req === 'GetSceneItemList' && data.sceneName === 'Pair') await reading
    else if (!answer && volume('RTMP 1')(req, data)) await new Promise((resolve) => { answer = resolve })
    return call(req, data)
  })
  while (!answer) await sleep(5)
  s.show('program', 'Pair')
  await sleep(20)
  move(s, 'REC 1', -11)
  answer()
  await failure
  read()
  await s.idle()
  assert.equal(s.level('REC 1'), -11)
})

/** The bot's Transition, where OBS cuts and its events come before the answer. */
const cutOnTrigger = (s, then = () => {}) => s.setHook(async (req, data, call) => {
  if (req !== 'TriggerStudioModeTransition') return call(req, data)
  s.fake.emit('SceneTransitionStarted', {})
  s.show('program', s.fake.preview)
  s.fake.emit('SceneTransitionEnded', {})
  then()
  return {}
})

test('Transition from a program scene without a media source brings the incoming source up', async (t) => {
  const s = await studio(t)
  s.show('program', 'Break')
  await s.idle()
  s.m.transitionTargetDB = TARGET
  cutOnTrigger(s)
  const { failure } = await s.m.transition()
  assert.equal(await failure, null)
  await s.idle()
  assert.equal(s.level('RTMP 2'), TARGET)
})

test('a stopped transition whose connection closes: the reconnect moves no fader', async (t) => {
  const s = await studio(t)
  let hang = false
  s.setHook((req, data, call) => hang && req === 'SetInputVolume' ? new Promise(() => {}) : call(req, data))
  s.m.transitionVisualDelaySecs = 0.1
  const { failure } = await s.m.transition()
  await sleep(50)
  hang = true
  s.show('program', 'C with A') // shows the outgoing source too, so the stop has a level to put back
  await sleep(150)
  s.fake.emit('ConnectionClosed')
  assert.match(await failure, /connection to OBS closed/)
  s.setHook(null)
  const from = s.fake.log.length
  await s.m.connectNow()
  await s.idle()
  assert.deepEqual(s.fake.log.slice(from).filter(([r]) => r === 'SetInputVolume'), [])
})

test('a third scene that shows the outgoing source, before the switch: the fade ends at once, nothing is triggered', async (t) => {
  const s = await studio(t)
  s.m.transitionVisualDelaySecs = 0.4
  const { failure } = await s.m.transition()
  await sleep(100)
  const level = s.level('RTMP 1')
  const from = s.fake.log.length
  s.show('program', 'C with A')
  s.show('program', 'Scene A') // and back: the press is over all the same
  assert.match(await failure, /^Transition stopped: the program scene changed before the switch\./)
  await s.idle()
  assert.ok(s.written('RTMP 1', from).every((dB) => dB > level - 2), String(s.written('RTMP 1', from)))
  assert.equal(s.level('RTMP 1'), -6)
  assert.equal(s.fake.log.some(([r]) => r === 'TriggerStudioModeTransition'), false)
})

for (const [what, seen] of [['before the trigger is answered', true], ['by interrupting the switch, which the bot never heard of', false]]) {
  test(`the old scene put back ${what}: its source is not faded down`, async (t) => {
    const s = await studio(t)
    let from
    const back = () => {
      s.show('program', 'Scene A')
      from = s.fake.log.length
    }
    s.setHook(async (req, data, call) => {
      if (req !== 'TriggerStudioModeTransition') return call(req, data)
      if (seen) {
        s.show('program', 'Scene B')
        back()
      } else setTimeout(back, 20)
      return {}
    })
    const { failure } = await s.m.transition()
    assert.match(await failure, /^Transition stopped: the program is not on the incoming scene\./)
    await s.idle()
    assert.ok(from > 0)
    assert.deepEqual(s.written('RTMP 1', from).filter((dB) => dB < -6), [])
    assert.equal(s.level('RTMP 1'), -6)
  })
}

test('nudges not sent because their source has come into Program leave the level kept under mute alone', async (t) => {
  const s = await studio(t)
  move(s, 'RTMP 2', -12)
  await s.m.setMute(true)
  await s.idle()
  const presses = [s.m.nudgePreviewSofter(), s.m.nudgePreviewSofter(), s.m.nudgePreviewSofter()]
  s.show('program', 'Scene B')
  const moved = (await Promise.all(presses)).filter((r) => r.moved).length
  await s.idle()
  assert.ok(moved < 3, String(moved))
  await s.m.setMute(false)
  await s.idle()
  assert.equal(s.level('RTMP 2'), -12 - 0.5 * moved)
})

// A third scene stops the Transition: neither of its two sources is in Program, so both go to -inf.
test('a third scene before the trigger: nothing waits for a transition that was never triggered', async (t) => {
  const s = await studio(t)
  s.setHook(async (req, data, call) => req === 'GetCurrentSceneTransition' ? { transitionDuration: 60_000 } : call(req, data))
  s.m.transitionVisualDelaySecs = 5
  const { failure } = await s.m.transition()
  await sleep(20)
  s.show('program', 'Scene C')
  await failure
  await s.idle()
  assert.deepEqual([s.level('REC 1'), s.level('RTMP 1'), s.level('RTMP 2')], [TARGET, OFF, OFF])
})

for (const triggered of [false, true]) {
  test(`a third scene, ${triggered ? 'after' : 'before'} the trigger: both sources of the Transition go to -inf at once`, async (t) => {
    const s = await studio(t)
    if (triggered) {
      s.setHook((req, data, call) => {
        if (!trigger(req)) return call(req, data)
        s.show('program', 'Scene C')
        return {}
      })
    }
    s.m.transitionVisualDelaySecs = triggered ? 0.05 : 5
    const { failure } = await s.m.transition()
    if (!triggered) {
      await sleep(20)
      s.show('program', 'Scene C')
    }
    assert.match(await failure, /^Transition stopped: /)
    await s.idle()
    assert.deepEqual([s.level('REC 1'), s.level('RTMP 1'), s.level('RTMP 2')], [TARGET, OFF, OFF])
  })
}

test('a third scene reached by a fade made in OBS: the two sources are lowered only once that has ended', async (t) => {
  const s = await studio(t)
  s.m.transitionVisualDelaySecs = 5
  const { failure } = await s.m.transition()
  await sleep(20)
  s.fake.emit('SceneTransitionStarted', {})
  s.show('program', 'Scene C')
  await failure
  await s.idle()
  assert.ok(s.level('RTMP 1') > OFF && s.level('RTMP 2') > OFF, 'OBS is still fading')
  s.fake.emit('SceneTransitionEnded', {})
  await s.idle()
  assert.deepEqual([s.level('RTMP 1'), s.level('RTMP 2')], [OFF, OFF])
})

test('a third scene: the outgoing source goes to -inf also when "RTMP All" does not list it', async (t) => {
  const s = await studio(t)
  s.fake.scenes['RTMP All'] = s.fake.scenes['RTMP All'].filter((item) => item.sourceName !== 'RTMP 1')
  s.m.transitionVisualDelaySecs = 5
  const { failure } = await s.m.transition()
  await sleep(20)
  s.show('program', 'Scene C')
  await failure
  await s.idle()
  assert.deepEqual([s.level('RTMP 1'), s.level('RTMP 2')], [OFF, OFF])
})

// One answer that OBS never gives, or gives too late, just before the next cut.
const lost = {
  'the transition cursor': (r) => r === 'GetCurrentSceneTransitionCursor',
  'the silence of the old source': (r, d) => r === 'SetInputVolume' && d.inputName === 'RTMP 1',
  'the raise of the new source': (r, d) => r === 'SetInputVolume' && d.inputName === 'REC 1',
  'a read of the program scene': (r, d) => r === 'GetSceneItemList' && d.sceneName === 'Scene C',
}
for (const [what, match] of Object.entries(lost)) {
  test(`${what} is not answered: the next cut is brought up without waiting for it`, async (t) => {
    const s = await studio(t)
    let hung = false
    s.setHook((req, data, call) => {
      if (hung || !match(req, data)) return call(req, data)
      hung = true
      return new Promise(() => {})
    })
    s.show('program', 'Scene C')
    await sleep(100)
    assert.equal(hung, true)
    s.show('program', 'Scene B')
    await sleep(300)
    assert.equal(s.level('RTMP 2'), TARGET)
  })
}

test('a program read that a newer one has overtaken is refused late: the pass still runs', async (t) => {
  const s = await studio(t)
  let refuse
  s.setHook((req, data, call) => req === 'GetSceneItemList' && data.sceneName === 'Scene C' && !refuse
    ? new Promise((resolve, reject) => { refuse = () => reject(refusal()) }) : call(req, data))
  s.show('program', 'Scene C')
  await sleep(20)
  s.show('program', 'Scene B')
  await sleep(60)
  refuse()
  await s.idle()
  assert.deepEqual([s.level('RTMP 1'), s.level('RTMP 2')], [OFF, TARGET])
})

for (const [how, end] of Object.entries({ answered: (go) => go(), refused: (go, fail) => fail(refusal()) })) {
  test(`the retry of a failed program read is overtaken, then ${how}: the pass still runs`, async (t) => {
    const s = await studio(t)
    let finish
    s.setHook((req, data, call) => {
      if (req === 'GetSceneItemList' && data.sceneName === 'Scene C') return Promise.reject(refusal())
      if (req === 'GetCurrentProgramScene' && !finish) {
        return new Promise((resolve, reject) => { finish = () => end(() => resolve({ currentProgramSceneName: 'Scene C' }), reject) })
      }
      return call(req, data)
    })
    s.show('program', 'Scene C')
    await sleep(100)
    s.show('program', 'Scene B')
    await sleep(60)
    finish()
    await s.idle()
    assert.deepEqual([s.level('RTMP 1'), s.level('RTMP 2')], [OFF, TARGET])
  })
}

test('preview louder queued behind a preview mute leaves the source at -inf, so a cut brings it up', async (t) => {
  const s = await studio(t)
  await s.m.unmutePreviewSource()
  await s.idle()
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
  const presses = [s.m.nudgePreviewSofter(), s.m.mutePreviewSource(), s.m.nudgePreviewLouder()]
  release()
  const louder = (await Promise.all(presses))[2]
  assert.deepEqual([louder.moved, louder.stays], [false, undefined])
  await s.idle()
  assert.equal(s.level('RTMP 2'), OFF)
  s.show('program', 'Scene B')
  await s.idle()
  assert.equal(s.level('RTMP 2'), louder.targetDB)
})

test('an undo still waiting for the scene before does not hold up the next cut', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Scene C')
  await s.idle()
  s.fake.inputs['REC 1'].volumeDb = -3
  const silence = holdFirst(s, volume('REC 1')) // never answered here: the undo waits behind it
  s.show('preview', 'Scene B')
  while (!silence.held()) await sleep(5)
  s.show('program', 'Scene C')
  await sleep(100)
  s.show('program', 'Scene B')
  await sleep(300)
  assert.equal(s.level('RTMP 2'), s.m.transitionTargetDB) // the preview changes have set the default
  silence.release()
})

test('a pass let go by a newer scene change does not turn the stream mute off', async (t) => {
  const s = await studio(t)
  await s.m.setMute(true)
  await s.idle()
  let answer
  let cursors = 0
  s.setHook(async (req, data, call) => {
    // The first pass after the cut answers only once the second is waiting for its own retry.
    if (req !== 'GetCurrentSceneTransitionCursor') return call(req, data)
    if (++cursors === 1) await new Promise((resolve) => { answer = resolve })
    else if (cursors === 2) return Promise.reject(refusal())
    return call(req, data)
  })
  s.show('program', 'Scene C')
  while (!answer) await sleep(5)
  s.show('program', 'Scene B')
  await sleep(20)
  answer()
  await sleep(10)
  assert.equal(s.m.muteOn, true)
  assert.equal(s.level('RTMP 1'), OFF)
  await sleep(200)
  await s.idle()
  assert.equal(s.m.muteOn, false)
  assert.deepEqual([s.level('RTMP 1'), s.level('RTMP 2'), s.level('REC 1')], [OFF, TARGET, OFF])
})

for (const [what, again] of Object.entries({
  'OBS names the program scene once more': (s) => s.show('program', 'Scene B'),
  'an item is added to the program scene': (s) => s.fake.emit('SceneItemCreated', { sceneName: 'Scene B' }),
})) {
  test(`${what} while the pass is running: the source on air is still brought up`, async (t) => {
    const s = await studio(t)
    // The new read is out when the pass learns that the source is silent, and in before the pass has ended.
    let step = 0
    s.setHook(async (req, data, call) => {
      if (step === 0 && req === 'GetCurrentSceneTransitionCursor') step = 1
      else if (step === 1 && req === 'GetInputVolume' && data.inputName === 'RTMP 2') {
        step = 2
        again(s)
        await sleep(30)
      } else if (step === 2 && req === 'GetSceneItemList' && data.sceneName === 'Scene B') await sleep(50)
      else if (step === 2 && req === 'GetInputVolume' && data.inputName !== 'RTMP 2') await sleep(80)
      return call(req, data)
    })
    s.show('program', 'Scene B')
    await sleep(400)
    s.setHook(null)
    await s.idle()
    assert.equal(step, 2)
    assert.deepEqual([s.level('RTMP 1'), s.level('RTMP 2')], [OFF, TARGET])
  })
}

test('a cut to the incoming scene while a stopped Transition puts the levels back: one refused raise is tried again', async (t) => {
  const s = await studio(t)
  s.m.transitionVisualDelaySecs = 0.1
  let raises = null // since the source is back at -inf
  s.setHook(async (req, data, call) => {
    if (req !== 'SetInputVolume' || data.inputName !== 'RTMP 2') return call(req, data)
    if (data.inputVolumeMul === 0) {
      const answer = await call(req, data)
      raises = 0
      s.show('program', 'Scene B')
      return answer
    }
    if (raises !== null && raises++ === 0) throw refusal()
    return call(req, data)
  })
  const { failure } = await s.m.transition()
  await sleep(50)
  s.show('preview', 'Scene C')
  assert.match(await failure, /^Transition stopped: the preview scene changed before the switch\./)
  await s.idle()
  await s.idle()
  assert.equal(raises, 2)
  assert.equal(s.level('RTMP 2'), TARGET)
})

test('Transition pressed while the bot is still connecting: a third scene stops the fade all the same', async (t) => {
  const s = await studio(t)
  s.m.transitionVisualDelaySecs = 0.6
  s.fake.emit('ConnectionClosed')
  s.setHook(async (req, data, call) => {
    await sleep(10)
    return call(req, data)
  })
  const connected = s.m.connectNow()
  let press
  do {
    await sleep(5)
    press = await s.m.transition()
  } while (!press || press.ignored)
  await connected
  await sleep(150)
  s.show('program', 'C with A')
  await sleep(30)
  const from = s.fake.log.length
  assert.match(await press.failure, /^Transition stopped: the program scene changed before the switch\./)
  await s.idle()
  assert.deepEqual(s.written('RTMP 1', from).filter((dB) => dB < -6), [])
  assert.equal(s.level('RTMP 1'), -6)
})

test('a cut while the bot is still connecting: the levels heard meanwhile are kept', async (t) => {
  const s = await studio(t)
  s.fake.emit('ConnectionClosed')
  let reads = 0
  let own = null // the read of the connect itself, next to that of the scene event
  s.setHook(async (req, data, call) => {
    if (req === 'GetInputSettings' && data.inputName === 'RTMP 2' && reads === 0) {
      reads = 1
      s.show('program', 'Scene C')
    } else if (req === 'GetSceneItemList' && data.sceneName === 'Scene C' && reads++ === 1) await sleep(60)
    else if (req === 'GetInputVolume' && data.inputName === 'REC 1' && !own) {
      own = await call(req, data)
      move(s, 'REC 1', -9)
      await sleep(120)
      return own
    }
    return call(req, data)
  })
  await s.m.connectNow()
  await s.idle()
  assert.equal(own?.inputVolumeDb, OFF)
  assert.deepEqual(s.m.programSources.map((x) => [x.sourceName, x.dB]), [['REC 1', -9]])
})

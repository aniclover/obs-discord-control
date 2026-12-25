// #62: a Transition between scenes that are the same, or that share a source, never takes a source off the air.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')
const { waitFor } = require('./test/helpers.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const OFF = -100

/**
 * "Scene A" (RTMP 1 at -6 dB) on program, "Scene B" (RTMP 2 at -inf) in preview. "A again" shows RTMP 1 alone,
 * "Both" shows RTMP 2 first and RTMP 1 second.
 */
async function studio(t) {
  t.mock.method(console, 'log', () => {})
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-source-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json'), transition_advance_enabled: true, tt_transition_direction: 'none' }
  const fake = new FakeObs()
  Object.assign(fake.scenes, { 'A again': [SRC('RTMP 1')], Both: [SRC('RTMP 2'), { ...SRC('RTMP 1'), sceneItemId: 2 }] })
  fake.inputs['RTMP 2'].volumeDb = OFF
  fake.inputs['REC 1'].volumeDb = OFF
  const call = fake.call.bind(fake)
  let hook = null
  fake.call = (req, data = {}) => hook ? hook(req, data, call) : call(req, data)
  const m = new ObsManager({ get: (key) => conf[key] }, null, { client: fake, autoConnect: false, reconnectIntervalMs: 3600_000 })
  m.isConnected = true
  t.after(() => {
    m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const advances = []
  m.ttAdvance = async () => { advances.push(1) }
  const idle = async () => {
    let count = -1
    while (count !== fake.log.length) {
      count = fake.log.length
      await sleep(80)
    }
  }
  const show = async (side, sceneName) => {
    fake[side] = sceneName
    fake.emit(side === 'program' ? 'CurrentProgramSceneChanged' : 'CurrentPreviewSceneChanged', { sceneName })
    await idle()
  }
  await m.connectNow()
  await idle()
  m.transitionCrossfadeDurationSecs = 0.2
  m.transitionVisualDelaySecs = 0.05
  /** The bot's transition, with OBS swapping the scenes as Studio Mode does. */
  const transition = async () => {
    hook = async (req, data, next) => {
      if (req !== 'TriggerStudioModeTransition') return next(req, data)
      const [program, preview] = [fake.preview, fake.program]
      fake.log.push([req, data])
      fake.emit('SceneTransitionStarted', {})
      fake.program = program
      fake.preview = preview
      fake.emit('CurrentPreviewSceneChanged', { sceneName: preview })
      fake.emit('CurrentProgramSceneChanged', { sceneName: program })
      setTimeout(() => fake.emit('SceneTransitionEnded', {}), 30)
      return {}
    }
    const result = await m.transition()
    const notice = await result.failure
    await idle()
    hook = null
    return { ...result, notice: result.notice ?? notice }
  }
  const level = (name) => fake.inputs[name].volumeDb
  const written = (name, from = 0) => fake.log.slice(from).filter(([r, d]) => r === 'SetInputVolume' && d.inputName === name)
    .map(([, d]) => d.inputVolumeMul === 0 ? OFF : d.inputVolumeDb)
  const triggered = (from = 0) => fake.log.slice(from).some(([r]) => r === 'TriggerStudioModeTransition')
  return { m, fake, show, idle, transition, level, written, triggered, advances, setHook: (h) => { hook = h } }
}

const REFUSED = 'Preview and Program show the same scene: there is nothing to transition to.'

for (const [name, arrange] of [
  ['as the bot knows it', (s) => s.show('preview', 'Scene A')],
  ['as only OBS knows it yet', (s) => { s.fake.preview = 'Scene A' }],
]) {
  test(`#62 Transition with the same scene in Preview and Program is refused, ${name}`, async (t) => {
    const s = await studio(t)
    await arrange(s)
    await s.idle()
    const from = s.fake.log.length
    const result = await s.m.transition()
    assert.equal(result.ignored, true)
    assert.equal(result.notice, REFUSED)
    await s.idle()
    assert.deepEqual(s.fake.log.slice(from).map(([r]) => r).filter((r) => !r.startsWith('Get')), [])
    assert.equal(s.level('RTMP 1'), -6)
    assert.equal(s.advances.length, 0)
  })
}

test('#62 the first source of both scenes fades once, from its level up to the target', async (t) => {
  const s = await studio(t)
  await s.show('preview', 'A again')
  s.m.transitionTargetDB = -2
  const from = s.fake.log.length
  await s.transition()
  const levels = s.written('RTMP 1', from)
  assert.equal(levels.at(-1), -2)
  assert.ok(levels.every((dB) => dB >= -6 && dB <= -2), levels.join(' '))
  assert.deepEqual(levels, [...levels].sort((a, b) => a - b), 'one direction')
  assert.equal(s.level('RTMP 1'), -2)
  assert.equal(s.advances.length, 1)
})

test('#62 the first source of both scenes is on air: a target below its level does not take it down', async (t) => {
  const s = await studio(t)
  await s.show('preview', 'A again')
  s.m.transitionTargetDB = -20
  const from = s.fake.log.length
  await s.transition()
  assert.deepEqual(s.written('RTMP 1', from), [])
  assert.equal(s.level('RTMP 1'), -6)
  assert.equal(s.triggered(from), true)
})

test('#62 the first source of the outgoing scene that is second in the incoming one keeps its level', async (t) => {
  const s = await studio(t)
  await s.show('preview', 'Both')
  s.m.transitionTargetDB = -12.5
  const from = s.fake.log.length
  await s.transition()
  assert.deepEqual(s.written('RTMP 1', from), [])
  assert.equal(s.level('RTMP 1'), -6)
  assert.equal(s.level('RTMP 2'), -12.5)
})

test('#62 the second source of the outgoing scene that is first in the incoming one is only faded up', async (t) => {
  const s = await studio(t)
  await s.show('program', 'Both')
  await s.show('preview', 'A again')
  s.fake.inputs['RTMP 2'].volumeDb = -6
  s.fake.inputs['RTMP 1'].volumeDb = -20
  s.fake.emit('InputVolumeChanged', { inputName: 'RTMP 2', inputVolumeDb: -6 })
  s.fake.emit('InputVolumeChanged', { inputName: 'RTMP 1', inputVolumeDb: -20 })
  s.m.transitionTargetDB = -10
  const from = s.fake.log.length
  await s.transition()
  assert.ok(s.written('RTMP 1', from).every((dB) => dB >= -20 && dB <= -10))
  assert.equal(s.level('RTMP 1'), -10)
  assert.equal(s.level('RTMP 2'), OFF)
})

for (const [scene, incoming] of [['A again', null], ['Both', 'RTMP 2']]) {
  test(`#62 a stopped transition into "${scene}" leaves the shared source as it was (#30)`, async (t) => {
    const s = await studio(t)
    await s.show('preview', scene)
    s.m.transitionTargetDB = -20
    s.m.transitionVisualDelaySecs = 0.15
    const result = await s.m.transition()
    await sleep(60)
    s.fake.preview = 'DSK 1' // OBS has another preview by the time of the trigger
    const notice = await result.failure
    await s.idle()
    assert.match(notice, /^Transition stopped: the preview scene changed/)
    assert.equal(s.triggered(), false)
    assert.equal(s.level('RTMP 1'), -6)
    if (incoming) assert.equal(s.level(incoming), OFF)
  })

  // The manual mute ends once the program has settled on the other scene.
  test(`#62 muted, a transition into "${scene}": silent up to the switch, then the shared source is right`, async (t) => {
    const s = await studio(t)
    await s.show('preview', scene)
    s.m.transitionTargetDB = -12.5
    await s.m.setMute(true)
    const from = s.fake.log.length
    await s.transition()
    const before = s.fake.log.slice(from, s.fake.log.findIndex(([r], i) => i >= from && r === 'TriggerStudioModeTransition'))
    assert.deepEqual(before.filter(([r, d]) => r === 'SetInputVolume' && d.inputVolumeMul !== 0), [])
    assert.equal(s.m.muteOn, false)
    assert.equal(s.level('RTMP 1'), -6)
    if (incoming) assert.equal(s.level(incoming), -12.5)
  })
}

test('#62 a Transition that OBS does not answer the check for sends nothing, and the next press works', async (t) => {
  const s = await studio(t)
  s.setHook((req, data, call) => req === 'GetSceneList' ? new Promise(() => {}) : call(req, data))
  const from = s.fake.log.length
  const result = await s.m.transition()
  assert.equal(result.ignored, true)
  assert.match(result.notice, /nothing was sent/)
  assert.deepEqual(s.fake.log.slice(from), [])
  await s.transition()
  assert.equal(s.triggered(from), true)
})

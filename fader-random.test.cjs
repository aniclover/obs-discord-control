// #62, random runs: cuts, preview changes, Transitions and hands on faders, with slow and refused requests.
// Nothing in Program is ever lowered, and once things are calm everything else ends at -inf.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC, INPUT } = require('./fake-obs.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const OFF = -100
const TARGET = -70
const RUNS = 30
const STEPS = 12

/** mulberry32: the same seed gives the same run. */
const random = (a) => () => {
  a |= 0
  a = a + 0x6D2B79F5 | 0
  let t = Math.imul(a ^ a >>> 15, 1 | a)
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
  return ((t ^ t >>> 14) >>> 0) / 4294967296
}

async function run(seed) {
  const rand = random(seed)
  const pick = (list) => list[Math.floor(rand() * list.length)]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fader-random-'))
  const fake = new FakeObs()
  fake.inputs['REC 2'] = INPUT(OFF)
  fake.scenes['RTMP All'].push({ ...SRC('REC 2'), sceneItemId: 4 })
  Object.assign(fake.scenes, {
    'Scene C': [SRC('REC 1')],
    Pair: [SRC('REC 1'), { ...SRC('REC 2'), sceneItemId: 2 }],
    Both: [SRC('RTMP 2'), { ...SRC('RTMP 1'), sceneItemId: 2 }],
  })
  const scenes = ['Scene A', 'Scene B', 'Scene C', 'Pair', 'Both']
  const names = Object.keys(fake.inputs)
  const inScene = (scene) => fake.scenes[scene].filter((i) => i.inputKind === 'ffmpeg_source').map((i) => i.sourceName)

  const lowered = []
  const story = []
  let calm = true
  let pair = null // the scenes of the bot's Transition, while one runs
  // As OBS does, tell of every change, and before the answer to the request that made it. (The fake hands these to
  // its socket server only.)
  fake.on('obsEvent', (type, data) => fake.emit(type, data))
  const call = fake.call.bind(fake)
  fake.call = async (request, data = {}) => {
    // As sent: the bot decides then.
    if (request === 'SetInputVolume') {
      const name = data.inputName
      const dB = data.inputVolumeMul === 0 ? OFF : data.inputVolumeDb
      const down = dB < fake.inputs[name].volumeDb
      // A Transition takes the outgoing program source down, unless the incoming scene shows it too. First in
      // both scenes it goes to the target, which may be downwards.
      const fade = pair && !inScene(pair.to).includes(name) && inScene(pair.from)[0] === name
      const toTarget = pair && inScene(pair.from)[0] === name && inScene(pair.to)[0] === name && dB >= TARGET
      // A stopped Transition puts back the level of the press (#30), also of a source that both scenes show.
      const putBack = pair && dB >= pair.levels[name]
      if (down && inScene(fake.program).includes(name) && !fade && !toTarget && !putBack) {
        lowered.push(`${name} to ${dB} with ${fake.program} on program after ${story.join(', ')}`)
      }
    }
    if (request === 'TriggerStudioModeTransition') {
      // OBS in Studio Mode: it swaps the scenes, the preview event first.
      const [program, preview] = [fake.preview, fake.program]
      fake.emit('SceneTransitionStarted', {})
      setTimeout(() => {
        fake.program = program
        fake.preview = preview
        fake.emit('CurrentPreviewSceneChanged', { sceneName: preview })
        fake.emit('CurrentProgramSceneChanged', { sceneName: program })
        setTimeout(() => fake.emit('SceneTransitionEnded', {}), 10)
      }, 20)
      return {}
    }
    await sleep(rand() * 8)
    if (!calm && rand() < 0.04) throw Object.assign(new Error('500 synthetic'), { code: 500 })
    const answer = await call(request, data)
    
    return answer
  }

  const conf = { blur_state_file: path.join(dir, 'blur.json'), transition_advance_enabled: false, tt_transition_direction: 'none' }
  const m = new ObsManager({ get: (key) => conf[key] }, null,
    { client: fake, autoConnect: false, rtmpRetryMs: 30, reconnectIntervalMs: 3600_000 })
  m.isConnected = true
  try {
    await m.connectNow()
    calm = false
    m.transitionCrossfadeDurationSecs = 0.1
    m.transitionVisualDelaySecs = 0.02
    const show = (side, scene) => {
      story.push(`${side} ${scene}`)
      fake[side] = scene
      fake.emit(side === 'program' ? 'CurrentProgramSceneChanged' : 'CurrentPreviewSceneChanged', { sceneName: scene })
    }
    for (let step = 0; step < STEPS; step++) {
      const x = rand()
      if (x < 0.35) show('preview', pick(scenes))
      else if (x < 0.55) show('program', pick(scenes))
      else if (x < 0.75) {
        const name = pick(names)
        const dB = -Math.round(rand() * 40)
        story.push(`hand ${name} ${dB}`)
        fake.inputs[name].volumeDb = dB
        fake.emit('InputVolumeChanged', { inputName: name, inputVolumeDb: dB })
      } else {
        m.transitionTargetDB = TARGET
        story.push('transition')
        pair = { from: fake.program, to: fake.preview, levels: Object.fromEntries(names.map((name) => [name, fake.inputs[name].volumeDb])) }
        const result = await m.transition()
        if (result && !result.ignored) await result.failure
        pair = null
      }
      await sleep(rand() * 60)
    }
    await sleep(300)
    calm = true
    await sleep(300)
    // With nothing failing: OBS says no transition runs and what is on program, then one more change.
    fake.emit('SceneTransitionEnded', {})
    show('program', fake.program)
    await sleep(100)
    show('preview', pick(scenes.filter((scene) => scene !== fake.preview)))
    let count = -1
    fake.log.length = 0
    while (count !== fake.log.length) {
      count = fake.log.length
      await sleep(150)
    }
    const up = names.filter((name) => !inScene(fake.program).includes(name) && fake.inputs[name].volumeDb > OFF)
      .map((name) => `${name} at ${fake.inputs[name].volumeDb} with ${fake.program} on program after ${story.join(', ')}`)
    return { lowered, up }
  } finally {
    m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('#62 random runs: nothing in Program is lowered, and everything else ends at -inf', { timeout: 300_000 }, async (t) => {
  t.mock.method(console, 'log', () => {})
  const results = await Promise.all(Array.from({ length: RUNS }, (_, seed) => run(seed + 1)))
  assert.deepEqual(results.flatMap((r, i) => r.lowered.map((line) => `seed ${i + 1}: ${line}`)), [])
  assert.deepEqual(results.flatMap((r, i) => r.up.map((line) => `seed ${i + 1}: ${line}`)), [])
})

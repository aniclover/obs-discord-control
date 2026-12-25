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
const BUSY_RUNS = 40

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
  const left = [] // up, outside Program, after a third scene had stopped a Transition
  let thirds = 0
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
      // A Transition takes the outgoing program source down, unless the incoming scene shows it too.
      const fade = pair && !inScene(pair.to).includes(name) && inScene(pair.from)[0] === name
      if (down && inScene(fake.program).includes(name) && !fade) {
        const line = `${name} to ${dB} with ${fake.program} on program after ${story.join(', ')}`
        // Allowed only if this Transition turns out to be stopped (#30): back to the level of the press.
        if (pair && Math.abs(dB - pair.levels[name]) < 0.1) pair.putBack.push(line)
        else lowered.push(line)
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
    { client: fake, autoConnect: false, rtmpRetryMs: 30, fadeTickMs: 10, reconnectIntervalMs: 3600_000 })
  m.isConnected = true
  const idle = async () => {
    let count = -1
    while (count !== fake.log.length) {
      count = fake.log.length
      await sleep(150)
    }
  }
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
        pair = { from: fake.program, to: fake.preview, putBack: [], levels: Object.fromEntries(names.map((name) => [name, fake.inputs[name].volumeDb])) }
        const result = await m.transition()
        // Sometimes a third scene comes on while it runs.
        let third = null
        const cut = rand() < 0.5 && setTimeout(() => {
          third = pick(scenes.filter((scene) => scene !== pair.from && scene !== pair.to))
          show('program', third)
        }, rand() * 40)
        const notice = result?.ignored ? null : await result?.failure
        clearTimeout(cut)
        if (!/^Transition stopped/.test(notice)) lowered.push(...pair.putBack)
        pair = null
        // Still on program: nothing else may stay up once it has all settled.
        if (third && /^Transition stopped/.test(notice)) {
          calm = true
          fake.emit('SceneTransitionEnded', {})
          await idle()
          // OBS may still have switched, by a trigger sent before the third scene.
          const stayed = fake.program === third
          if (stayed) thirds++
          if (stayed) left.push(...names.filter((name) => !inScene(third).includes(name) && fake.inputs[name].volumeDb > OFF)
            .map((name) => `${name} at ${fake.inputs[name].volumeDb} with ${third} on program after ${story.join(', ')}`))
          calm = false
        }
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
    await idle()
    const up = names.filter((name) => !inScene(fake.program).includes(name) && fake.inputs[name].volumeDb > OFF)
      .map((name) => `${name} at ${fake.inputs[name].volumeDb} with ${fake.program} on program after ${story.join(', ')}`)
    return { lowered, up, left, thirds }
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
  assert.deepEqual(results.flatMap((r, i) => r.left.map((line) => `seed ${i + 1}: ${line}`)), [])
  const thirds = results.reduce((sum, r) => sum + r.thirds, 0)
  assert.ok(thirds >= 8, `too few runs had a third scene: ${thirds}`)
})

// The same, without waiting for the Transition: what comes next arrives in its visual delay, in the middle of the
// trigger and while a write is running, the preview buttons are pressed too, and OBS refuses for short times.
async function busyRun(seed) {
  const rand = random(seed)
  const pick = (list) => list[Math.floor(rand() * list.length)]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fader-busy-'))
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
  let pair = null // the bot's Transition, while one runs
  let nudging = 0 // presses of "Program softer" under way
  const refusing = { name: null, until: 0 }
  fake.on('obsEvent', (type, data) => fake.emit(type, data))
  const show = (side, scene) => {
    story.push(`${side} ${scene}`)
    fake[side] = scene
    if (side === 'program' && pair) {
      if (scene === pair.to) pair.seen = true
      else if (pair.seen || scene !== pair.from) pair.left = true
    }
    fake.emit(side === 'program' ? 'CurrentProgramSceneChanged' : 'CurrentPreviewSceneChanged', { sceneName: scene })
  }
  const hand = () => {
    const name = pick(names)
    const dB = -Math.round(rand() * 40)
    story.push(`hand ${name} ${dB}`)
    pair?.handed.add(name)
    fake.inputs[name].volumeDb = dB
    fake.emit('InputVolumeChanged', { inputName: name, inputVolumeDb: dB })
  }
  /** Something that happens in OBS, at whatever moment. */
  const happens = () => {
    const x = rand()
    if (x < 0.3) show('preview', pick(scenes))
    else if (x < 0.65) show('program', pick(scenes))
    else if (x < 0.85) hand()
    else fake.emit('SceneTransitionEnded', {})
  }

  const call = fake.call.bind(fake)
  fake.call = async (request, data = {}) => {
    if (request === 'SetInputVolume') {
      const name = data.inputName
      const dB = data.inputVolumeMul === 0 ? OFF : data.inputVolumeDb
      const level = fake.inputs[name].volumeDb
      if (dB < level && inScene(fake.program).includes(name)) {
        const fading = pair && !pair.left
        const out = fading && !inScene(pair.to).includes(name) && inScene(pair.from)[0] === name
        const overHand = fading && inScene(pair.to)[0] === name && pair.handed.has(name)
        const asked = nudging > 0 && dB >= level - 0.51
        if (!out && !overHand && !asked) {
          const line = `${name} ${level} to ${dB} with ${fake.program} on program after ${story.join(', ')}`
          // Allowed only if this Transition turns out to be stopped (#30): back to exactly the level of the press.
          if (pair && Math.abs(dB - pair.levels[name]) < 0.1) pair.putBack.push(line)
          else lowered.push(line)
        }
      }
    }
    if (request === 'TriggerStudioModeTransition') {
      const [program, preview] = [fake.preview, fake.program]
      fake.emit('SceneTransitionStarted', {})
      while (!calm && rand() < 0.5) {
        story.push('(mid-trigger)')
        await sleep(rand() * 10)
        happens()
      }
      setTimeout(() => {
        show('preview', preview)
        show('program', program)
        setTimeout(() => fake.emit('SceneTransitionEnded', {}), 10)
      }, rand() * 30)
      return {}
    }
    await sleep(rand() * 8)
    if (request === 'SetInputVolume') {
      if (!calm && rand() < 0.08) {
        story.push('(mid-write)')
        happens()
        await sleep(rand() * 8)
      }
      if (!calm && rand() < 0.05) Object.assign(refusing, { name: data.inputName, until: Date.now() + 40 })
      if (data.inputName === refusing.name && Date.now() < refusing.until) {
        throw Object.assign(new Error('500 synthetic'), { code: 500 })
      }
    }
    return call(request, data)
  }

  const conf = { blur_state_file: path.join(dir, 'blur.json'), transition_advance_enabled: false, tt_transition_direction: 'none' }
  const m = new ObsManager({ get: (key) => conf[key] }, null,
    { client: fake, autoConnect: false, rtmpRetryMs: 30, fadeTickMs: 10, reconnectIntervalMs: 3600_000 })
  m.isConnected = true
  const out = []
  const later = (work) => out.push(Promise.resolve(work).catch((err) => {
    if (err.code !== 500) lowered.push(`a press threw: ${err.stack}`) // the refusals are the fake's
  }))
  let running = false
  try {
    await m.connectNow()
    calm = false
    m.transitionCrossfadeDurationSecs = 0.1
    for (let step = 0; step < STEPS * 2; step++) {
      const x = rand()
      if (x < 0.22) show('preview', pick(scenes))
      else if (x < 0.34) show('program', pick(scenes))
      else if (x < 0.44) hand()
      else if (x < 0.48) fake.emit('SceneTransitionEnded', {})
      else if (x < 0.54) { story.push('mute preview'); later(m.mutePreviewSource()) }
      else if (x < 0.6) { story.push('unmute preview'); later(m.unmutePreviewSource()) }
      else if (x < 0.65) { story.push('preview softer'); later(m.nudgePreviewSofter()) }
      else if (x < 0.69) { story.push('preview pick'); later(m.setPreviewSourceVolume(-30)) }
      else if (x < 0.73) {
        story.push('program softer')
        nudging++
        later(m.nudgeProgramSofter().finally(() => nudging--))
      } else if (!running) {
        running = true
        m.transitionTargetDB = TARGET
        m.transitionVisualDelaySecs = 0.02 + rand() * 0.08
        story.push('transition')
        const own = pair = { from: fake.program, to: fake.preview, handed: new Set(), putBack: [], levels: Object.fromEntries(names.map((name) => [name, fake.inputs[name].volumeDb])) }
        later(m.transition().then((result) => result && !result.ignored ? result.failure : null)
          .then((notice) => { if (!/^Transition stopped/.test(notice)) lowered.push(...own.putBack) })
          .finally(() => { pair = null; running = false }))
      }
      await sleep(rand() * 40)
    }
    await Promise.all(out)
    await sleep(300)
    calm = true
    await sleep(300)
    fake.emit('SceneTransitionEnded', {})
    await sleep(100)
    show('preview', pick(scenes.filter((scene) => scene !== fake.preview)))
    let count = -1
    fake.log.length = 0
    while (count !== fake.log.length) {
      count = fake.log.length
      await sleep(150)
    }
    const after = `with ${fake.program} on program after ${story.join(', ')}`
    const onAir = inScene(fake.program)
    const silent = fake.inputs[onAir[0]].volumeDb > OFF ? [] : [`${onAir[0]} is silent ${after}`]
    const up = names.filter((name) => !onAir.includes(name) && fake.inputs[name].volumeDb > OFF)
      .map((name) => `${name} at ${fake.inputs[name].volumeDb} ${after}`)
    return { lowered, silent, up }
  } finally {
    m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('#62 busy runs: the source on air is not lowered and stays audible, everything else ends at -inf', { timeout: 300_000 }, async (t) => {
  t.mock.method(console, 'log', () => {})
  const results = await Promise.all(Array.from({ length: BUSY_RUNS }, (_, seed) => busyRun(seed + 1)))
  for (const kind of ['lowered', 'silent', 'up']) {
    assert.deepEqual(results.flatMap((r, i) => r[kind].map((line) => `seed ${i + 1}: ${line}`)), [], kind)
  }
})

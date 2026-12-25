// #62, random runs against a fake that keeps OBS's order. GetCurrentProgramScene names the new scene from the start
// of a transition; the events come at its end: SceneTransitionEnded, the preview if OBS swaps the scenes, the
// program. A request reaches OBS after a delay, so a write can take effect after the scene has changed, and answers
// and events reach the bot in one stream.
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
const RUNS = Number(process.env.FADER_RUNS ?? 40)
const FIRST = Number(process.env.FADER_SEED ?? 1)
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
  const swaps = seed % 2 === 0
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fader-order-'))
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
  const story = []
  const lowered = []
  let calm = false

  // One stream to the bot, in order.
  const stream = []
  let last = 0
  const deliver = (work) => {
    stream.push(work)
    last = Math.max(last, performance.now() + rand() * 5)
    setTimeout(() => stream.shift()(), last - performance.now())
  }
  const event = (type, data = {}) => deliver(() => fake.emit(type, data))
  fake.on('obsEvent', (type, data) => { if (type === 'InputVolumeChanged') event(type, data) })

  let moving = null // the running transition of OBS
  const hands = new Map() // source name -> hand moves the bot has not been told of yet
  let settled = 0 // when the program last changed on the bot's side of the stream
  const change = (to, ms) => {
    if (to === fake.program) return
    const own = moving = {}
    const from = fake.program
    event('SceneTransitionStarted')
    fake.program = to
    settled = Infinity
    setTimeout(() => {
      if (own !== moving) return // interrupted: OBS sends no end for it
      moving = null
      event('SceneTransitionEnded')
      if (swaps && fake.preview === to) {
        fake.preview = from
        event('CurrentPreviewSceneChanged', { sceneName: from })
      }
      event('CurrentProgramSceneChanged', { sceneName: to })
      deliver(() => { if (!moving) settled = performance.now() })
    }, ms)
  }

  let pair = null // the scenes of the bot's Transition, while one runs
  const call = fake.call.bind(fake)
  fake.call = async (request, data = {}) => {
    if (request === 'SetInputVolume') {
      const name = data.inputName
      const dB = data.inputVolumeMul === 0 ? OFF : data.inputVolumeDb
      // The bot knows the program, and a level set by hand, once the event is in. The outgoing source of the bot's own pair goes down.
      const known = performance.now() > settled && !hands.get(name)
      const fade = pair && !inScene(pair.to).includes(name) && inScene(pair.from)[0] === name &&
        (fake.program === pair.to || !pair.left)
      // A stopped Transition takes a source back to where it was at the press.
      const putBack = pair && Math.abs(dB - pair.levels[name]) < 0.1
      if (known && !fade && !putBack && dB < fake.inputs[name].volumeDb && inScene(fake.program).includes(name)) {
        lowered.push(`${name} to ${dB} with ${fake.program} on program after ${story.join(', ')}`)
      }
    }
    await sleep(rand() * 6)
    let answer, error
    if (!calm && rand() < 0.03) error = Object.assign(new Error('500 synthetic'), { code: 500 })
    else if (request === 'TriggerStudioModeTransition') {
      if (pair) pair.left = true
      change(fake.preview, 20)
      answer = {}
    } else if (request === 'GetCurrentSceneTransitionCursor') answer = { transitionCursor: moving ? 0.5 : 1 }
    else {
      try {
        answer = await call(request, data)
      } catch (err) {
        error = err
      }
    }
    return new Promise((resolve, reject) => deliver(() => error ? reject(error) : resolve(answer)))
  }

  const conf = { blur_state_file: path.join(dir, 'blur.json'), transition_advance_enabled: false, tt_transition_direction: 'none' }
  const m = new ObsManager({ get: (key) => conf[key] }, null,
    { client: fake, autoConnect: false, rtmpRetryMs: 30, reconnectIntervalMs: 3600_000 })
  m.isConnected = true
  const preview = (scene) => {
    if (scene === fake.preview) return
    story.push(`preview ${scene}`)
    fake.preview = scene
    event('CurrentPreviewSceneChanged', { sceneName: scene })
  }
  try {
    calm = true
    await m.connectNow()
    calm = false
    m.transitionCrossfadeDurationSecs = 0.1
    m.transitionVisualDelaySecs = 0.02
    for (let step = 0; step < STEPS; step++) {
      const x = rand()
      if (x < 0.35) preview(pick(scenes))
      else if (x < 0.6) {
        const [to, ms] = [pick(scenes), rand() < 0.5 ? 0 : 40]
        story.push(`${ms ? 'fade' : 'cut'} ${to}`)
        change(to, ms)
      } else if (x < 0.75) {
        const [name, dB] = [pick(names), -Math.round(rand() * 40)]
        story.push(`hand ${name} ${dB}`)
        fake.inputs[name].volumeDb = dB
        hands.set(name, (hands.get(name) ?? 0) + 1)
        event('InputVolumeChanged', { inputName: name, inputVolumeDb: dB })
        deliver(() => hands.set(name, hands.get(name) - 1))
      } else {
        m.transitionTargetDB = TARGET
        story.push('transition')
        pair = { from: fake.program, to: fake.preview,
          levels: Object.fromEntries(names.map((name) => [name, fake.inputs[name].volumeDb])) }
        const result = await m.transition()
        if (result && !result.ignored) await result.failure
        pair = null
      }
      await sleep(rand() * 60)
    }
    // The last changes with nothing refused.
    calm = true
    await sleep(250)
    const next = pick(scenes.filter((scene) => scene !== fake.program))
    story.push(`last cut ${next}`)
    change(next, 0)
    await sleep(rand() * 20)
    preview(pick(scenes))
    let count = -1
    while (count !== fake.log.length) {
      count = fake.log.length
      await sleep(150)
    }
    const program = inScene(fake.program)
    const wrong = names.filter((name) => program.includes(name)
      ? name === program[0] && fake.inputs[name].volumeDb <= OFF
      : fake.inputs[name].volumeDb > OFF)
      .map((name) => `${name} at ${fake.inputs[name].volumeDb} with ${fake.program} on program after ${story.join(', ')}`)
    return { lowered, wrong }
  } finally {
    m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('#62 random runs in the order of OBS: Program is never lowered and is heard, everything else ends at -inf', { timeout: 300_000 }, async (t) => {
  t.mock.method(console, 'log', () => {})
  const results = await Promise.all(Array.from({ length: RUNS }, (_, i) => run(FIRST + i)))
  assert.deepEqual(results.flatMap((r, i) => r.lowered.map((line) => `seed ${FIRST + i}: ${line}`)), [])
  assert.deepEqual(results.flatMap((r, i) => r.wrong.map((line) => `seed ${FIRST + i}: ${line}`)), [])
})

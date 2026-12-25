// A mute stays on through the bot's Transition: before, during and after it no fader of the pair comes up, and one
// press then brings the sound back. The fake gives the scene events in OBS's order; every case runs on mocked time.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')

const OFF = -100
const TARGET = -12.5
const PAIR = ['RTMP 1', 'RTMP 2']
const WAIT_MS = 60000

async function studio(t, { studioTransition = { ms: 300 }, latencyMs = 10 } = {}) {
  t.mock.method(console, 'log', () => {})
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mute-transition-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json'), 'obs:defaultTargetDb': TARGET }
  const fake = new FakeObs()
  fake.studioTransition = studioTransition
  fake.scenes['Scene C'] = [SRC('REC 1')]
  fake.inputs['RTMP 2'].volumeDb = OFF
  fake.inputs['REC 1'].volumeDb = OFF
  fake.on('obsEvent', (type, data) => { if (type === 'InputVolumeChanged') fake.emit(type, data) })
  const lag = () => new Promise((resolve) => setTimeout(resolve, latencyMs / 2))
  const s = { fake, m: null, muted: false, heard: [], unconfirmed: [] }
  let bot = 0
  // A person has muted: from here nothing may be heard and the box may not doubt it.
  const look = () => {
    if (!s.muted) return
    for (const name of [...PAIR, 'REC 1']) {
      if (fake.inputs[name].volumeDb > OFF) s.heard.push(`${name} at ${fake.inputs[name].volumeDb}, ${Date.now() - s.muted} ms after the press`)
    }
    if (!s.m.muteOn) s.heard.push('mute is off')
    if (s.m.muteUnconfirmed) s.unconfirmed.push(Date.now() - s.muted)
  }
  s.adv = async (ms) => {
    for (let done = 0; done < ms; done += 10) {
      for (let i = 0; i < 4; i++) await new Promise(setImmediate)
      look()
      t.mock.timers.tick(Math.min(10, ms - done))
    }
    for (let i = 0; i < 4; i++) await new Promise(setImmediate)
    look()
  }
  s.run = async (work) => {
    let over = false
    work.then(() => { over = true }, () => { over = true })
    while (!over) await s.adv(10)
    return work
  }
  s.boot = async () => {
    const own = ++bot
    const client = Object.create(fake, { call: { value: async (req, data) => {
      if (own !== bot) return new Promise(() => {})
      await lag()
      const answer = await fake.call(req, data)
      await lag()
      return own === bot ? answer : new Promise(() => {})
    } } })
    s.m = new ObsManager({ get: (k) => conf[k] }, null, { client, autoConnect: false, now: () => Date.now() })
    await s.run(s.m.connectNow())
  }
  s.restart = async () => {
    bot++
    fake.removeAllListeners()
    fake.on('obsEvent', (type, data) => { if (type === 'InputVolumeChanged') fake.emit(type, data) })
    s.m.close()
    const { muted } = s
    s.muted = false // the flag is not loaded yet
    await s.boot()
    s.muted = muted
  }
  s.mute = async () => {
    await s.run(s.m.toggleMute())
    s.muted = Date.now()
    look()
  }
  s.levels = () => PAIR.map((name) => fake.inputs[name].volumeDb)
  s.silent = () => {
    assert.deepEqual(s.heard.slice(0, 3), [])
    assert.deepEqual(s.unconfirmed.slice(0, 3), [], 'the box never says NOT CONFIRMED')
    assert.deepEqual([s.m.muteOn, s.m.muteSource], [true, 'manual'])
  }
  // One press brings back what is on air, and nothing else.
  s.unmute = async (levels) => {
    s.muted = false
    await s.run(s.m.toggleMute())
    await s.adv(1000)
    assert.deepEqual([s.m.muteOn, s.m.muteUnconfirmed, ...s.levels()], [false, false, ...levels])
  }
  t.after(() => {
    s.m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await s.boot()
  s.m.transitionTargetDB = TARGET
  await s.adv(1000)
  return s
}

const KINDS = {
  Fade: { ms: 300 },
  'Fade, scenes not swapped': { ms: 300, swap: false },
  'Fade, program told first': { ms: 300, programFirst: true },
  Cut: { ms: 0 },
  Stinger: { ms: 3000 },
  'a Stinger that outlasts the crossfade': { ms: 8000 },
}
const PRESSES = { 'before the Transition': null, 'at 3 s': 3000, 'after the picture changed': 6000, 'in the last half second': 9700, 'just after the end': 10100 }

for (const [kind, studioTransition] of Object.entries(KINDS)) {
  for (const [when, at] of Object.entries(PRESSES)) {
    test(`${kind}, Mute ${when}: silent for a minute after the end, one press brings the sound back`, async (t) => {
      const s = await studio(t, { studioTransition })
      if (at === null) await s.mute()
      const { failure } = await s.run(s.m.transition())
      if (at !== null) {
        await s.adv(at)
        await s.mute()
      }
      assert.equal(await s.run(failure), null)
      await s.adv(WAIT_MS)
      s.silent()
      assert.equal(s.fake.program, 'Scene B')
      await s.unmute([OFF, TARGET])
    })
  }
}

const STOPS = {
  'another scene picked in preview': [(s) => s.fake.call('SetCurrentPreviewScene', { sceneName: 'Scene C' })
    .then(() => s.fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene C' })), 'Scene A', [-6, OFF]],
  'a third scene put on program': [(s) => s.fake.startTransition('Scene C'), 'Scene C', [OFF, OFF]],
}
for (const [what, [stop, program, levels]] of Object.entries(STOPS)) {
  for (const ms of [300, 3000]) {
    test(`Mute at 3 s, then stopped by ${what} (${ms} ms): silent until the next press`, async (t) => {
      const s = await studio(t, { studioTransition: { ms } })
      const { failure } = await s.run(s.m.transition())
      await s.adv(3000)
      await s.mute()
      await s.adv(1000)
      await stop(s)
      assert.match(await s.run(failure), /^Transition stopped/)
      await s.adv(WAIT_MS)
      assert.deepEqual(s.heard.slice(0, 3), [])
      assert.equal(s.m.muteUnconfirmed, false)
      assert.equal(s.fake.program, program)
      await s.unmute(levels)
      if (program === 'Scene C') assert.ok(s.fake.inputs['REC 1'].volumeDb > OFF, 'what is on air is heard')
    })
  }
}

for (const [when, at, levels] of [['before the picture changes', 4000, [-6, OFF]], ['while OBS changes the picture', 5400, [OFF, TARGET]],
  ['after it', 7000, [OFF, TARGET]]]) {
  test(`Mute at 3 s, the bot restarts ${when}: still silent, one press brings the sound back`, async (t) => {
    const s = await studio(t, { studioTransition: { ms: 1000 } })
    await s.run(s.m.transition())
    await s.adv(3000)
    await s.mute()
    await s.adv(at - 3000)
    await s.restart()
    await s.adv(WAIT_MS)
    assert.deepEqual(s.heard.slice(0, 3), [])
    assert.deepEqual([s.m.muteOn, s.m.muteUnconfirmed], [true, false])
    await s.unmute(levels)
  })
}

test('a mute carried by a Transition is still released by a later cut made in OBS', async (t) => {
  const s = await studio(t)
  await s.mute()
  await s.run((await s.run(s.m.transition())).failure)
  await s.adv(1000)
  s.silent()
  s.muted = false
  s.fake.startTransition('Scene C')
  await s.adv(2000)
  assert.equal(s.m.muteOn, false)
  assert.deepEqual(s.levels(), [OFF, OFF])
})

for (const [kind, target] of [['refused', 'Scene B'], ['unanswered', 'Scene C']]) {
  test(`a manual cut in OBS after a ${kind} Transition still releases a manual mute`, async (t) => {
    const s = await studio(t)
    let fault = true
    const orig = s.fake.call.bind(s.fake)
    s.fake.call = (req, data) => {
      if (fault && req === 'TriggerStudioModeTransition') {
        if (kind === 'refused') return Promise.reject(Object.assign(new Error('refused'), { code: 500 }))
        return new Promise(() => {})
      }
      return orig(req, data)
    }
    const { failure } = await s.run(s.m.transition())
    assert.match(await s.run(failure), /^Transition stopped/)
    fault = false
    await s.adv(25000)
    await s.mute()
    s.muted = false
    s.fake.startTransition(target)
    await s.adv(2000)
    assert.equal(s.m.muteOn, false)
    assert.equal(s.m.muteSource, 'auto')
  })
}

for (const after of [2, 10, 30, 60]) {
  test(`Mute while OBS changes the picture, the connection drops ${after} ms later: still muted after the reconnect, one press lifts it`, async (t) => {
    const s = await studio(t, { studioTransition: { ms: 1000 }, latencyMs: 40 })
    await s.run(s.m.transition())
    await s.adv(5200)
    assert.equal(s.fake.program, 'Scene B')
    s.m.toggleMute().catch(() => {})
    await s.adv(after)
    s.fake.emit('ConnectionClosed')
    // What OBS tells while the bot is away is lost.
    const { emit } = s.fake
    s.fake.emit = () => true
    await s.adv(2500)
    s.fake.emit = emit
    await s.run(s.m.connectNow())
    for (let i = 0; i < 60; i++) {
      await s.adv(1000)
      assert.deepEqual([s.m.muteOn, s.m.muteSource, ...s.levels()], [true, 'manual', OFF, OFF])
    }
    assert.equal(s.m.muteUnconfirmed, false)
    await s.unmute([OFF, TARGET])
  })
}

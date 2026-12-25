// #30: the incoming source is lowered only while the pair's program scene is known to be on air. In every other
// case nothing is lowered. One row per case of that rule and per replay from the review of PR #31.
const test = require('node:test')
const assert = require('node:assert/strict')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')

// Program RTMP 1 at -6 dB, preview RTMP 2 at -inf, target 0 dB, 10 s fade, trigger due after 5 s.
async function studio(t) {
  t.mock.method(console, 'log', () => {})
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const fake = new FakeObs()
  fake.inputs['RTMP 2'].volumeDb = -100
  fake.scenes['Scene C'] = [SRC('REC 1')] // a local file
  // A scene that shows RTMP 2 through a nested scene: its own item list does not name the source.
  fake.scenes['Scene N'] = [{ sourceName: 'Scene B', sourceType: 'OBS_SOURCE_TYPE_SCENE', inputKind: null, sceneItemId: 1, sceneItemEnabled: true }]
  const m = new ObsManager({ get: () => undefined }, null, { client: fake, autoConnect: false, now: () => Date.now() })
  m.isConnected = true
  const call = fake.call.bind(fake)
  const sent = [] // requests sent, in order
  const hooks = [] // {match, run}: the first match handles the request instead of OBS
  fake.call = (req, data = {}) => {
    sent.push([req, data])
    const i = hooks.findIndex((h) => h.match(req, data))
    return i < 0 ? call(req, data) : hooks[i].run(() => call(req, data), () => hooks.splice(i, 1))
  }
  const s = {
    m, fake, sent, t, hooks,
    advance: async (ms) => {
      for (let i = 0; i < ms; i += 10) {
        await new Promise(setImmediate)
        t.mock.timers.tick(10)
      }
      await new Promise(setImmediate)
    },
    // The change in OBS, and the event that reports it.
    program: (name) => { fake.program = name; fake.emit('CurrentProgramSceneChanged', { sceneName: name }) },
    preview: (name) => { fake.preview = name; fake.emit('CurrentPreviewSceneChanged', { sceneName: name }) },
    refuse: (match, code = 500) => hooks.push({ match, run: async () => { throw Object.assign(new Error('synthetic refusal'), { code }) } }),
    lose: (match) => hooks.push({ match, run: () => new Promise(() => {}) }),
    // Holds the first matching request back from OBS until release().
    hold: (match) => {
      const held = { reached: false }
      hooks.push({ match, run: (send, remove) => new Promise((resolve, reject) => {
        remove()
        held.reached = true
        held.release = () => send().then(resolve, reject)
      }) })
      return held
    },
    close: () => { fake.emit('ConnectionClosed'); m.close() },
    level: (name) => fake.inputs[name].volumeDb,
    writes: () => sent.filter(([r]) => r === 'SetInputVolume'),
    press: async () => {
      const result = await m.transition()
      s.settled = false
      result.failure?.then((notice) => { s.notice = notice; s.settled = true })
      return result
    },
  }
  // Real OBS reports volume changes; the fake only announces them on 'obsEvent'.
  fake.on('obsEvent', (type, data) => { if (type === 'InputVolumeChanged') fake.emit(type, data) })
  s.program('Scene A')
  s.preview('Scene B')
  await s.advance(10)
  return s
}

const trigger = (req) => req === 'TriggerStudioModeTransition'
const write = (name, db) => (req, data) => req === 'SetInputVolume' && data.inputName === name &&
  (db === undefined || data.inputVolumeDb === db)
const restoreProgram = write('RTMP 1', -6)
// The nth volume write of a source, whatever its level, once.
const nthWrite = (name, nth) => { let count = 0; return (req, data) => write(name)(req, data) && ++count === nth }
const silenceIncoming = (req, data) => req === 'SetInputVolume' && data.inputName === 'RTMP 2' && data.inputVolumeMul === 0
const triggers = (s) => s.sent.filter(([r]) => trigger(r)).length

const RESTORED = { 'RTMP 1': -6, 'RTMP 2': -100 }
const BOTH_UP = { 'RTMP 1': -6, 'RTMP 2': 0 }
const FINISHED = { 'RTMP 1': -100, 'RTMP 2': 0 }
const BOTH_OFF = { 'RTMP 1': -100, 'RTMP 2': -100 } // #62: a third scene on program shows neither
const BOTH_GONE = /RTMP 1 and RTMP 2 are not on program and go to -inf/

async function ends(s, { levels, notice, triggered }) {
  if (levels) assert.deepEqual({ 'RTMP 1': s.level('RTMP 1'), 'RTMP 2': s.level('RTMP 2') }, levels)
  if (triggered !== undefined) assert.equal(triggers(s), triggered)
  assert.equal(s.settled, true, 'the transition has ended')
  if (notice === null) assert.equal(s.notice, null)
  else assert.match(s.notice, notice)
  const before = s.writes().length
  await s.advance(12000)
  assert.equal(s.writes().length, before, 'no write after the end')
}

const rows = {
  'table 1, pair unchanged: OBS is asked for both names, then the trigger is sent': async (s) => {
    await s.press()
    await s.advance(16000)
    const names = s.sent.map(([r]) => r)
    const at = names.indexOf('TriggerStudioModeTransition')
    assert.deepEqual(names.slice(0, at).filter((r) => /GetCurrentP/.test(r)).slice(-2),
      ['GetCurrentProgramScene', 'GetCurrentPreviewScene'])
    await ends(s, { levels: FINISHED, notice: null, triggered: 1 })
  },
  'table 2, program already on the incoming scene: the crossfade finishes, no trigger': async (s) => {
    await s.press()
    await s.advance(2000)
    s.program('Scene B')
    await s.advance(15000)
    await ends(s, { levels: FINISHED, notice: /already switched/, triggered: 0 })
  },
  'table 3, only preview changed: both levels are put back': async (s) => {
    await s.press()
    await s.advance(2000)
    s.preview('Scene C')
    await s.advance(5000)
    await ends(s, { levels: RESTORED, notice: /preview scene changed.*back to what they were/, triggered: 0 })
  },
  'table 3, trigger refused: both levels are put back': async (s) => {
    s.refuse(trigger, 506)
    await s.press()
    await s.advance(7000)
    await ends(s, { levels: RESTORED, notice: /rejected the studio transition.*back to what they were/, triggered: 1 })
  },
  'table 4, program on another scene: neither source of the pair stays up (#62)': async (s) => {
    await s.press()
    await s.advance(2000)
    s.program('Scene C')
    await s.advance(5000)
    await ends(s, { levels: BOTH_OFF, notice: /program scene changed.*RTMP 1 and RTMP 2 are not on program/, triggered: 0 })
  },
  'table 4, unanswered trigger: nothing is lowered': async (s) => {
    s.lose(trigger)
    await s.press()
    await s.advance(11000)
    await ends(s, { levels: BOTH_UP, notice: /did not answer the studio transition.*both up/ })
  },
  'table 4, unanswered program read: no trigger, nothing is lowered': async (s) => {
    await s.press()
    await s.advance(2000)
    s.lose((req) => req === 'GetCurrentProgramScene')
    await s.advance(9000)
    await ends(s, { levels: BOTH_UP, notice: /both up/, triggered: 0 })
  },
  'table 4, unanswered preview read: no trigger, nothing is lowered': async (s) => {
    await s.press()
    await s.advance(2000)
    s.lose((req) => req === 'GetCurrentPreviewScene')
    await s.advance(9000)
    await ends(s, { levels: BOTH_UP, notice: /both up/, triggered: 0 })
  },
  'table 4, a fade write unanswered and preview changed: both raises, nothing lowered': async (s) => {
    s.lose(nthWrite('RTMP 1', 19)) // about 2 s into the fade
    await s.press()
    await s.advance(3000)
    s.preview('Scene C')
    await s.advance(8000)
    await ends(s, { levels: BOTH_UP, notice: /preview scene changed.*RTMP 1 and RTMP 2 are both up/, triggered: 0 })
  },
  'table 4, both raises are sent without waiting for each other, and the guard clears by 21 s': async (s) => {
    await s.press()
    await s.advance(2000)
    s.lose((req) => req === 'GetCurrentProgramScene')
    s.lose((req, data) => restoreProgram(req, data))
    await s.advance(8100)
    assert.equal(s.level('RTMP 2'), 0, 'the incoming raise did not wait for the program raise')
    await s.advance(11000)
    await ends(s, { notice: /did not take a level write for RTMP 1 \(no answer.*RTMP 2 is up/ })
  },
  // obs-websocket handles each request on its own pool thread: one still out can run after a later one.
  'a fade write that OBS runs late does not run after the levels are put back': async (s) => {
    s.refuse(trigger)
    const held = s.hold(nthWrite('RTMP 1', 19))
    await s.press()
    await s.advance(5500)
    assert.equal(held.reached, true)
    held.release()
    await s.advance(500)
    await ends(s, { levels: RESTORED, notice: /back to what they were/ })
  },
  'table 4, a raise answered late: the next press writes after it': async (s) => {
    s.refuse(trigger)
    let answer
    s.hooks.push({ match: restoreProgram, run: async (send, remove) => {
      remove()
      const reply = await send() // OBS runs it in order; only the answer is late
      await new Promise((resolve) => { answer = resolve })
      return reply
    } })
    await s.press()
    await s.advance(12000)
    assert.equal(s.settled, true)
    assert.equal((await s.press()).ignored, false)
    await s.advance(1000)
    answer()
    await s.advance(16000)
    assert.equal(s.level('RTMP 1'), -6, 'the second stop put the level back after its own fade')
  },

  'end look, a normal crossfade: one more read and no more writes': async (s) => {
    await s.press()
    await s.advance(16000)
    const names = s.sent.map(([r]) => r)
    const after = names.slice(names.indexOf('TriggerStudioModeTransition') + 1)
    assert.equal(after.filter((r) => r === 'GetCurrentProgramScene').length, 1)
    const look = after.indexOf('GetCurrentProgramScene')
    assert.ok(look > after.lastIndexOf('SetInputVolume'), 'the look follows the last fade write')
    await ends(s, { levels: FINISHED, notice: null, triggered: 1 })
  },
  'end look, program and preview were the same scene: no look': async (s) => {
    s.preview('Scene A')
    await s.advance(10)
    await s.press()
    await s.advance(16000)
    const names = s.sent.map(([r]) => r)
    assert.deepEqual(names.slice(names.indexOf('TriggerStudioModeTransition') + 1).filter((r) => r === 'GetCurrentProgramScene'), [])
  },
  ...Object.fromEntries([['refused', 'refuse'], ['unanswered', 'lose']].map(([how, act]) =>
    [`end look, the program read is ${how}: nothing is lowered, both are raised`, async (s) => {
      await s.press()
      await s.advance(6000)
      s[act]((req) => req === 'GetCurrentProgramScene')
      await s.advance(11000)
      await ends(s, { levels: BOTH_UP, notice: /could not ask OBS which scene is on program.*both up/, triggered: 1 })
    }])),
  'round 2 finding 1, a stale takeover answer after a cut back: the scene on air is up': async (s) => {
    await s.press()
    await s.advance(2000)
    s.program('Scene B')
    let answer
    s.hooks.push({ match: (req) => req === 'GetCurrentPreviewScene', run: async (send, remove) => {
      remove()
      await new Promise((resolve) => { answer = resolve })
      return send()
    } })
    await s.advance(3100)
    s.program('Scene A') // after OBS answered the program read, before the preview reply
    answer()
    await s.advance(12000)
    await ends(s, { levels: BOTH_UP, notice: /not on the incoming scene.*both up/, triggered: 0 })
  },
  'round 2 finding 4, the trigger lands elsewhere as the fades end, its event after the reply': async (s) => {
    s.m.transitionCrossfadeDurationSecs = 12
    const read = s.hold((req) => req === 'GetCurrentPreviewScene')
    const sent = s.hold(trigger)
    await s.press()
    await s.advance(8000)
    await read.release()
    await s.advance(3000)
    s.fake.preview = 'Scene C' // edited after the trigger was sent
    await sent.release()
    await s.advance(100)
    s.program('Scene C')
    await s.advance(100)
    await ends(s, { levels: BOTH_OFF, notice: BOTH_GONE, triggered: 1 })
  },
  'finding 1, the trigger reaches OBS after the time limit: the incoming source stays up': async (s) => {
    const held = s.hold(trigger)
    await s.press()
    await s.advance(11000)
    await held.release()
    assert.equal(s.fake.program, 'Scene B')
    await ends(s, { levels: BOTH_UP, notice: /may or may not switch/ })
  },
  'finding 1, the scene is confirmed after the time limit': async (s) => {
    s.lose(trigger)
    await s.press()
    await s.advance(11000)
    s.program('Scene B')
    await s.advance(100)
    await ends(s, { levels: BOTH_UP, notice: /may or may not switch/ })
  },
  'finding 2, OBS takes the incoming scene while the program level is put back': async (s) => {
    s.refuse(trigger)
    const held = s.hold(restoreProgram)
    await s.press()
    await s.advance(7000)
    s.program('Scene B')
    held.release()
    await s.advance(100)
    assert.equal(s.writes().filter(([r, d]) => silenceIncoming(r, d)).length, 0, 'the incoming source was never lowered')
    await ends(s, { levels: BOTH_UP, notice: /both up/ })
  },
  'finding 2, OBS takes the incoming scene while the incoming level is put back': async (s) => {
    s.refuse(trigger)
    const held = s.hold(silenceIncoming)
    await s.press()
    await s.advance(7000)
    assert.equal(held.reached, true)
    s.program('Scene B')
    held.release()
    await s.advance(100)
    await ends(s, { levels: BOTH_UP, notice: /both up/ })
  },
  'finding 2, a scene that nests the incoming one takes over while the levels are put back': async (s) => {
    s.refuse(trigger)
    const held = s.hold(silenceIncoming)
    await s.press()
    await s.advance(7000)
    s.program('Scene N')
    held.release()
    await s.advance(100)
    await ends(s, { levels: { 'RTMP 1': -100, 'RTMP 2': 0 }, notice: /RTMP 1 is not on program/ })
  },
  'finding 3, OBS stops answering from the play request on: nothing lowered, the guard is free at 21 s': async (s) => {
    s.preview('Scene C')
    await s.advance(10)
    s.lose((req) => req !== 'GetSceneList') // the check before the press is answered
    const pressed = s.press() // waits on the play request
    await s.advance(6000)
    s.preview('Scene B')
    await s.advance(15000)
    await pressed
    await s.advance(0)
    assert.equal(s.settled, true)
    assert.equal(s.writes().filter(([, d]) => d.inputName === 'REC 1' && d.inputVolumeMul === 0).length, 0)
    assert.match(s.notice, /did not take a level write for RTMP 1 .* and REC 1 /)
  },
  'finding 3, refused trigger, then no reply for the program: the incoming source is raised, not lowered': async (s) => {
    s.refuse(trigger)
    s.lose((req, data) => restoreProgram(req, data))
    await s.press()
    await s.advance(16000)
    assert.equal(s.writes().filter(([r, d]) => silenceIncoming(r, d)).length, 0)
    assert.equal(s.writes().filter(([r, d]) => restoreProgram(r, d)).length, 1)
    await ends(s, { levels: { 'RTMP 1': s.level('RTMP 1'), 'RTMP 2': 0 }, notice: /level write for RTMP 1 \(no answer.*RTMP 2 is up/ })
  },
  'finding 3, the program keeps moving: the guard is free at 16 s': async (s) => {
    await s.press()
    await s.advance(2000)
    s.program('Scene C')
    await s.advance(2000)
    s.lose((req) => req === 'GetSceneItemList')
    for (let i = 0; i < 6; i++) {
      s.program(i % 2 ? 'Scene C' : 'Scene N')
      await s.advance(2000)
    }
    assert.equal(s.settled, true)
  },
  'finding 4, connection lost before the trigger is due': async (s) => {
    await s.press()
    await s.advance(2000)
    s.close()
    await s.advance(100)
    await ends(s, { notice: /connection to OBS closed.*partway/, triggered: 0 })
  },
  'finding 4, connection lost while the trigger is unanswered': async (s) => {
    s.lose(trigger)
    await s.press()
    await s.advance(7000)
    s.close()
    await s.advance(100)
    await ends(s, { notice: /connection to OBS closed.*partway/ })
  },
  'finding 4, connection lost while the program level is put back': async (s) => {
    s.refuse(trigger)
    s.lose(restoreProgram)
    await s.press()
    await s.advance(7000)
    const reads = s.sent.length
    s.close()
    await s.advance(100)
    assert.equal(s.sent.length, reads, 'nothing is sent after the close')
    await ends(s, { notice: /connection to OBS closed.*partway/ })
  },
  'finding 4, connection lost while the incoming level is put back': async (s) => {
    s.refuse(trigger)
    s.lose(silenceIncoming)
    await s.press()
    await s.advance(7000)
    const reads = s.sent.length
    s.close()
    await s.advance(100)
    assert.equal(s.sent.length, reads, 'nothing is sent after the close')
    await ends(s, { notice: /connection to OBS closed.*partway/ })
  },
  'finding 5, the end event before the program event: name and sources change together': async (s) => {
    s.fake.program = 'Scene C'
    s.fake.emit('SceneTransitionEnded', {})
    await s.advance(100)
    assert.equal(s.m.programSceneName, 'Scene C')
    assert.deepEqual(s.m.programSources.map((x) => x.sourceName), ['REC 1'])
  },
  'finding 5, a preview event held across the due time': async (s) => {
    await s.press()
    await s.advance(2000)
    s.fake.preview = 'Scene C' // no event yet
    await s.advance(5000)
    await ends(s, { levels: RESTORED, notice: /preview scene changed/, triggered: 0 })
  },
  'finding 5, OBS switches to another scene than the one triggered': async (s) => {
    const held = s.hold(trigger)
    await s.press()
    await s.advance(6000)
    s.fake.preview = 'Scene C'
    await held.release()
    s.program('Scene C')
    await s.advance(6000)
    await ends(s, { levels: BOTH_OFF, notice: BOTH_GONE, triggered: 1 })
  },
}

for (const [name, row] of Object.entries(rows)) {
  test(`#30 ${name}`, async (t) => row(await studio(t)))
}

// The amendment's replays, on real timers: the fade and the request limit both end before the visual delay does, so
// a lost first fade step gets the program's -inf write out just before the trigger is due. The mocked clock does not order these.
for (const [name, { lost, preview, fadeSecs, delaySecs = 0.5, refused }] of Object.entries({
  'a lost first fade step, trigger refused': { lost: nthWrite('RTMP 1', 1), preview: -12, fadeSecs: 0.5, delaySecs: 1, refused: true },
  'a lost first fade step, preview changed': { lost: nthWrite('RTMP 1', 1), preview: -12, fadeSecs: 0.5, delaySecs: 1 },
  'the program fade complete, a preview write unanswered, trigger refused': { lost: nthWrite('RTMP 2', 2), preview: -100, fadeSecs: 0.3, delaySecs: 1.5, refused: true },
})) {
  test(`#30 row 5 replay: ${name}: the scene on air is not left silent`, async (t) => {
    t.mock.method(console, 'log', () => {})
    const fake = new FakeObs()
    fake.inputs['RTMP 2'].volumeDb = preview
    const m = new ObsManager({ get: () => undefined }, null, { client: fake, autoConnect: false, requestTimeoutMs: 500 })
    m.isConnected = true
    fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene A' })
    fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene B' })
    await new Promise((resolve) => setTimeout(resolve, 50))
    m.transitionVisualDelaySecs = delaySecs
    m.transitionCrossfadeDurationSecs = fadeSecs
    const call = fake.call.bind(fake)
    let silenced = false
    fake.call = (req, data) => {
      if (req === 'SetInputVolume' && data.inputName === 'RTMP 1' && data.inputVolumeMul === 0) silenced = true
      if (lost(req, data)) return new Promise(() => {})
      if (refused && trigger(req)) return Promise.reject(Object.assign(new Error('synthetic refusal'), { code: 506 }))
      return call(req, data)
    }
    const { failure } = await m.transition()
    if (!refused) setTimeout(() => { fake.preview = 'Scene C'; fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene C' }) }, 200)
    const notice = await failure
    assert.equal(silenced, true, 'the -inf write went out before the stop')
    assert.equal(fake.program, 'Scene A')
    assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
    assert.equal(fake.inputs['RTMP 2'].volumeDb, preview === -100 ? 0 : preview)
    assert.match(notice, /RTMP 1 and RTMP 2 are both up/)
  })
}

// #29: a volume or mute event that arrives while a scene is being read.
const muteRead = (name) => (req, data) => req === 'GetInputMute' && data.inputName === name
const fader = (s, name, db) => s.fake.call('SetInputVolume', { inputName: name, inputVolumeDb: db })
const mute = (s, name) => s.fake.call('SetInputMute', { inputName: name, inputMuted: true })
const levelReads = (s, name) => s.sent.filter(([req, data]) =>
  (req === 'GetInputVolume' || req === 'GetInputMute') && data.inputName === name).length

async function reading(t) {
  const s = await studio(t)
  // Real OBS reports mute changes too.
  s.fake.on('obsEvent', (type, data) => { if (type === 'InputMuteStateChanged') s.fake.emit(type, data) })
  s.fake.inputs['RTMP 2'].volumeDb = -12
  // Starts a preview read and holds it after its volume answer.
  s.heldRead = async () => {
    const held = s.hold(muteRead('RTMP 2'))
    s.preview('Scene B')
    await s.advance(10)
    assert.equal(held.reached, true)
    return held
  }
  return s
}

test('a fader change during the scene read: Transition raises the incoming source before the outgoing one is silent', async (t) => {
  const s = await reading(t)
  t.after(s.close)
  const held = await s.heldRead()
  await fader(s, 'RTMP 2', -100)
  held.release()
  await s.advance(10)
  assert.equal(s.m.previewSources[0].dB, -100)

  s.sent.length = 0
  await s.press()
  await s.advance(16000)
  const writes = s.writes().map(([, d]) => [d.inputName, d.inputVolumeMul === 0 ? 'silent' : d.inputVolumeDb])
  const up = writes.findIndex(([name, db]) => name === 'RTMP 2' && db === 0)
  const out = writes.findIndex(([name, db]) => name === 'RTMP 1' && db === 'silent')
  assert.ok(up >= 0 && up < out, JSON.stringify(writes))
  await ends(s, { levels: FINISHED, notice: null, triggered: 1 })
})

test('a mute event during the scene read: the source is published muted, and Transition clears it', async (t) => {
  const s = await reading(t)
  t.after(s.close)
  // Held before the settings read, so the mute answer is already in.
  const held = s.hold((req, data) => req === 'GetInputSettings' && data.inputName === 'RTMP 2')
  s.preview('Scene B')
  await s.advance(10)
  await mute(s, 'RTMP 2')
  held.release()
  await s.advance(10)
  assert.equal(s.m.previewSources[0].muted, true)
  assert.match(s.m.previewSources[0].status, /OBS mute on/)

  await s.press()
  await s.advance(16000)
  assert.equal(s.fake.inputs['RTMP 2'].muted, false)
  await ends(s, { levels: { 'RTMP 1': -100, 'RTMP 2': -12 }, notice: null, triggered: 1 })
})

test('a fader change during the program scene read is published', async (t) => {
  const s = await reading(t)
  t.after(s.close)
  const held = s.hold(muteRead('RTMP 1'))
  s.program('Scene A')
  await s.advance(10)
  await fader(s, 'RTMP 1', -30)
  held.release()
  await s.advance(10)
  assert.equal(s.m.programSources[0].dB, -30)
})

for (const order of [['older', 'newer'], ['newer', 'older']]) {
  test(`a read overtaken by a newer one, ${order[0]} answered first: the newer read has the later fader and mute`, async (t) => {
    const s = await reading(t)
    t.after(s.close)
    s.sent.length = 0
    const held = { older: await s.heldRead(), newer: await s.heldRead() }
    await fader(s, 'RTMP 2', -40)
    await mute(s, 'RTMP 2')
    for (const which of order) {
      held[which].release()
      await s.advance(10)
    }
    assert.equal(s.m.previewSources[0].dB, -40)
    assert.equal(s.m.previewSources[0].muted, true)
    assert.equal(s.m.transitionTargetDB, -40)
    assert.equal(levelReads(s, 'RTMP 2'), 4, 'one volume and one mute request per read')
  })
}

test('two items on one input: both get the newest fader value, and Transition raises it', async (t) => {
  const s = await reading(t)
  t.after(s.close)
  s.fake.scenes['Scene B'] = [SRC('RTMP 2'), { ...SRC('RTMP 2'), sceneItemId: 2 }]
  const first = await s.heldRead()
  const second = s.hold(muteRead('RTMP 2'))
  await fader(s, 'RTMP 2', -20)
  first.release()
  await s.advance(10)
  assert.equal(second.reached, true)
  await fader(s, 'RTMP 2', -100)
  second.release()
  await s.advance(10)
  assert.deepEqual(s.m.previewSources.map((source) => source.dB), [-100, -100])

  await s.press()
  await s.advance(16000)
  await ends(s, { levels: FINISHED, notice: null, triggered: 1 })
})

test("the bot's own fade during a scene read adds no request, and its newest level is published", async (t) => {
  const s = await reading(t)
  t.after(s.close)
  await s.press()
  await s.advance(1000)
  s.sent.length = 0
  const held = s.hold(muteRead('RTMP 1'))
  s.program('Scene A')
  await s.advance(1000)
  assert.ok(s.writes().filter(([, d]) => d.inputName === 'RTMP 1').length > 1, 'the fade went on during the read')
  held.release()
  await new Promise(setImmediate)
  assert.equal(levelReads(s, 'RTMP 1'), 2)
  assert.equal(s.m.programSources[0].dB, s.level('RTMP 1'))
  await s.advance(15000)
  await ends(s, { levels: FINISHED, notice: null, triggered: 1 })
})

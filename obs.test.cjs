const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')
const { CommandManager } = require('./commands.cjs')

function setup(cfg = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blur-test-'))
  const stateFile = path.join(dir, 'state.json')
  const conf = { blur_state_file: stateFile, ...cfg }
  const fake = new FakeObs()
  const m = new ObsManager({ get: k => conf[k] }, null, { client: fake, autoConnect: false })
  m.isConnected = true
  m.programSceneName = 'Scene A'
  return { m, fake, stateFile }
}

test('setBlur(true) enables the filter only on the program scene media sources', async () => {
  const { m, fake } = setup()
  const r = await m.setBlur(true)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false })
  assert.equal(m.blurOn, true)
  assert.deepEqual(r.missing, [])
})

test('setBlur(true) also enables the filter on a hidden media source in the program scene', async () => {
  const { m, fake } = setup()
  fake.scenes['Scene A'].push({ ...SRC('REC 1'), sceneItemId: 2, sceneItemEnabled: false })
  await m.setBlur(true)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': true })
})

test('setBlur(false) disables the filter on all sources', async () => {
  const { m, fake } = setup()
  fake.filters['RTMP 2'].Blur = true
  await m.setBlur(true)
  await m.setBlur(false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
  assert.equal(m.blurOn, false)
})

test('two presses while a switch is in flight give one switch', async () => {
  const { m, fake } = setup()
  fake.delayMs = 5
  await Promise.all([m.toggleBlur(), m.toggleBlur()])
  assert.equal(fake.count('SetSourceFilterEnabled'), 3) // one pass over 3 sources
  assert.equal(m.blurOn, true)
})

test('source list is read at each call; a source added mid-show is switched', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  fake.scenes['RTMP All'].push(SRC('RTMP 3'))
  fake.filters['RTMP 3'] = { Blur: true }
  await m.setBlur(false)
  assert.equal(fake.filters['RTMP 3'].Blur, false)
})

test('a source without the filter is named, not skipped silently', async () => {
  const { m, fake } = setup()
  delete fake.filters['REC 1']
  const r = await m.setBlur(true)
  assert.deepEqual(r.missing, ['REC 1'])
  assert.equal(fake.filters['RTMP 1'].Blur, true)
})

test('transition to another scene moves a button blur only after the transition-ended event', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  // transition in progress: the program scene event fires, but no blur change yet
  fake.program = 'Scene B'
  fake.emit('SceneTransitionStarted', { transitionName: 'Fade' })
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(m.blurOn, true)
  assert.equal(fake.enabled()['RTMP 1'], true)
  fake.emit('SceneTransitionEnded', { transitionName: 'Fade' })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(m.blurSource, 'button')
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': true, 'REC 1': false })
})

test('transition ending on the same scene keeps blur', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  fake.emit('SceneTransitionEnded', { transitionName: 'Fade' })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(m.blurOn, true)
})

test('state file: a saved button blur is restored, also one an older version saved', async () => {
  const a = setup()
  await a.m.setBlur(true)
  const saved = JSON.parse(fs.readFileSync(a.stateFile, 'utf8'))
  assert.deepEqual(saved, { on: true, scene: 'Scene A', source: 'button' })

  // restart with saved on, same scene -> on
  const b = setup()
  fs.writeFileSync(b.stateFile, JSON.stringify(saved))
  b.fake.filters['RTMP 2'].Blur = true // stray filter from a crash
  await b.m.setBlur(false) // sanity: press path works
  fs.writeFileSync(b.stateFile, JSON.stringify(saved))
  await b.m.reconcileBlur()
  assert.deepEqual(b.fake.enabled(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false })

  // saved by an older version, for another scene -> the button's, on the scene now in program
  const c = setup()
  fs.writeFileSync(c.stateFile, JSON.stringify({ on: true, scene: 'Scene B' }))
  c.fake.filters['RTMP 2'].Blur = true
  await c.m.reconcileBlur()
  assert.deepEqual(c.fake.enabled(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false })
})

test('two presses while an OFF switch is in flight give one switch (stay off)', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  fake.delayMs = 5
  const before = fake.count('SetSourceFilterEnabled')
  // second press lands mid-switch, after the source list came back
  const second = new Promise(r => setTimeout(r, 7)).then(() => m.toggleBlur())
  await Promise.all([m.toggleBlur(), second])
  assert.equal(fake.count('SetSourceFilterEnabled') - before, 3) // one pass over 3 sources
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('a press after an ON switch completes toggles back off', async () => {
  const { m, fake } = setup()
  await m.toggleBlur()
  await m.toggleBlur()
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('OFF with a failing source list rejects, stays on, and can be retried', async () => {
  const { m, fake, stateFile } = setup()
  await m.setBlur(true)
  fake.failIf = (req, d) => req === 'GetSceneItemList' && d.sceneName === 'RTMP All'
  await assert.rejects(m.setBlur(false))
  assert.equal(m.blurOn, true)
  assert.equal(fake.enabled()['RTMP 1'], true)
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).on, true)
  fake.failIf = null
  await m.toggleBlur()
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('transition-ended with a failing source list does not claim blur is off', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  fake.program = 'Scene B'
  fake.failIf = (req, d) => req === 'GetSceneItemList' && d.sceneName === 'RTMP All'
  fake.emit('SceneTransitionEnded', {})
  await new Promise(r => setTimeout(r, 20))
  assert.equal(m.blurOn, true)
  assert.equal(fake.enabled()['RTMP 1'], true)
})

test('ON failing part-way rolls back: nothing left enabled, not reported on', async () => {
  const { m, fake, stateFile } = setup()
  fake.scenes['Scene A'].push(SRC('RTMP 2'), SRC('REC 1'))
  fake.failIf = (req, d) => req === 'SetSourceFilterEnabled' && d.sourceName === 'REC 1' && d.filterEnabled
  await assert.rejects(m.setBlur(true))
  fake.failIf = null
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).on, false)
})

test('reconcile on connect with a failing source list rejects instead of reporting off', async () => {
  const { m, fake } = setup()
  fake.filters['RTMP 1'].Blur = true
  fake.failIf = (req, d) => req === 'GetSceneItemList' && d.sceneName === 'RTMP All'
  await assert.rejects(m.reconcileBlur())
  assert.equal(fake.enabled()['RTMP 1'], true)
})

test('two presses while an ON switch is in flight (second lands mid-switch) give one switch', async () => {
  const { m, fake } = setup()
  fake.delayMs = 5
  const second = new Promise(r => setTimeout(r, 7)).then(() => m.toggleBlur())
  await Promise.all([m.toggleBlur(), second])
  assert.equal(fake.count('SetSourceFilterEnabled'), 3)
  assert.equal(m.blurOn, true)
})

// #22: the old program enters preview while the crossfade is still running. Real timings (10 s fade, 5 s
// visual delay) on mocked timers.
async function advance(t, ms) {
  for (let done = 0; done < ms; done += 10) {
    await new Promise(setImmediate)
    t.mock.timers.tick(10)
  }
  await new Promise(setImmediate)
}

/** Program Scene A (RTMP 1, -6 dB), preview Scene B (RTMP 2, -inf). The fake swaps them on a transition. */
async function studio(t, { onUpdate = null, swapOnTrigger = true, requestTimeoutMs } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const fake = new FakeObs()
  fake.inputs['RTMP 2'].volumeDb = -100
  const m = new ObsManager({ get: () => undefined }, onUpdate && (() => onUpdate(m)), { client: fake, autoConnect: false, requestTimeoutMs, now: () => Date.now() })
  m.isConnected = true
  const show = (program, preview) => {
    fake.program = program
    fake.preview = preview
    fake.emit('CurrentProgramSceneChanged', { sceneName: program })
    fake.emit('CurrentPreviewSceneChanged', { sceneName: preview })
  }
  // Real OBS reports volume changes and the swapped preview; the fake only announces them on 'obsEvent'.
  fake.on('obsEvent', (type, data) => {
    if (type !== 'CurrentProgramSceneChanged') return void fake.emit(type, data)
    if (swapOnTrigger) show(fake.program, m.programSceneName)
  })
  show('Scene A', 'Scene B')
  await advance(t, 10)
  const lastWrite = (name) => fake.log.filter(([r, d]) => r === 'SetInputVolume' && d.inputName === name).at(-1)?.[1]
  return { m, fake, show, lastWrite }
}

test('#22 A to B and straight back: A fades in to 0 dB, not to the level it had mid-fade', async (t) => {
  const { m, lastWrite } = await studio(t)
  await m.transition()
  await advance(t, 5100)
  assert.equal(m.previewSceneName, 'Scene A')
  assert.ok(m.previewSources[0].dB > -80 && m.previewSources[0].dB < -6, 'the preview event arrived mid-fade')
  assert.equal(m.transitionTargetDB, 0)
  await advance(t, 8000)
  await m.transition()
  await advance(t, 13000)
  assert.deepEqual(lastWrite('RTMP 1'), { inputName: 'RTMP 1', inputVolumeDb: 0 })
})

test('#22 an operator volume set between the two transitions wins', async (t) => {
  const { m, lastWrite } = await studio(t)
  await m.transition()
  await advance(t, 13000)
  await m.setPreviewSourceVolume(-12.5)
  await m.transition()
  await advance(t, 13000)
  assert.deepEqual(lastWrite('RTMP 1'), { inputName: 'RTMP 1', inputVolumeDb: -12.5 })
})

// The guard clears once the fade has ended (about 11 s) and the transition has been triggered.
for (const [when, visualDelaySecs, eventAtMs, guardHeld] of [
  ['after the fade, before the guard clears', 12, 11500, true],
  ['after the guard has cleared', 5, 13000, false],
]) {
  test(`#22 a preview event that arrives ${when} gives 0 dB`, async (t) => {
    const { m, show, lastWrite } = await studio(t, { swapOnTrigger: false })
    m.transitionVisualDelaySecs = visualDelaySecs
    m.transitionTargetDB = -12.5
    await m.transition()
    await advance(t, eventAtMs)
    assert.deepEqual(lastWrite('RTMP 1'), { inputName: 'RTMP 1', inputVolumeMul: 0 }, 'the fade has ended')
    show('Scene B', 'Scene A')
    await advance(t, 100)
    assert.equal(m.transitionTargetDB, 0)
    assert.equal((await m.transition()).ignored, guardHeld)
  })
}

test('#22 a transition that ends while OBS is still answering for the preview gives 0 dB', async (t) => {
  const { m, fake } = await studio(t, { requestTimeoutMs: 60000 }) // an answer slower than the fade
  const call = fake.call.bind(fake)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  // The level is read mid-fade; the answer is delivered after the transition is over.
  fake.call = async (req, data) => {
    const answer = await call(req, data)
    if (req === 'GetInputMute') await gate
    return answer
  }
  await m.transition()
  await advance(t, 13000)
  release()
  await advance(t, 100)
  assert.equal(m.transitionTargetDB, 0)
  assert.equal((await m.transition()).ignored, false, 'the transition had ended')
})

test('#22 an operator volume set while OBS is still answering for the preview wins', async (t) => {
  const { m, fake } = await studio(t)
  await m.transition()
  await advance(t, 4900)
  fake.delayMs = 100
  await advance(t, 300)
  const set = m.setPreviewSourceVolume(-12.5)
  await advance(t, 1000)
  await set
  assert.equal(m.transitionTargetDB, -12.5)
})

test('#22 a preview event that arrived before a transition keeps its own source level', async (t) => {
  const { m, fake, show } = await studio(t, { swapOnTrigger: false })
  fake.scenes['Scene C'] = [SRC('REC 1')] // REC 1 is at -20 dB
  fake.delayMs = 50
  show('Scene A', 'Scene C')
  await m.transition()
  await advance(t, 1000)
  assert.equal(m.transitionTargetDB, -20)
})

test('#22 a preview event during the lift does not redirect the running fade', async (t) => {
  const { m, show, fake, lastWrite } = await studio(t, { swapOnTrigger: false })
  m.transitionTargetDB = -12.5
  fake.delayMs = 50
  const pressed = m.transition()
  await advance(t, 50) // the check before the press
  await advance(t, 50) // the play request
  await pressed
  await advance(t, 60) // the play request is done, the lift is in flight
  show('Scene A', 'Scene B')
  await advance(t, 30000)
  assert.equal(m.transitionTargetDB, 0)
  assert.deepEqual(lastWrite('RTMP 2'), { inputName: 'RTMP 2', inputVolumeDb: -12.5 })
})

test('#22 a press ignored by the running guard leaves the target alone', async (t) => {
  const { m } = await studio(t)
  await m.transition()
  await advance(t, 6000)
  await m.setPreviewSourceVolume(-12.5)
  assert.equal((await m.transition()).ignored, true)
  assert.equal(m.transitionTargetDB, -12.5)
  await advance(t, 6000)
})

test('#22 the status box is refreshed with the target the next transition will use', async (t) => {
  const shown = []
  const { m } = await studio(t, { onUpdate: (mgr) => shown.push(mgr.transitionTargetDB) })
  m.transitionTargetDB = -12.5
  await m.transition()
  await advance(t, 11000)
  assert.equal(shown.at(-1), 0)
})

// A local clip is started before the fade, so the fade begins after an await. Whatever changes in that
// window belongs to the next press.
const triggers = (fake) => fake.count('TriggerStudioModeTransition')
for (const [changed, during, check] of [
  ['the target (a preview event)', ({ show }) => show('Scene A', 'Scene C'),
    async ({ t, lastWrite }) => {
      await advance(t, 14000)
      assert.deepEqual(lastWrite('REC 1'), { inputName: 'REC 1', inputVolumeDb: -12.5 })
    }],
  // A changed pair stops the transition at the trigger (#30): only the press's own sources are written back.
  ['the preview source', ({ show }) => show('Scene A', 'Scene B'),
    async ({ t, fake, lastWrite }) => {
      await advance(t, 14000)
      assert.equal(triggers(fake), 0)
      assert.deepEqual(lastWrite('REC 1'), { inputName: 'REC 1', inputVolumeMul: 0 })
      assert.equal(lastWrite('RTMP 2'), undefined)
    }],
  ['the program source', ({ fake }) => { fake.program = 'Scene B'; fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' }) },
    async ({ t, fake, lastWrite }) => {
      await advance(t, 14000)
      assert.equal(triggers(fake), 0)
      // Program is a third scene: neither of the press's sources stays up (#62), its own comes up.
      await advance(t, 14000)
      assert.deepEqual(lastWrite('RTMP 1'), { inputName: 'RTMP 1', inputVolumeMul: 0 })
      assert.ok(!(lastWrite('REC 1')?.inputVolumeDb > -100), JSON.stringify(lastWrite('REC 1')))
      assert.deepEqual(lastWrite('RTMP 2'), { inputName: 'RTMP 2', inputVolumeDb: -12.5 }) // the third scene's own
    }],
  ['the fade time', ({ m }) => { m.transitionCrossfadeDurationSecs = 1 },
    async ({ t, lastWrite }) => {
      await advance(t, 5000)
      assert.ok(lastWrite('REC 1').inputVolumeDb < -16, 'still fading over 10 s') // -18.5 halfway; -12.5 over 1 s
      await advance(t, 9000)
    }],
  ['the visual delay', ({ m }) => { m.transitionVisualDelaySecs = 1 },
    async ({ t, fake }) => {
      await advance(t, 4000)
      assert.equal(triggers(fake), 0)
      await advance(t, 10000)
      assert.equal(triggers(fake), 1)
    }],
]) {
  test(`#22 the running transition keeps what the press saw: ${changed} changes while the clip starts`, async (t) => {
    const studioState = await studio(t, { swapOnTrigger: false })
    const { m, fake, show } = studioState
    fake.scenes['Scene C'] = [SRC('REC 1')] // a local file
    fake.inputs['REC 1'].volumeDb = -100
    show('Scene A', 'Scene C')
    await advance(t, 10)
    m.transitionTargetDB = -12.5
    const call = fake.call.bind(fake)
    let release
    const gate = new Promise((resolve) => { release = resolve })
    fake.call = async (req, data) => {
      if (req === 'TriggerMediaInputAction') await gate
      return call(req, data)
    }
    const pressed = m.transition()
    await advance(t, 1) // the check before the press is answered
    during({ t, ...studioState })
    await advance(t, 10) // the event's sources are fetched while the clip is still starting
    release()
    await pressed
    await check({ t, ...studioState })
  })
}

// #25: OBS refuses one source's volume write while the connection stays up. RTMP 1 goes out, RTMP 2 comes in.
const volumeWrites = (fake, name) => fake.log.filter(([r, d]) => r === 'SetInputVolume' && (!name || d.inputName === name)).map(([, d]) => d)

/** failIf for the 30th dB write of one source (about 2 s into the fade), and every later one when `lasting`. */
function refuse(sourceName, { lasting = false, nth = 30 } = {}) {
  let count = 0
  return (req, data) => {
    if (req !== 'SetInputVolume' || data.inputName !== sourceName || data.inputVolumeDb === undefined) return false
    count++
    return lasting ? count >= nth : count === nth
  }
}

for (const [side, refused] of [['outgoing', 'RTMP 1'], ['incoming', 'RTMP 2']]) {
  for (const lasting of [false, true]) {
    const name = `#25 a ${lasting ? 'lasting' : 'single'} refused write on the ${side} source`

    test(`${name}: the guard holds until both fades have stopped`, async (t) => {
      const { m, fake } = await studio(t)
      fake.failIf = refuse(refused, { lasting })
      const pressed = await m.transition()
      let writesAtClear = null
      pressed.failure?.then(() => { writesAtClear = volumeWrites(fake).length })
      await advance(t, 7000) // past the refusal and the visual delay, the fades still have 3 s to run
      assert.equal((await m.transition()).ignored, true)
      await advance(t, 8000)
      assert.equal(writesAtClear, volumeWrites(fake).length, 'no write after the guard cleared')
      assert.deepEqual(volumeWrites(fake, 'RTMP 1').at(-1), { inputName: 'RTMP 1', inputVolumeMul: 0 })
      assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
      // Refused for good, the incoming source stays where OBS last accepted it: the curve 2.8 s in (target 0 dB).
      const level = fake.inputs['RTMP 2'].volumeDb
      assert.equal(Math.round(level * 100) / 100, lasting && side === 'incoming' ? -11.06 : 0)
      assert.equal((await m.transition()).ignored, false)
      await advance(t, 13000)
    })

    test(`${name}: one error that names the source`, async (t) => {
      const { m, fake } = await studio(t)
      fake.failIf = refuse(refused, { lasting })
      const { failure } = await m.transition()
      await advance(t, 15000)
      const text = await failure
      assert.match(text, new RegExp(`rejected a volume write.*${refused}`))
      assert.doesNotMatch(text, new RegExp(side === 'incoming' ? 'RTMP 1' : 'RTMP 2'))
    })
  }
}

test('#25 a refused lift of an incoming source at -inf: both fades still run', async (t) => {
  const { m, fake } = await studio(t)
  fake.failIf = refuse('RTMP 2', { nth: 1 })
  const { failure } = await m.transition()
  await advance(t, 15000)
  assert.match(await failure, /RTMP 2/)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, 0)
})

test('#25 a refused silencing write says the old program source may still be audible', async (t) => {
  const { m, fake } = await studio(t)
  fake.failIf = (req, data) => req === 'SetInputVolume' && data.inputVolumeMul === 0
  const { failure } = await m.transition()
  await advance(t, 15000)
  assert.match(await failure, /RTMP 1.*may still be audible/)
  assert.equal((await m.transition()).ignored, false)
  await advance(t, 15000)
})

test('#25 a transition with every write accepted reports no error', async (t) => {
  const { m } = await studio(t)
  const { failure } = await m.transition()
  await advance(t, 15000)
  assert.equal(await failure, null)
})

test('#25 a refused write does not move the blur; SceneTransitionEnded still does', async (t) => {
  const { m, fake } = await studio(t)
  await m.setBlur(true)
  fake.failIf = refuse('RTMP 1')
  await m.transition()
  await advance(t, 7000)
  assert.equal(m.blurScene, 'Scene A', 'no end event yet and the fade still runs')
  await m.setBlur(false, 'auto')
  assert.equal(m.blurOn, true)
  fake.emit('SceneTransitionEnded', {})
  await advance(t, 100)
  assert.equal(m.blurScene, 'Scene B')
  await advance(t, 8000)
})

test('#25 a refused write and no end event: the blur moves only after both fades have stopped', async (t) => {
  const { m, fake } = await studio(t)
  await m.setBlur(true)
  fake.failIf = refuse('RTMP 1')
  await m.transition()
  await advance(t, 7000)
  assert.equal(m.blurScene, 'Scene A')
  await advance(t, 8000)
  assert.equal(m.blurScene, 'Scene B')
})

test('#25 the presser of the transition button gets the error once', async (t) => {
  const { m, fake } = await studio(t)
  const commands = new CommandManager({ get: () => undefined }, m, { streamListMsg: '' })
  t.after(() => commands.close())
  fake.failIf = refuse('RTMP 1', { lasting: true })
  const followUps = []
  commands.ready({ send: async () => ({ edit: async () => {}, createdAt: Date.now(), editable: false }) })
  commands.interact({
    customId: 'transition', isCommand: () => false, isButton: () => true,
    deferUpdate: async () => {}, followUp: async (payload) => followUps.push(payload),
  })
  await advance(t, 15000)
  assert.equal(followUps.length, 1)
  assert.equal(followUps[0].ephemeral, true)
  assert.match(followUps[0].content, /RTMP 1/)
})

// #25: an OBS request that never gets an answer counts as refused after 5 s.
function unanswered(fake, matches) {
  const call = fake.call.bind(fake)
  fake.call = (req, data) => matches(req, data) ? new Promise(() => {}) : call(req, data)
}

test('#25 an unanswered fade write is treated as refused and the transition finishes', async (t) => {
  const { m, fake } = await studio(t)
  const nth = refuse('RTMP 1')
  unanswered(fake, nth)
  const { failure } = await m.transition()
  await advance(t, 7000)
  assert.equal((await m.transition()).ignored, true, 'the fades are still running')
  await advance(t, 13000)
  assert.match(await failure, /RTMP 1 \(no answer from OBS to SetInputVolume/)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, 0)
  assert.equal((await m.transition()).ignored, false)
  await advance(t, 20000)
})

test('#25 nothing is answered, with a local clip coming in: the guard still clears within 25 s', async (t) => {
  const { m, fake, show } = await studio(t, { swapOnTrigger: false })
  fake.scenes['Scene C'] = [SRC('REC 1')]
  fake.inputs['REC 1'].volumeDb = -100
  show('Scene A', 'Scene C')
  await advance(t, 10)
  unanswered(fake, (req) => req !== 'GetSceneList') // the check before the press is answered
  let cleared = false
  m.transition().then(({ failure }) => failure.then(() => { cleared = true }))
  await advance(t, 25000)
  assert.equal(cleared, true)
})

test('#30 an unanswered trigger that did switch the picture leaves the crossfade to finish', async (t) => {
  const { m, fake } = await studio(t, { swapOnTrigger: false })
  unanswered(fake, (req) => req === 'TriggerStudioModeTransition')
  const { failure } = await m.transition()
  await advance(t, 6000)
  fake.program = 'Scene B'
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
  await advance(t, 12000)
  assert.equal(await failure, null)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, 0)
})

// A normal crossfade: the old program is silenced only once both fades have ended.
for (const [name, programDB, replyDelayMs] of [
  ['the incoming fade ends later (slow replies)', -6, 80],
  ['the outgoing source is already below the fade floor', -81, 0],
]) {
  test(`#25 ${name}: the old program is silenced after the incoming source reaches its target`, async (t) => {
    const { m, fake } = await studio(t, { swapOnTrigger: false })
    m.programSources[0].dB = fake.inputs['RTMP 1'].volumeDb = programDB
    const call = fake.call.bind(fake)
    fake.call = async (req, data) => {
      if (req === 'SetInputVolume' && data.inputName === 'RTMP 2') await new Promise((r) => setTimeout(r, replyDelayMs))
      return call(req, data)
    }
    await m.transition()
    await advance(t, 20000)
    const writes = volumeWrites(fake)
    const incomingAtTarget = writes.findIndex((d) => d.inputName === 'RTMP 2' && d.inputVolumeDb === 0)
    const outgoingSilenced = writes.findIndex((d) => d.inputName === 'RTMP 1' && d.inputVolumeMul === 0)
    assert.ok(incomingAtTarget >= 0 && outgoingSilenced > incomingAtTarget, `${incomingAtTarget} then ${outgoingSilenced}`)
  })
}

// An unknown duration: the blur waits for the longest transition OBS allows, 20 s.
for (const [how, arrange] of [
  ['unanswered', (fake) => unanswered(fake, (req) => req === 'GetCurrentSceneTransition')],
  ['refused', (fake) => { fake.failIf = (req) => req === 'GetCurrentSceneTransition' }],
]) {
  test(`#25 an ${how} duration request holds the blur where it is for the longest transition`, async (t) => {
    const { m, fake } = await studio(t)
    await m.setBlur(true)
    arrange(fake)
    await m.transition()
    await advance(t, 29000) // the fades end at 10 s, so a 20 s wait runs past this
    assert.equal(m.blurScene, 'Scene A')
    await advance(t, 10000)
    assert.equal(m.blurScene, 'Scene B')
  })
}

test('#25 SceneTransitionEnded moves the blur before the wait for an unknown duration is over', async (t) => {
  const { m, fake } = await studio(t)
  await m.setBlur(true)
  unanswered(fake, (req) => req === 'GetCurrentSceneTransition')
  await m.transition()
  await advance(t, 17000)
  assert.equal(m.blurScene, 'Scene A')
  fake.emit('SceneTransitionEnded', {})
  await advance(t, 100)
  assert.equal(m.blurScene, 'Scene B')
  await advance(t, 20000)
})

// Each request gets 5 s: the lift, then the incoming final write at the end of the 10 s curve, then the silencing write.
test('#25 no volume write is answered: the guard clears within 25 s', async (t) => {
  const { m, fake } = await studio(t)
  unanswered(fake, (req) => req === 'SetInputVolume')
  const { failure } = await m.transition()
  let cleared = false
  failure.then(() => { cleared = true })
  await advance(t, 25000)
  assert.equal(cleared, true)
  assert.match(await failure, /RTMP 2 .*no answer.* and RTMP 1 .*may still be audible|RTMP 1 .*may still be audible.* and RTMP 2 /)
  assert.equal((await m.transition()).ignored, false)
  await advance(t, 20000)
})

for (const [side, source, final] of [
  ['outgoing', 'RTMP 1', { inputName: 'RTMP 1', inputVolumeMul: 0 }],
  ['incoming', 'RTMP 2', { inputName: 'RTMP 2', inputVolumeDb: 0 }],
]) {
  test(`#25 an unanswered step on the ${side} fade: only its final write follows, once`, async (t) => {
    const { m, fake } = await studio(t)
    const nth = refuse(source)
    let sent = null
    unanswered(fake, (req, data) => {
      if (!nth(req, data)) return false
      sent = volumeWrites(fake, source).length
      return true
    })
    await m.transition()
    await advance(t, 20000)
    const after = volumeWrites(fake, source).slice(sent)
    assert.deepEqual(after, [final])
  })
}

// #25: a side whose scene has not been read cannot be transitioned: its sources would be the previous scene's.
const notRead = (side) => `The bot has not read the ${side} scene from OBS yet. Reading it again: press Transition again in a few seconds.`
const acted = (fake) => fake.log.filter(([r]) => ['SetInputVolume', 'SetInputMute', 'TriggerMediaInputAction', 'TriggerStudioModeTransition'].includes(r))

for (const [side, event, field] of [['preview', 'CurrentPreviewSceneChanged', 'preview'], ['program', 'CurrentProgramSceneChanged', 'program']]) {
  test(`#25 an unanswered ${side} read after a scene event refuses the press and reads again`, async (t) => {
    const { m, fake, lastWrite } = await studio(t, { swapOnTrigger: false })
    fake.scenes['Scene C'] = [SRC('REC 1')]
    fake.inputs['REC 1'].volumeDb = side === 'preview' ? -100 : -20
    let silent = true
    unanswered(fake, (req, data) => silent && req === 'GetSceneItemList' && data.sceneName === 'Scene C')
    fake[field] = 'Scene C'
    fake.emit(event, { sceneName: 'Scene C' })
    await advance(t, 6000) // the read has timed out
    const refusedPress = await m.transition()
    assert.equal(refusedPress.ignored, true)
    assert.equal(refusedPress.notice, notRead(side))
    await advance(t, 6000) // and so has the one the press started
    assert.deepEqual(acted(fake), [])
    silent = false
    assert.equal((await m.transition()).ignored, true, 'this press starts the read that succeeds')
    await advance(t, 100)
    assert.equal((await m.transition()).ignored, false)
    await advance(t, 15000)
    if (side === 'preview') {
      assert.deepEqual(lastWrite('REC 1'), { inputName: 'REC 1', inputVolumeDb: 0 })
      assert.equal(lastWrite('RTMP 2'), undefined)
    } else {
      assert.deepEqual(lastWrite('REC 1'), { inputName: 'REC 1', inputVolumeMul: 0 })
      assert.equal(lastWrite('RTMP 1'), undefined)
    }
  })
}

test('#25 a press while a read is running starts no second read', async (t) => {
  const { m, fake } = await studio(t, { swapOnTrigger: false })
  unanswered(fake, (req) => req === 'GetInputVolume')
  fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene B' })
  const reads = fake.count('GetCurrentPreviewScene')
  assert.equal((await m.transition()).ignored, true)
  assert.equal(fake.count('GetCurrentPreviewScene'), reads)
  await advance(t, 6000)
})

test('#25 of two overlapping preview reads the newer stays, also when the older answers last', async (t) => {
  const { m, fake, show } = await studio(t, { swapOnTrigger: false })
  fake.scenes['Scene C'] = [SRC('REC 1')]
  const call = fake.call.bind(fake)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  fake.call = async (req, data) => {
    const answer = await call(req, data)
    if (req === 'GetInputVolume' && data.inputName === 'RTMP 2') await gate
    return answer
  }
  show('Scene A', 'Scene B')
  await advance(t, 10)
  show('Scene A', 'Scene C')
  await advance(t, 10)
  release()
  await advance(t, 10)
  assert.equal(m.previewSceneName, 'Scene C')
  assert.deepEqual(m.previewSources.map((s) => s.sourceName), ['REC 1'])
  assert.equal(m.transitionTargetDB, -20)
})

test('#25 a preview scene with no media source does not block the press', async (t) => {
  const { m, fake, show } = await studio(t, { swapOnTrigger: false })
  show('Scene A', 'DSK 1')
  await advance(t, 10)
  assert.equal((await m.transition()).ignored, false)
  await advance(t, 15000)
  assert.equal(fake.count('TriggerStudioModeTransition'), 1)
})

for (const transitionDuration of [null, undefined, 0]) {
  test(`#25 a duration of ${transitionDuration} is unknown: the blur stays past 6 s and the end event moves it`, async (t) => {
    const { m, fake } = await studio(t)
    await m.setBlur(true)
    const call = fake.call.bind(fake)
    fake.call = async (req, data) => req === 'GetCurrentSceneTransition' ? { transitionFixed: true, transitionDuration } : call(req, data)
    await m.transition()
    await advance(t, 19000) // the fades end after about 11 s
    assert.equal(m.blurScene, 'Scene A')
    fake.emit('SceneTransitionEnded', {})
    await advance(t, 100)
    assert.equal(m.blurScene, 'Scene B')
    await advance(t, 20000)
  })
}

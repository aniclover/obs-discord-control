const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')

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

test('transition to another scene ends manual blur only after the transition-ended event', async () => {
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
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('transition ending on the same scene keeps blur', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  fake.emit('SceneTransitionEnded', { transitionName: 'Fade' })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(m.blurOn, true)
})

test('blur_setup twice creates each filter once', async () => {
  const { m, fake } = setup()
  fake.filters = {}
  const first = await m.blurSetup()
  const second = await m.blurSetup()
  assert.deepEqual(first.created.sort(), ['REC 1', 'RTMP 1', 'RTMP 2'])
  assert.deepEqual(second.created, [])
  assert.equal(fake.count('CreateSourceFilter'), 3)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('blur_setup uses the configured resolution and reports items without a bounding box', async () => {
  const { m, fake } = setup({ blur_width: 64, blur_height: 36 })
  fake.filters = {}
  fake.scenes['Scene B'] = [{ ...SRC('RTMP 2'), sceneItemTransform: { boundsType: 'OBS_BOUNDS_NONE' } }]
  const r = await m.blurSetup()
  const create = fake.log.find(([q]) => q === 'CreateSourceFilter')[1]
  assert.equal(create.filterKind, 'scale_filter')
  assert.equal(create.filterSettings.resolution, '64x36')
  assert.deepEqual(r.noBounds, [{ scene: 'Scene B', source: 'RTMP 2' }])
})

test('blur_setup refuses while the stream is active and changes nothing', async () => {
  const { m, fake } = setup()
  fake.streaming = true
  fake.filters = {}
  const r = await m.blurSetup()
  assert.ok(r.refused)
  assert.equal(fake.count('CreateSourceFilter'), 0)
})

test('state file: saved on for the current scene is restored; otherwise everything is turned off', async () => {
  const a = setup()
  await a.m.setBlur(true)
  const saved = JSON.parse(fs.readFileSync(a.stateFile, 'utf8'))
  assert.deepEqual(saved, { on: true, scene: 'Scene A', source: 'manual' })

  // restart with saved on, same scene -> on
  const b = setup()
  fs.writeFileSync(b.stateFile, JSON.stringify(saved))
  b.fake.filters['RTMP 2'].Blur = true // stray filter from a crash
  await b.m.setBlur(false) // sanity: manual path works
  fs.writeFileSync(b.stateFile, JSON.stringify(saved))
  await b.m.reconcileBlur()
  assert.deepEqual(b.fake.enabled(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false })

  // saved on for another scene -> off
  const c = setup()
  fs.writeFileSync(c.stateFile, JSON.stringify({ on: true, scene: 'Scene B' }))
  c.fake.filters['RTMP 2'].Blur = true
  await c.m.reconcileBlur()
  assert.deepEqual(c.fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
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
async function studio(t, { onUpdate = null, swapOnTrigger = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const fake = new FakeObs()
  fake.inputs['RTMP 2'].volumeDb = -100
  const m = new ObsManager({ get: () => undefined }, onUpdate && (() => onUpdate(m)), { client: fake, autoConnect: false })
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
  const { m, fake } = await studio(t)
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
  await advance(t, 200)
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
  await m.transition()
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
  ['the preview source', ({ show }) => show('Scene A', 'Scene B'),
    async ({ t, lastWrite }) => {
      await advance(t, 14000)
      assert.deepEqual(lastWrite('REC 1'), { inputName: 'REC 1', inputVolumeDb: -12.5 })
      assert.equal(lastWrite('RTMP 2'), undefined)
    }],
  ['the program source', ({ fake }) => fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' }),
    async ({ t, lastWrite }) => {
      await advance(t, 14000)
      assert.deepEqual(lastWrite('RTMP 1'), { inputName: 'RTMP 1', inputVolumeMul: 0 })
      assert.equal(lastWrite('RTMP 2'), undefined)
    }],
  ['the fade time', ({ m }) => { m.transitionCrossfadeDurationSecs = 1 },
    async ({ t, lastWrite }) => {
      await advance(t, 5000)
      assert.ok(lastWrite('REC 1').inputVolumeDb < -30, 'still fading over 10 s')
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
    during({ t, ...studioState })
    await advance(t, 10) // the event's sources are fetched while the clip is still starting
    release()
    await pressed
    await check({ t, ...studioState })
  })
}

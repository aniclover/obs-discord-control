// #41: mute the program sound, manual and automatic after blur.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs } = require('./fake-obs.cjs')
const { waitFor } = require('./test/helpers.cjs')

function setup(t, cfg = {}, { fake = new FakeObs() } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mute-test-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json'), ...cfg }
  const m = new ObsManager({ get: k => conf[k] }, null, { client: fake, autoConnect: false })
  m.isConnected = true
  m.programSceneName = 'Scene A'
  m.previewSceneName = 'Scene B'
  m.programSources = [{ sourceName: 'RTMP 1', dB: fake.inputs['RTMP 1'].volumeDb, muted: false }]
  m.previewSources = [{ sourceName: 'RTMP 2', dB: fake.inputs['RTMP 2'].volumeDb, muted: false }]
  m.transitionTargetDB = -12
  t.after(() => {
    try { m.close() } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { m, fake, dir, conf }
}

// Emits the OBS events a Studio Mode transition produces in the fake.
function wireTransitions(fake) {
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => {
    const out = await call(req, data)
    if (req === 'TriggerStudioModeTransition') {
      fake.emit('SceneTransitionStarted', {})
      fake.emit('CurrentProgramSceneChanged', { sceneName: fake.program })
      setImmediate(() => fake.emit('SceneTransitionEnded', {}))
    }
    return out
  }
}

async function advance(t, ms) {
  for (let done = 0; done < ms; done += 10) {
    await new Promise(setImmediate)
    t.mock.timers.tick(10)
  }
  await new Promise(setImmediate)
}

test('setMute(true) silences the program fader and remembers its level; off restores that level', async (t) => {
  const { m, fake } = setup(t)
  m.transitionTargetDB = -12.5 // different from the program source's own level
  await m.setMute(true)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -12)
  assert.equal(fake.count('SetInputMute'), 0, 'uses the fader, not OBS mute')
  assert.equal(m.muteOn, true)
  assert.equal(m.muteSource, 'manual')
  assert.deepEqual(fake.log.filter(([r]) => r === 'SetInputVolume').map(([, d]) => d),
    [{ inputName: 'RTMP 1', inputVolumeMul: 0 }])

  await m.setMute(false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -12)
  assert.equal(m.muteOn, false)
  assert.equal(m.muteSource, 'manual')
})

test('releaseMuteHold hands the mute back to auto', async (t) => {
  const { m, fake } = setup(t)
  await m.setMute(true)
  assert.equal(m.muteSource, 'manual')
  await m.releaseMuteHold()
  assert.equal(m.muteSource, 'auto')
  assert.equal(m.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
})

test('program volume buttons do not raise a muted program; unmute restores the remembered level', async (t) => {
  const { m, fake } = setup(t)
  await m.setMute(true)
  fake.log.length = 0
  assert.match(await m.nudgeProgramLouder(), /mute/i)
  assert.equal(await m.nudgeProgramSofter(), 'Program source is already at -inf.')
  assert.equal(fake.count('SetInputVolume'), 0)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  await m.setMute(false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
})

test('a transition during mute keeps the incoming source at -inf; mute off raises only the source now in program', async (t) => {
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  m.transitionCrossfadeDurationSecs = 0.02
  m.transitionVisualDelaySecs = 0
  wireTransitions(fake)
  await m.setCoverState(true)
  assert.equal(m.muteOn, true)
  const { failure } = await m.transition()
  await waitFor(() => m.programSceneName === 'Scene B' && m.programSources[0]?.sourceName === 'RTMP 2', { message: 'program updated' })
  await failure
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -100)
  const raised = fake.log.filter(([r, d]) => r === 'SetInputVolume' && d.inputName === 'RTMP 2' && d.inputVolumeDb > -100)
  assert.deepEqual(raised, [], 'the incoming source was never raised')

  await m.setCoverState(false)
  await waitFor(() => fake.inputs['RTMP 2'].volumeDb === -12, { message: 'program source unmuted after the transition ended' })
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  assert.equal(m.muteOn, false)
})

test('cover: true for 19 s blurs only; at 20 s it mutes too; cover: false turns both off', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover' })
  m.coverConfigured = true
  await m.setCoverState(true)
  assert.equal(m.blurOn, true)
  assert.equal(m.muteOn, false)
  await advance(t, 19000)
  assert.equal(m.blurOn, true)
  assert.equal(m.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
  await advance(t, 1000)
  assert.equal(m.muteOn, true)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)

  await m.setCoverState(false)
  assert.equal(m.blurOn, false)
  assert.equal(m.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
})

test('restart while muted keeps the sound off until the endpoint says cover:false', async (t) => {
  const fake = new FakeObs()
  const a = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 }, { fake })
  a.m.coverConfigured = true
  await a.m.setCoverState(true)
  assert.equal(a.m.muteOn, true)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)

  const m2 = new ObsManager({ get: k => a.conf[k] }, null, { client: fake, autoConnect: false })
  t.after(() => m2.close())
  m2.isConnected = true
  m2.programSceneName = 'Scene A'
  m2.programSources = [{ sourceName: 'RTMP 1', dB: -100, muted: false }]
  m2.previewSources = [{ sourceName: 'RTMP 2', dB: -12, muted: false }]
  m2.coverConfigured = true
  await m2.reconcileMute()
  assert.equal(m2.muteOn, true)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100, 'no answer yet: sound stays off')
  m2.noteCoverUnavailable?.()
  await m2.reconcileMute()
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100, 'stale: sound stays off')

  await m2.setCoverState(false)
  assert.equal(m2.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
})

test('restart with a saved manual mute on holds against cover:false until auto', async (t) => {
  const fake = new FakeObs()
  const a = setup(t, { unison_cover_url: 'http://example.invalid/cover' }, { fake })
  a.m.coverConfigured = true
  await a.m.setMute(true)
  assert.equal(a.m.muteOn, true)

  const m2 = new ObsManager({ get: k => a.conf[k] }, null, { client: fake, autoConnect: false })
  t.after(() => m2.close())
  m2.isConnected = true
  m2.programSceneName = 'Scene A'
  m2.programSources = [{ sourceName: 'RTMP 1', dB: -100, muted: false }]
  m2.previewSources = [{ sourceName: 'RTMP 2', dB: -12, muted: false }]
  m2.coverConfigured = true
  await m2.reconcileMute()
  assert.equal(m2.muteSource, 'manual')
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  await m2.setCoverState(false)
  assert.equal(m2.muteOn, true, 'the manual hold is not overridden')
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  await m2.releaseMuteHold()
  assert.equal(m2.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
})

test('a mute step due while OBS is disconnected runs after the reconnect if the endpoint still says cover:true', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  m.isConnected = false
  await m.setCoverState(true)
  assert.equal(m.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
  await advance(t, 100)
  assert.equal(m.muteOn, false)

  m.isConnected = true
  await m.reconcileBlur()
  await m.reconcileMute()
  assert.equal(m.blurOn, true)
  assert.equal(m.muteOn, true)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
})

test('a mute step due while OBS is disconnected is not done after reconnect if cover turned false', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  m.isConnected = false
  await m.setCoverState(true)
  await m.setCoverState(false)
  m.isConnected = true
  await m.reconcileMute()
  assert.equal(m.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
})

test('manual off during a cover warning holds against the watch until auto or the next settled scene', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  await m.setCoverState(true)
  assert.equal(m.muteOn, true)
  await m.setMute(false)
  assert.equal(m.muteOn, false)
  assert.equal(m.muteSource, 'manual')
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
  await m.setCoverState(true)
  await advance(t, 100)
  assert.equal(m.muteOn, false, 'the manual off is not overridden')
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)

  await m.releaseMuteHold()
  assert.equal(m.muteSource, 'auto')
  assert.equal(m.muteOn, true)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
})

test('a manual mute off is released at the next settled scene and the watch mutes the new program', async (t) => {
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  await m.setCoverState(true)
  await m.setMute(false)
  assert.equal(m.muteSource, 'manual')

  fake.program = 'Scene B'
  fake.emit('SceneTransitionStarted', {})
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
  fake.emit('SceneTransitionEnded', {})
  await waitFor(() => m.muteOn === true, { message: 'mute on the new program' })
  assert.equal(m.muteSource, 'auto')
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -100)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6, 'the old program fader stays as it was')
})

test('a manual press while an automatic mute is in flight joins it and takes the hold', async (t) => {
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  fake.delayMs = 5
  const auto = m.setCoverState(true)
  await new Promise((r) => setTimeout(r, 2))
  const press = m.toggleMute()
  await Promise.all([auto, press])
  assert.equal(m.muteOn, true)
  assert.equal(m.muteSource, 'manual')
  const silences = fake.log.filter(([r, d]) => r === 'SetInputVolume' && d.inputName === 'RTMP 1' && d.inputVolumeMul === 0)
  assert.equal(silences.length, 1, 'one silence write')

  await m.setCoverState(false)
  assert.equal(m.muteOn, true, 'the manual hold is not overridden')
})

test('a manual press while an automatic unmute is in flight joins it and takes the hold', async (t) => {
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  await m.setCoverState(true)
  assert.equal(m.muteOn, true)
  fake.delayMs = 5
  const auto = m.setCoverState(false)
  await new Promise((r) => setTimeout(r, 2))
  const press = m.toggleMute()
  await Promise.all([auto, press])
  assert.equal(m.muteOn, false)
  assert.equal(m.muteSource, 'manual')
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
  await m.setCoverState(true)
  assert.equal(m.muteOn, false, 'the manual hold is not overridden')
})

test('a manual mute on is released at the next settled scene and unmutes the new program', async (t) => {
  const { m, fake } = setup(t)
  m.transitionCrossfadeDurationSecs = 0.02
  m.transitionVisualDelaySecs = 0
  wireTransitions(fake)
  await m.setMute(true)
  const { failure } = await m.transition()
  await waitFor(() => m.programSceneName === 'Scene B' && m.programSources[0]?.sourceName === 'RTMP 2', { message: 'program updated' })
  await failure
  await waitFor(() => m.muteOn === false && fake.inputs['RTMP 2'].volumeDb === -12, { message: 'new program unmuted' })
  assert.equal(m.muteSource, 'auto')
})

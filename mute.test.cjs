// #41: mute the program sound, manual and automatic after blur.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')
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
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -100, 'the preview is held too')
  assert.equal(fake.count('SetInputMute'), 0, 'uses the fader, not OBS mute')
  assert.equal(m.muteOn, true)
  assert.equal(m.muteSource, 'manual')
  assert.deepEqual(fake.log.filter(([r]) => r === 'SetInputVolume').map(([, d]) => d),
    [{ inputName: 'RTMP 1', inputVolumeMul: 0 }, { inputName: 'RTMP 2', inputVolumeMul: 0 }])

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
  assert.match(await m.nudgeProgramSofter(), /takes effect when mute goes off/)
  assert.equal(fake.count('SetInputVolume'), 0)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  await m.nudgeProgramSofter()
  await m.setMute(false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6.5, 'the presses changed the base level')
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

test('unmute leaves a source found at -inf at -inf', async (t) => {
  const { m, fake } = setup(t)
  fake.inputs['RTMP 1'].volumeDb = -100
  m.programSources[0].dB = -100
  await m.setMute(true)
  await m.setMute(false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
})

test('unmute leaves a fader a person moved while muted', async (t) => {
  const { m, fake } = setup(t)
  await m.setMute(true)
  await fake.call('SetInputVolume', { inputName: 'RTMP 1', inputVolumeDb: -20 })
  await m.setMute(false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -20)
})

test('mute silences, restores and saves every media source in the program scene', async (t) => {
  const { m, fake, dir } = setup(t)
  m.programSources.push({ sourceName: 'REC 1', dB: fake.inputs['REC 1'].volumeDb, muted: false })
  await m.setMute(true)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  assert.equal(fake.inputs['REC 1'].volumeDb, -100)
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'mute-state.json'), 'utf8'))
  assert.match(JSON.stringify(saved), /RTMP 1/)
  assert.match(JSON.stringify(saved), /REC 1/)
  await m.setMute(false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
  assert.equal(fake.inputs['REC 1'].volumeDb, -20)
})

test('mute follows every media source of a new program scene and restores them', async (t) => {
  const { m, fake, dir } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  fake.scenes['Scene B'].push({ ...SRC('REC 1'), sceneItemId: 3 })
  await m.setCoverState(true)
  assert.equal(m.muteOn, true)
  fake.program = 'Scene B'
  fake.emit('SceneTransitionStarted', {})
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
  fake.emit('SceneTransitionEnded', {})
  await waitFor(() => m.programSceneName === 'Scene B' && m.programSources.some((s) => s.sourceName === 'REC 1'), { message: 'program sources updated' })
  await waitFor(() => fake.inputs['RTMP 2'].volumeDb === -100 && fake.inputs['REC 1'].volumeDb === -100, { message: 'all new program sources muted' })
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'mute-state.json'), 'utf8'))
  assert.match(JSON.stringify(saved), /REC 1/)
  await m.setCoverState(false)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -12)
  assert.equal(fake.inputs['REC 1'].volumeDb, -20)
})

test('mute mid-fade silences the outgoing source and stops its fade, even after the picture switched', async (t) => {
  const { m, fake } = setup(t)
  m.transitionCrossfadeDurationSecs = 0.3
  m.transitionVisualDelaySecs = 0
  m.transitionTargetDB = -12
  wireTransitions(fake)
  const { failure } = await m.transition()
  await waitFor(() => fake.inputs['RTMP 1'].volumeDb <= -20 && fake.inputs['RTMP 1'].volumeDb > -100, { message: 'program fade in progress' })
  await m.setMute(true)
  const mutedAt = fake.log.length
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100, 'outgoing source is silenced on mute')
  await failure
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  const raisedAfterMute = fake.log.slice(mutedAt).filter(([r, d]) =>
    r === 'SetInputVolume' && d.inputName === 'RTMP 1' && d.inputVolumeDb > -100)
  assert.deepEqual(raisedAfterMute, [], 'the stopped fade must not raise the outgoing source again')
})

test('mute mid-fade remembers the level the transition was bringing the incoming source to', async (t) => {
  const { m, fake } = setup(t)
  m.transitionCrossfadeDurationSecs = 0.4
  m.transitionVisualDelaySecs = 0
  m.transitionTargetDB = -6
  wireTransitions(fake)
  const { failure } = await m.transition()
  await waitFor(() => fake.inputs['RTMP 2'].volumeDb > -11.5 && fake.inputs['RTMP 2'].volumeDb < -6, { message: 'preview fade in progress' })
  await m.setMute(true)
  await failure
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -100)
  await m.setMute(false)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -6)
})

test('unmute mid-transition leaves the outgoing source at -inf and brings the incoming source to its target', async (t) => {
  const { m, fake } = setup(t)
  m.transitionCrossfadeDurationSecs = 0.05
  m.transitionVisualDelaySecs = 0.2
  m.transitionTargetDB = -12
  wireTransitions(fake)
  await m.setMute(true)
  const { failure } = await m.transition()
  await new Promise((resolve) => setTimeout(resolve, 50))
  await m.setMute(false)
  await failure
  await waitFor(() => m.programSceneName === 'Scene B' && m.programSources[0]?.sourceName === 'RTMP 2', { message: 'program updated' })
  await waitFor(() => fake.inputs['RTMP 2'].volumeDb === -12, { message: 'incoming source at its level' })
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
})

test('automatic mute on does not wait for a transition; automatic mute off waits for its end', async (t) => {
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  fake.emit('SceneTransitionStarted', {})
  await m.setCoverState(true)
  assert.equal(m.muteOn, true)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  await m.setCoverState(false)
  assert.equal(m.muteOn, true, 'automatic off waits for the transition to end')
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  fake.emit('SceneTransitionEnded', {})
  await waitFor(() => m.muteOn === false && fake.inputs['RTMP 1'].volumeDb === -6, { message: 'automatic off after transition' })
})

test('mute saves its intent and levels before the first write, and an unanswered write is restored on off', async (t) => {
  const { m, fake, dir } = setup(t)
  const stateFile = path.join(dir, 'mute-state.json')
  const realCall = fake.call.bind(fake)
  let savedBeforeWrite = null
  fake.call = async (req, data) => {
    if (req === 'SetInputVolume' && data.inputName === 'RTMP 1' && data.inputVolumeMul === 0) {
      try { savedBeforeWrite = JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch { savedBeforeWrite = null }
      fake.inputs['RTMP 1'].volumeDb = -100
      throw Object.assign(new Error('no answer from OBS'), { unanswered: true })
    }
    return realCall(req, data)
  }
  await m.setMute(true)
  assert.equal(savedBeforeWrite?.on, true, JSON.stringify(savedBeforeWrite))
  const savedSource = Array.isArray(savedBeforeWrite.sources)
    ? savedBeforeWrite.sources.find((s) => s.sourceName === 'RTMP 1')
    : savedBeforeWrite.sources?.['RTMP 1']
  assert.ok(savedSource, JSON.stringify(savedBeforeWrite))
  assert.equal(savedSource.base, -6)
  assert.equal(m.muteOn, true)
  await m.setMute(false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
})

test('a refused mute forgets the level of the mute that did not happen', async (t) => {
  const { m, fake } = setup(t)
  let refuse = true
  fake.failIf = (req) => refuse && req === 'SetInputVolume'
  await assert.rejects(m.setMute(true))
  assert.equal(m.muteOn, false)
  refuse = false
  await fake.call('SetInputVolume', { inputName: 'RTMP 1', inputVolumeDb: -20 })
  await m.setMute(true)
  await m.setMute(false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -20)
})

test('a scene cut while muted retries a refused silence write on the next poll', async (t) => {
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  fake.scenes['Scene C'] = [SRC('REC 1')]
  await m.setCoverState(true)
  assert.equal(m.muteOn, true)
  let refuse = true
  fake.failIf = (req, data) => refuse && req === 'SetInputVolume' && data.inputName === 'REC 1' && data.inputVolumeMul === 0
  fake.program = 'Scene C'
  fake.emit('SceneTransitionStarted', {})
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene C' })
  fake.emit('SceneTransitionEnded', {})
  await waitFor(() => m.programSceneName === 'Scene C' && m.programSources[0]?.sourceName === 'REC 1', { message: 'program updated' })
  await waitFor(() => fake.log.some(([r, d]) => r === 'SetInputVolume' && d.inputName === 'REC 1' && d.inputVolumeMul === 0), { message: 'silence attempt' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(fake.inputs['REC 1'].volumeDb, -20)
  assert.equal(m.muteOn, true)
  refuse = false
  await m.setCoverState(true)
  assert.equal(fake.inputs['REC 1'].volumeDb, -100)
})

test('a program scene follow does not undo a person moving a muted fader', async (t) => {
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  await m.setCoverState(true)
  await fake.call('SetInputVolume', { inputName: 'RTMP 1', inputVolumeDb: -20 })
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene A' })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -20)
})

test('mute fails and changes nothing when the program sources cannot be read', async (t) => {
  const { m, fake } = setup(t)
  m.programSources = []
  fake.failIf = (req) => req === 'GetSceneItemList'
  await assert.rejects(m.setMute(true), /program/)
  assert.equal(m.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
  assert.equal(fake.count('SetInputVolume'), 0)
})

test('a mute still in flight when cover turns false is undone after it lands', async (t) => {
  const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: 0 })
  m.coverConfigured = true
  const realCall = fake.call.bind(fake)
  let release = null
  fake.call = async (req, data) => {
    if (req === 'SetInputVolume' && data.inputName === 'RTMP 1' && data.inputVolumeMul === 0) {
      await new Promise((resolve) => { release = resolve })
    }
    return realCall(req, data)
  }
  const on = m.setCoverState(true)
  await waitFor(() => release !== null, { message: 'mute write in flight' })
  const off = m.setCoverState(false)
  await new Promise((resolve) => setTimeout(resolve, 10))
  release()
  await Promise.all([on, off])
  assert.equal(m.muteOn, false)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
})

test('a scene change while an unmute is in flight leaves the new program at its own level', async (t) => {
  const { m, fake } = setup(t)
  await m.setMute(true)
  const realCall = fake.call.bind(fake)
  fake.call = async (req, data) => {
    if (req === 'SetInputVolume' && data.inputName === 'RTMP 1' && data.inputVolumeDb === -6) {
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    return realCall(req, data)
  }
  const off = m.setMute(false)
  await new Promise((resolve) => setTimeout(resolve, 5))
  fake.program = 'Scene B'
  fake.emit('SceneTransitionStarted', {})
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
  fake.emit('SceneTransitionEnded', {})
  await off
  await waitFor(() => m.programSceneName === 'Scene B' && m.programSources[0]?.sourceName === 'RTMP 2', { message: 'program updated' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(m.muteOn, false)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -12)
})

for (const [label, value] of [['null', null], ['empty', '']]) {
  test(`cover_mute_after_secs ${label} means 20 s`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const { m, fake } = setup(t, { unison_cover_url: 'http://example.invalid/cover', cover_mute_after_secs: value })
    m.coverConfigured = true
    await m.setCoverState(true)
    assert.equal(m.muteOn, false)
    await advance(t, 19000)
    assert.equal(m.muteOn, false)
    assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
    await advance(t, 1000)
    assert.equal(m.muteOn, true)
    assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  })
}

test('unmute preview during a muted transition does not raise the held incoming source', async (t) => {
  const { m, fake } = setup(t)
  m.transitionCrossfadeDurationSecs = 0.02
  m.transitionVisualDelaySecs = 0.2
  m.transitionTargetDB = -12
  wireTransitions(fake)
  await m.setMute(true)
  const { failure } = await m.transition()
  await waitFor(() => fake.inputs['RTMP 2'].volumeDb === -100, { message: 'incoming source held at -inf' })
  const result = await m.unmutePreviewSource()
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -100)
  assert.equal(result.movedTo, null)
  await m.setMute(false)
  await failure
})

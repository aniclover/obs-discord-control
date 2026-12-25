const { describe, it, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('../obs.cjs')
const { SRC } = require('../fake-obs.cjs')
const { FakeObsServer } = require('./fakes/obs-server.cjs')
const { waitFor, fakeNconf, quietConsole } = require('./helpers.cjs')
const { CommandManager } = require('../commands.cjs')
const { FakeChannel, buttonInteraction, selectInteraction, slashInteraction } = require('./fakes/discord.cjs')

const PLAY = 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY'
const PAUSE = 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE'
const RESTART = 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART'

describe('ObsManager against a fake obs-websocket v5 server', () => {
  let fake
  let manager
  let updates

  let tmpDir

  function config(extra = {}) {
    // blur_state_file keeps the connect-time blur reconcile out of the working directory
    return fakeNconf({ obs_hub_ws_address: fake.url, tt_transition_direction: 'advance', blur_state_file: path.join(tmpDir, 'blur-state.json'), ...extra })
  }

  function newManager(extra = {}) {
    manager = new ObsManager(config(extra), () => { updates++ }, { reconnectIntervalMs: 50 })
    return manager
  }

  /** Waits until the on-connect fetch has finished (scenes, program and preview loaded). */
  async function connected() {
    await waitFor(
      () => manager.isConnected && manager.previewSceneName === fake.obs.preview && manager.previewSources.length > 0 && manager.programSources.length > 0,
      { message: 'manager to finish connecting' })
  }

  /** Waits until the fake has seen no new requests for a short while (the on-connect sync has settled). */
  async function quiet() {
    let seen = -1
    await waitFor(async () => {
      if (fake.requests.length === seen) return true
      seen = fake.requests.length
      await new Promise((r) => setTimeout(r, 60))
      return false
    }, { message: 'requests to go quiet' })
  }

  async function startConnected(extra = {}, prepare = () => {}) {
    prepare(fake.obs)
    newManager(extra)
    await connected()
    await quiet()
    fake.requests.length = 0 // tests assert only on what the call under test sends
    return manager
  }

  beforeEach(async () => {
    quietConsole()
    updates = 0
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-test-'))
    fake = new FakeObsServer()
    // One more media scene (REC 1 is a local file), placed before the last scene
    const { 'DSK 1': dsk, ...rest } = fake.obs.scenes
    fake.obs.scenes = { ...rest, 'Scene C': [{ ...SRC('REC 1'), sceneItemId: 1 }], 'DSK 1': dsk }
    await fake.start()
  })

  afterEach(async () => {
    manager?.close()
    manager = null
    await fake.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
    mock.restoreAll()
  })

  describe('connecting', () => {
    it('loads scenes, program and preview scenes and their ffmpeg sources', async () => {
      newManager()
      await connected()
      await quiet() // the media states are read after the sources are published

      assert.deepEqual(manager.scenes.map((s) => s.sceneName), ['RTMP All', 'Scene A', 'Scene B', 'Scene C', 'DSK 1'])
      assert.equal(manager.programSceneName, 'Scene A')
      assert.equal(manager.previewSceneName, 'Scene B')
      assert.equal(manager.programSceneIndex, 1)
      assert.equal(manager.previewSceneIndex, 2)

      // Only ffmpeg_source items are sources: the image_source Header is ignored
      assert.deepEqual(manager.programSources.map((s) => s.sourceName), ['RTMP 1'])
      const [prog] = manager.programSources
      assert.equal(prog.dB, -6)
      assert.equal(prog.muted, false)
      assert.equal(prog.isLocal, false)
      assert.equal(prog.status, 'RTMP 1\n-6.0 dB\nAudible\nMedia: playing')

      const [prev] = manager.previewSources
      assert.equal(prev.sourceName, 'RTMP 2')
      assert.equal(prev.status, 'RTMP 2\n-12.0 dB\nAudible\nMedia: paused')
      // The transition target follows the preview source's volume
      assert.equal(manager.transitionTargetDB, -12)
    })

    it('has only the RTMP All items of program and preview on after connect', async () => {
      newManager()
      await connected()
      const rtmp = fake.obs.scenes['RTMP All']
      const enabled = () => Object.fromEntries(rtmp.map((i) => [i.sourceName, i.sceneItemEnabled]))
      // Wait for the end state (the syncs that follow the program and preview reads), not for a request count
      await waitFor(() => {
        const e = enabled()
        return e['RTMP 1'] && e['RTMP 2'] && !e['REC 1']
      }, { message: 'RTMP All end state' })
      await quiet()

      assert.deepEqual(enabled(), { 'RTMP 1': true, 'RTMP 2': true, 'REC 1': false })
      assert.ok(fake.requestsOf('SetSceneItemEnabled').every((r) => r.requestData.sceneName === 'RTMP All'))
    })

    it('turns every Blur filter off on connect and records that in the blur state file', async () => {
      fake.obs.filters['RTMP 1'].Blur = true
      newManager()
      await connected()
      // The state file is written before the filters change, so wait for the end state, not the file
      await waitFor(() => Object.values(fake.obs.enabled()).every((on) => on === false), { message: 'Blur filters off' })
      await quiet()
      assert.deepEqual(fake.obs.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmpDir, 'blur-state.json'), 'utf8')), { on: false, scene: 'Scene A', source: 'auto' })
    })

    it('starts the transition target at 0 dB when the preview source is at -inf', async () => {
      await startConnected({}, (obs) => { obs.inputs['RTMP 2'].volumeDb = -100 })
      assert.equal(manager.previewSources[0].status, 'RTMP 2\n-inf dB\nSilent\nMedia: paused')
      assert.equal(manager.transitionTargetDB, 0)
    })

    it('fires the priority update callback once connected', async () => {
      newManager()
      await connected()
      await waitFor(() => updates >= 1, { message: 'priority update' })
    })

    it('survives a studio-mode-off OBS (no preview scene)', async () => {
      fake.obs.studioMode = false
      newManager()
      await waitFor(() => manager.isConnected && manager.programSceneName === 'Scene A', { message: 'connect' })
      assert.equal(manager.previewSceneName, 'unknown')
      assert.deepEqual(manager.previewSources, [])
    })

    it('methods are inert while not connected', async () => {
      await fake.stop()
      newManager()
      assert.equal(manager.isConnected, false)
      await manager.nextPreviewScene()
      await manager.transition()
      await manager.nudgeProgramLouder()
      await manager.fetchSceneList()
      assert.equal(fake.requests.length, 0)
    })
  })

  describe('reconnecting', () => {
    it('keeps retrying until OBS appears', async () => {
      const port = fake.port
      await fake.stop()
      newManager()
      await new Promise((r) => setTimeout(r, 200)) // several failed attempts
      assert.equal(manager.isConnected, false)

      await fake.start(port)
      await connected()
      assert.equal(fake.identifyCount, 1)
    })

    it('marks itself disconnected when OBS drops, then reconnects and reloads state', async () => {
      await startConnected()
      const before = fake.identifyCount
      updates = 0

      fake.obs.program = 'Scene C'
      fake.obs.preview = 'Scene A'
      fake.dropClients()

      await waitFor(() => !manager.isConnected, { message: 'disconnect detected' })
      assert.equal(manager.programSceneName, 'unknown')
      assert.equal(manager.previewSceneName, 'unknown')
      await waitFor(() => updates >= 1, { message: 'priority update on disconnect' })

      await connected()
      assert.equal(fake.identifyCount, before + 1)
      assert.equal(manager.programSceneName, 'Scene C')
      assert.equal(manager.programSources[0].sourceName, 'REC 1')
      assert.equal(manager.previewSceneName, 'Scene A')
    })

    it('reconnects repeatedly across several drops', async () => {
      await startConnected()
      for (let i = 1; i <= 3; i++) {
        fake.dropClients()
        await waitFor(() => !manager.isConnected, { message: `drop ${i}` })
        await connected()
        assert.equal(fake.identifyCount, 1 + i)
      }
    })

    it('reconnects after the whole server restarts', async () => {
      await startConnected()
      const port = fake.port
      await fake.stop()
      await waitFor(() => !manager.isConnected, { message: 'disconnect' })
      await fake.start(port)
      await connected()
    })
  })

  describe('scene navigation', () => {
    it('nextPreviewScene / prevPreviewScene select the neighbouring scene by name', async () => {
      await startConnected() // preview is Scene B (index 2)

      await manager.nextPreviewScene()
      await waitFor(() => manager.previewSceneName === 'Scene C', { message: 'preview -> Scene C' })
      assert.deepEqual(fake.requestsOf('SetCurrentPreviewScene').map((r) => r.requestData), [{ sceneName: 'Scene C' }])

      await manager.prevPreviewScene()
      await waitFor(() => manager.previewSceneName === 'Scene B', { message: 'preview -> Scene B' })
      assert.equal(manager.previewSceneIndex, 2)
      // The sources are read after the name.
      await waitFor(() => manager.previewSources[0]?.sourceName === 'RTMP 2', { message: 'sources of Scene B' })
    })

    it('does not run past either end of the scene list', async () => {
      await startConnected()
      fake.emitEvent('CurrentPreviewSceneChanged', { sceneName: 'DSK 1' })
      await waitFor(() => manager.previewSceneName === 'DSK 1', { message: 'preview at last scene' })
      fake.requests.length = 0
      await manager.nextPreviewScene()

      fake.emitEvent('CurrentPreviewSceneChanged', { sceneName: 'RTMP All' })
      await waitFor(() => manager.previewSceneName === 'RTMP All', { message: 'preview at first scene' })
      await manager.prevPreviewScene()

      await new Promise((r) => setTimeout(r, 50))
      assert.equal(fake.requestsOf('SetCurrentPreviewScene').length, 0)
    })

    it('follows program scene changes made in OBS, including the RTMP All sync', async () => {
      await startConnected()
      fake.emitEvent('CurrentProgramSceneChanged', { sceneName: 'Scene C' })
      await waitFor(() => manager.programSources[0]?.sourceName === 'REC 1', { message: 'program change' })
      assert.equal(manager.programSceneName, 'Scene C')
      assert.equal(manager.programSceneIndex, 3)

      await waitFor(() => fake.obs.scenes['RTMP All'].find((i) => i.sourceName === 'REC 1').sceneItemEnabled, { message: 'REC 1 enabled in RTMP All' })
      await waitFor(() => !fake.obs.scenes['RTMP All'].find((i) => i.sourceName === 'RTMP 1').sceneItemEnabled, { message: 'RTMP 1 disabled in RTMP All' })
    })
  })

  describe('events from OBS', () => {
    it('InputVolumeChanged updates the preview or program source status, and ignores other inputs', async () => {
      await startConnected()
      updates = 0
      fake.emitEvent('InputVolumeChanged', { inputName: 'RTMP 2', inputVolumeDb: -9.5 })
      await waitFor(() => manager.previewSources[0].dB === -9.5, { message: 'preview dB' })
      assert.equal(manager.previewSources[0].status, 'RTMP 2\n-9.5 dB\nAudible\nMedia: paused')
      // Does not move the transition target (that would make a crossfade chase itself)
      assert.equal(manager.transitionTargetDB, -12)

      fake.emitEvent('InputVolumeChanged', { inputName: 'RTMP 1', inputVolumeDb: -3 })
      await waitFor(() => manager.programSources[0].dB === -3, { message: 'program dB' })
      await new Promise((r) => setTimeout(r, 1100)) // let the debounced update for the two events above fire

      const seen = updates
      fake.emitEvent('InputVolumeChanged', { inputName: 'REC 1', inputVolumeDb: -1 })
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(updates, seen)
    })

    it('InputMuteStateChanged updates the preview or program source status', async () => {
      await startConnected()
      fake.emitEvent('InputMuteStateChanged', { inputName: 'RTMP 2', inputMuted: true })
      await waitFor(() => manager.previewSources[0].muted === true, { message: 'preview muted' })
      assert.equal(manager.previewSources[0].status, 'RTMP 2\n-12.0 dB\nAudible\nMedia: paused\nOBS mute on (does not silence the stream)')

      fake.emitEvent('InputMuteStateChanged', { inputName: 'RTMP 1', inputMuted: true })
      await waitFor(() => manager.programSources[0].muted === true, { message: 'program muted' })
    })

    it('throttles priority updates: first is immediate, a burst is collapsed to one delayed update', async () => {
      await startConnected()
      await waitFor(() => updates >= 1)
      await new Promise((r) => setTimeout(r, 1100)) // let the throttle window pass
      updates = 0
      fake.emitEvent('InputVolumeChanged', { inputName: 'RTMP 2', inputVolumeDb: -1 })
      await waitFor(() => updates === 1, { message: 'immediate update' })
      fake.emitEvent('InputVolumeChanged', { inputName: 'RTMP 2', inputVolumeDb: -2 })
      fake.emitEvent('InputVolumeChanged', { inputName: 'RTMP 2', inputVolumeDb: -3 })
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(updates, 1)
      await waitFor(() => updates === 2, { message: 'delayed update' })
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(updates, 2)
    })
  })

  describe('volume and silence requests', () => {
    it('setPreviewSourceVolume sets the preview fader and the transition target', async () => {
      await startConnected()
      await manager.setPreviewSourceVolume(-15)
      assert.deepEqual(fake.requestsOf('SetInputVolume').map((r) => r.requestData), [{ inputName: 'RTMP 2', inputVolumeDb: -15 }])
      assert.equal(manager.transitionTargetDB, -15)
    })

    it('setPreviewSourceVolume only moves the target when the preview source sits at the fade floor', async () => {
      await startConnected({}, (obs) => { obs.inputs['RTMP 2'].volumeDb = -100 })
      await manager.setPreviewSourceVolume(-15)
      assert.equal(fake.requestsOf('SetInputVolume').length, 0)
      assert.equal(manager.transitionTargetDB, -15)
    })

    it('mutePreviewSource puts the preview fader at -inf (never OBS mute)', async () => {
      await startConnected()
      assert.deepEqual(await manager.mutePreviewSource(), { silenced: ['RTMP 2'], shared: [], failed: [] })
      assert.deepEqual(fake.requestsOf('SetInputVolume').map((r) => r.requestData), [{ inputName: 'RTMP 2', inputVolumeMul: 0 }])
      assert.equal(fake.requestsOf('SetInputMute').length, 0)
      assert.equal(fake.obs.inputs['RTMP 2'].volumeDb, -100)
    })

    it('unmutePreviewSource lifts a -inf preview source to the transition target and clears an OBS mute', async () => {
      await startConnected({}, (obs) => { Object.assign(obs.inputs['RTMP 2'], { volumeDb: -100, muted: true }) })
      manager.transitionTargetDB = -15
      const result = await manager.unmutePreviewSource()
      assert.deepEqual(result, { sourceName: 'RTMP 2', movedTo: -15, currentDB: -15, muteCleared: true })
      assert.deepEqual(fake.requests.map((r) => [r.requestType, r.requestData]), [
        ['SetInputMute', { inputName: 'RTMP 2', inputMuted: false }],
        ['SetInputVolume', { inputName: 'RTMP 2', inputVolumeDb: -15 }],
      ])
    })

    it('unmutePreviewSource leaves a source that is already audible where it is', async () => {
      await startConnected()
      const result = await manager.unmutePreviewSource()
      assert.deepEqual(result, { sourceName: 'RTMP 2', movedTo: null, currentDB: -12, muteCleared: false })
      assert.equal(fake.requests.length, 0)
    })

    it('nudgeProgram{Softer,Louder} move the program fader by 0.5 dB each press', async () => {
      await startConnected()
      assert.equal(await manager.nudgeProgramSofter(), null)
      await manager.nudgeProgramLouder()
      await manager.nudgeProgramLouder()
      assert.deepEqual(fake.requestsOf('SetInputVolume').map((r) => r.requestData), [
        { inputName: 'RTMP 1', inputVolumeDb: -6.5 },
        { inputName: 'RTMP 1', inputVolumeDb: -6 },
        { inputName: 'RTMP 1', inputVolumeDb: -5.5 },
      ])
      assert.equal(manager.transitionTargetDB, -12) // program nudges never touch the target
    })

    it('a program nudge that would pass the OBS floor goes to -inf, and further softer presses say so', async () => {
      await startConnected()
      manager.programSources[0].dB = -99.7
      assert.equal(await manager.nudgeProgramSofter(), null)
      assert.deepEqual(fake.requestsOf('SetInputVolume').map((r) => r.requestData), [{ inputName: 'RTMP 1', inputVolumeMul: 0 }])
      assert.equal(manager.programSources[0].dB, -100)

      assert.equal(await manager.nudgeProgramSofter(), 'Program source is already at -inf.')
      assert.equal(fake.requestsOf('SetInputVolume').length, 1)
    })

    it('reports OBS rejecting a program volume change and keeps the stored level', async () => {
      await startConnected()
      fake.failRequest('SetInputVolume', 300, 'synthetic rejection')
      const message = await manager.nudgeProgramLouder()
      assert.match(message, /OBS rejected the program volume change: .*synthetic rejection/)
      assert.equal(manager.programSources[0].dB, -6)
    })

    it('nudgePreview{Softer,Louder} move the preview fader and the transition target by 0.5 dB', async () => {
      await startConnected()
      await manager.nudgePreviewLouder()
      await waitFor(() => fake.requestsOf('SetInputVolume').length === 1)
      assert.equal(manager.transitionTargetDB, -11.5)
      await manager.nudgePreviewSofter()
      await manager.nudgePreviewSofter()
      await waitFor(() => fake.requestsOf('SetInputVolume').length === 3)
      assert.deepEqual(fake.requestsOf('SetInputVolume').map((r) => r.requestData), [
        { inputName: 'RTMP 2', inputVolumeDb: -11.5 },
        { inputName: 'RTMP 2', inputVolumeDb: -12 },
        { inputName: 'RTMP 2', inputVolumeDb: -12.5 },
      ])
      assert.equal(manager.transitionTargetDB, -12.5)
    })

    it('preview nudges move only the target while the preview source is at the fade floor', async () => {
      await startConnected({}, (obs) => { obs.inputs['RTMP 2'].volumeDb = -100 })
      await manager.nudgePreviewLouder()
      await manager.nudgePreviewSofter()
      await manager.nudgePreviewSofter()
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(fake.requestsOf('SetInputVolume').length, 0)
      assert.equal(manager.transitionTargetDB, -0.5)
    })
  })

  describe('media controls', () => {
    it('playPausePreviewSource pauses a playing source and plays a paused one', async () => {
      await startConnected()
      fake.obs.inputs['RTMP 2'].mediaState = 'OBS_MEDIA_STATE_PLAYING'
      await manager.playPausePreviewSource()
      await waitFor(() => fake.requestsOf('TriggerMediaInputAction').length === 1)
      fake.obs.inputs['RTMP 2'].mediaState = 'OBS_MEDIA_STATE_PAUSED'
      await manager.playPausePreviewSource()
      await waitFor(() => fake.requestsOf('TriggerMediaInputAction').length === 2)
      assert.deepEqual(fake.requestsOf('TriggerMediaInputAction').map((r) => r.requestData), [
        { inputName: 'RTMP 2', mediaAction: PAUSE },
        { inputName: 'RTMP 2', mediaAction: PLAY },
      ])
      assert.ok(fake.requestsOf('GetMediaInputStatus').length >= 2)
    })

    it('playPauseProgramSource acts on the program source', async () => {
      await startConnected() // RTMP 1 is playing
      await manager.playPauseProgramSource()
      await waitFor(() => fake.requestsOf('TriggerMediaInputAction').length === 1)
      assert.deepEqual(fake.requestsOf('TriggerMediaInputAction')[0].requestData, { inputName: 'RTMP 1', mediaAction: PAUSE })
    })

    for (const [method, source] of [['reloadPreviewSource', 'RTMP 2'], ['reloadProgramSource', 'RTMP 1']]) {
      it(`${method} restarts ${source} and re-applies its settings`, async () => {
        await startConnected()
        await manager[method]()
        await waitFor(() => fake.requestsOf('SetInputSettings').length === 1)
        assert.deepEqual(fake.requests.map((r) => r.requestType).filter((t) => t !== 'GetMediaInputStatus'), ['GetInputSettings', 'TriggerMediaInputAction', 'SetInputSettings'])
        assert.deepEqual(fake.requestsOf('TriggerMediaInputAction')[0].requestData, { inputName: source, mediaAction: RESTART })
        assert.deepEqual(fake.requestsOf('SetInputSettings')[0].requestData, {
          inputName: source,
          inputSettings: fake.obs.inputs[source].settings,
        })
      })
    }

    it('retransformPreviewSource centres the source and scales to the nearer dimension (height)', async () => {
      await startConnected() // RTMP 2 is 1000x500: height is nearer 1080 -> scale 1080/500
      await manager.retransformPreviewSource()
      await waitFor(() => fake.requestsOf('SetSceneItemTransform').length === 1)
      assert.deepEqual(fake.requestsOf('GetSceneItemTransform')[0].requestData, { sceneName: 'Scene B', sceneItemId: 1 })
      assert.deepEqual(fake.requestsOf('SetSceneItemTransform')[0].requestData, {
        sceneName: 'Scene B',
        sceneItemId: 1,
        sceneItemTransform: { positionX: 960, positionY: 540, alignment: 0, scaleX: 1080 / 500, scaleY: 1080 / 500 },
      })
    })

    it('retransformPreviewSource scales to width when width is nearer 1920', async () => {
      await startConnected()
      fake.obs.inputs['RTMP 2'].transform = { sourceWidth: 1900, sourceHeight: 1000 }
      await manager.retransformPreviewSource()
      await waitFor(() => fake.requestsOf('SetSceneItemTransform').length === 1)
      const t = fake.requestsOf('SetSceneItemTransform')[0].requestData.sceneItemTransform
      assert.equal(t.scaleX, 1920 / 1900)
      assert.equal(t.scaleY, 1920 / 1900)
    })

    it('does nothing when the relevant scene has no media source', async () => {
      await startConnected()
      fake.obs.preview = 'Scene B'
      fake.obs.scenes['Scene B'].length = 0
      fake.emitEvent('CurrentPreviewSceneChanged', { sceneName: 'Scene B' })
      await waitFor(() => manager.previewSources.length === 0, { message: 'preview sources cleared' })
      fake.requests.length = 0
      await manager.playPausePreviewSource()
      await manager.reloadPreviewSource()
      await manager.retransformPreviewSource()
      await manager.mutePreviewSource()
      await manager.setPreviewSourceVolume(-5)
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(fake.requests.length, 0)
    })
  })

  describe('transition', () => {
    // Fast enough for a test; the fade logic is the production code
    function fastTransition() {
      manager.transitionVisualDelaySecs = 0.05
      manager.transitionCrossfadeDurationSecs = 0.2
    }
    const volumes = (name) => fake.requestsOf('SetInputVolume', (d) => d.inputName === name).map((r) => r.requestData)
    const settled = () => waitFor(() => fake.obs.inputs['RTMP 1'].volumeDb === -100, { message: 'old program silenced' })

    it('plays a local preview file, triggers the studio transition, then advances the timetable', async () => {
      await startConnected({ tt_transition_direction: 'advance' }, (obs) => { obs.preview = 'Scene C' })
      assert.equal(manager.previewSources[0].isLocal, true)
      manager.transitionTargetDB = -20 // preview REC 1 is already there: only the program fades
      fastTransition()
      manager.programSources[0].dB = -79 // two 0.5 dB steps from the fade floor

      await manager.transition()
      await waitFor(() => fake.requestsOf('TriggerHotkeyByKeySequence').length === 1, { message: 'timetable hotkey' })
      await settled()

      assert.deepEqual(fake.requestsOf('TriggerMediaInputAction')[0].requestData, { inputName: 'REC 1', mediaAction: PLAY })
      assert.equal(fake.requestsOf('TriggerStudioModeTransition').length, 1)
      assert.deepEqual(fake.requestsOf('TriggerHotkeyByKeySequence')[0].requestData, { keyId: 'OBS_KEY_NUMMINUS' })
      const order = fake.requests.map((r) => r.requestType)
      assert.ok(order.indexOf('TriggerMediaInputAction') < order.indexOf('TriggerStudioModeTransition'))
      assert.ok(order.indexOf('TriggerStudioModeTransition') < order.indexOf('TriggerHotkeyByKeySequence'))
    })

    it('fades preview up to the target and program down to the floor, then leaves the old program at -inf', async () => {
      await startConnected()
      fastTransition()
      manager.transitionTargetDB = -10 // preview is at -12: it waits for the curve to pass it
      manager.programSources[0].dB = -79 // program: near the fade floor

      await manager.transition()
      await settled()
      await waitFor(() => fake.obs.inputs['RTMP 2'].volumeDb === -10, { message: 'preview at target' })

      const up = volumes('RTMP 2').map((v) => v.inputVolumeDb)
      assert.ok(up.every((db, i) => db > (up[i - 1] ?? -12) && db <= -10), String(up))
      assert.equal(up.at(-1), -10)
      assert.deepEqual(volumes('RTMP 1'), [
        { inputName: 'RTMP 1', inputVolumeDb: -80 },
        { inputName: 'RTMP 1', inputVolumeMul: 0 }, // -inf, not mute and not a reset to 0 dB
      ])
      assert.equal(fake.requestsOf('SetInputMute').length, 0)
      await waitFor(() => fake.requestsOf('TriggerStudioModeTransition').length === 1)
    })

    it('goes straight to -inf for a program source already at the fade floor', async () => {
      await startConnected()
      fastTransition()
      manager.transitionTargetDB = -30 // preview is louder: no preview fade
      manager.programSources[0].dB = -90
      await manager.transition()
      await settled()
      assert.deepEqual(volumes('RTMP 1'), [{ inputName: 'RTMP 1', inputVolumeMul: 0 }])
      assert.equal(volumes('RTMP 2').length, 0)
    })

    it('lifts a -inf preview source to -80 dB and fades it up to the target', async () => {
      await startConnected({}, (obs) => { obs.inputs['RTMP 2'].volumeDb = -100 })
      fastTransition()
      manager.transitionTargetDB = -78
      manager.programSources[0].dB = -79
      await manager.transition()
      await settled()
      await waitFor(() => fake.obs.inputs['RTMP 2'].volumeDb === -78, { message: 'preview faded in' })
      const up = volumes('RTMP 2').map((v) => v.inputVolumeDb)
      assert.ok(up.every((db, i) => i === 0 || db > up[i - 1]), String(up))
      assert.deepEqual([up[0], up.at(-1)], [-80, -78])
    })

    it('does not lift a -inf preview source when the target is at or below the floor', async () => {
      await startConnected({}, (obs) => { obs.inputs['RTMP 2'].volumeDb = -100 })
      fastTransition()
      manager.transitionTargetDB = -85
      manager.programSources[0].dB = -79
      await manager.transition()
      await settled()
      assert.equal(volumes('RTMP 2').length, 0)
    })

    it('clears an OBS mute on the preview source before the fade (mute silences nothing)', async () => {
      await startConnected({}, (obs) => { obs.inputs['RTMP 2'].muted = true })
      fastTransition()
      manager.transitionTargetDB = -30
      manager.programSources[0].dB = -79
      await manager.transition()
      await settled()
      assert.deepEqual(fake.requestsOf('SetInputMute').map((r) => r.requestData), [{ inputName: 'RTMP 2', inputMuted: false }])
      assert.equal(fake.obs.inputs['RTMP 2'].muted, false)
    })

    it('skips the preview fade when the preview is already louder than the target', async () => {
      await startConnected()
      fastTransition()
      manager.transitionTargetDB = -30
      manager.programSources[0].dB = -79
      await manager.transition()
      await settled()
      await waitFor(() => fake.requestsOf('TriggerStudioModeTransition').length === 1)
      assert.equal(volumes('RTMP 2').length, 0)
    })

    it('ignores a second press while a transition is running, and accepts one afterwards', async () => {
      await startConnected()
      fastTransition()
      manager.transitionTargetDB = -30
      manager.programSources[0].dB = -79
      const first = await manager.transition()
      const second = await manager.transition()
      assert.equal(first.ignored, false)
      assert.deepEqual(second, { ignored: true, notice: 'A transition is already running.' })
      await settled()
      await waitFor(() => fake.requestsOf('TriggerHotkeyByKeySequence').length === 1)
      await new Promise((r) => setTimeout(r, 50)) // let the running flag clear
      assert.equal(fake.requestsOf('TriggerStudioModeTransition').length, 1)
      // This fake's Transition leaves the preview where it was: choose another scene, as Studio Mode's swap would.
      await fake.obs.call('SetCurrentPreviewScene', { sceneName: 'Scene A' })
      fake.emitEvent('CurrentPreviewSceneChanged', { sceneName: 'Scene A' })
      await waitFor(() => manager.previewSceneName === 'Scene A' && manager.previewSources.length === 1, { message: 'the new preview' })
      assert.equal((await manager.transition()).ignored, false)
      await waitFor(() => fake.requestsOf('TriggerStudioModeTransition').length === 2)
      await new Promise((r) => setTimeout(r, 100))
    })

    it('a disconnect with a fade write in flight ends the transition; a press after the reconnect is accepted', async () => {
      await startConnected()
      fastTransition()
      manager.transitionVisualDelaySecs = 0.5 // the held write is the second one: out before the trigger
      manager.transitionTargetDB = -30
      const call = fake.obs.call.bind(fake.obs)
      let writes = 0
      let held = false
      fake.obs.call = (req, data) => {
        if (req === 'SetInputVolume' && data.inputName === 'RTMP 1' && ++writes === 2) {
          held = true
          return new Promise(() => {}) // never answered
        }
        return call(req, data)
      }
      await manager.transition()
      await waitFor(() => held)
      fake.dropClients()
      await waitFor(() => fake.identifyCount === 2)
      await connected()
      await new Promise((r) => setTimeout(r, 300)) // longer than what was left of the fade
      assert.equal(writes, 2, 'no stale write on the new connection')
      assert.equal((await manager.transition()).ignored, false)
      await waitFor(() => fake.obs.inputs['RTMP 1'].volumeDb === -100 || fake.obs.inputs['RTMP 2'].volumeDb === -100)
      await quiet()
    })

    for (const steps of [1, 2]) {
      it(`a fade from ${-80 + steps * 0.5} dB with a disconnect and a quick reconnect writes nothing on the new connection`, async () => {
        await startConnected()
        manager.transitionCrossfadeDurationSecs = 2
        manager.transitionVisualDelaySecs = 1
        fake.obs.inputs['RTMP 1'].volumeDb = -80 + steps * 0.5
        manager.programSources[0].dB = -80 + steps * 0.5
        manager.transitionTargetDB = -12 + steps * 0.5
        await manager.transition()
        await waitFor(() => fake.requestsOf('SetInputVolume').length >= 1)
        fake.dropClients()
        await waitFor(() => fake.identifyCount === 2)
        await connected()
        await quiet()
        const writes = () => fake.requests.filter((r) => ['SetInputVolume', 'SetInputMute', 'TriggerStudioModeTransition'].includes(r.requestType))
        const before = writes().length
        await new Promise((r) => setTimeout(r, 2200)) // past the fade time and the visual delay
        assert.equal(writes().length, before)
        assert.equal(fake.requestsOf('TriggerStudioModeTransition').length, 0)

        // Dropped and pressed again at once: the old transition does not hold the guard.
        fake.requests.length = 0
        await manager.transition()
        await waitFor(() => fake.requestsOf('SetInputVolume').length >= 1)
        fake.dropClients()
        await waitFor(() => fake.identifyCount === 3)
        await connected()
        assert.equal((await manager.transition()).ignored, false)
        await new Promise((r) => setTimeout(r, 2200))
      })
    }

    it('requests pending at a disconnect are rejected without an unhandled rejection', async () => {
      await startConnected({ tt_transition_direction: 'advance' })
      let held = 0
      fake.obs.call = () => { held++; return new Promise(() => {}) }
      const commands = new CommandManager({ get: () => undefined }, manager, { streamListMsg: '' })
      commands.ready(new FakeChannel())
      const ids = ['upScene', 'downScene', 'prevLouder', 'prevSofter', 'prevPlayPause', 'prevReload', 'prevRetransform', 'progPlayPause', 'progReload', 'ttAdvance', 'ttRetract']
      for (const id of ids) commands.interact(buttonInteraction(id))
      commands.interact(selectInteraction('selectPreviewDB', ['-10']))
      for (const command of ['list_scenes', 'preview_volume', 'mute_preview']) {
        commands.interact(slashInteraction(command, { db: -10, muted: true }))
      }
      fake.emitEvent('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
      fake.emitEvent('CurrentPreviewSceneChanged', { sceneName: 'Scene A' })
      // Fader writes to one source go one at a time, so not every volume press is in flight at once.
      await waitFor(() => held >= 13, { message: 'requests in flight' })
      fake.dropClients()
      // Dropped again while the on-connect fetch is waiting.
      const before = held
      await waitFor(() => fake.identifyCount === 2 && held > before)
      fake.dropClients()
      await new Promise((r) => setTimeout(r, 100))
      commands.close()
    })

    it('does not start a local-play request for a non-local preview source', async () => {
      await startConnected()
      fastTransition()
      manager.transitionTargetDB = -30
      manager.programSources[0].dB = -79
      await manager.transition()
      await settled()
      assert.equal(fake.requestsOf('TriggerMediaInputAction').length, 0)
    })

    for (const [direction, key] of [['advance', 'OBS_KEY_NUMMINUS'], ['retract', 'OBS_KEY_NUMASTERISK']]) {
      it(`with tt_transition_direction=${direction}, a transition sends ${key}`, async () => {
        await startConnected({ tt_transition_direction: direction })
        fastTransition()
        manager.transitionTargetDB = -30
        manager.programSources[0].dB = -79
        await manager.transition()
        await waitFor(() => fake.requestsOf('TriggerHotkeyByKeySequence').length === 1)
        await settled()
        assert.deepEqual(fake.requestsOf('TriggerHotkeyByKeySequence')[0].requestData, { keyId: key })
      })
    }

    for (const [name, extra] of [['tt_transition_direction is none', { tt_transition_direction: 'none' }], ['transition_advance_enabled is false', { transition_advance_enabled: false }]]) {
      it(`sends no timetable hotkey when ${name}`, async () => {
        await startConnected(extra)
        fastTransition()
        manager.transitionTargetDB = -30
        manager.programSources[0].dB = -79
        await manager.transition()
        await settled()
        await waitFor(() => fake.requestsOf('TriggerStudioModeTransition').length === 1)
        await new Promise((r) => setTimeout(r, 50))
        assert.equal(fake.requestsOf('TriggerHotkeyByKeySequence').length, 0)
      })
    }
  })

  describe('timetable buttons', () => {
    for (const [direction, advanceKey, retractKey] of [
      ['advance', 'OBS_KEY_NUMMINUS', 'OBS_KEY_NUMASTERISK'],
      ['retract', 'OBS_KEY_NUMASTERISK', 'OBS_KEY_NUMMINUS'],
    ]) {
      it(`ttAdvance / ttRetract with tt_transition_direction=${direction}`, async () => {
        await startConnected({ tt_transition_direction: direction })
        await manager.ttAdvance()
        await manager.ttRetract()
        await waitFor(() => fake.requestsOf('TriggerHotkeyByKeySequence').length === 2)
        assert.deepEqual(fake.requestsOf('TriggerHotkeyByKeySequence').map((r) => r.requestData.keyId), [advanceKey, retractKey])
      })
    }

    it('send nothing when tt_transition_direction is none', async () => {
      await startConnected({ tt_transition_direction: 'none' })
      await manager.ttAdvance()
      await manager.ttRetract()
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(fake.requestsOf('TriggerHotkeyByKeySequence').length, 0)
    })
  })

  describe('setup that OBS refuses or does not answer', () => {
    for (const [how, requestTimeoutMs, arrange] of [
      ['refused', 5000, (again) => (req, data, call) => again() ? Promise.reject(Object.assign(new Error('synthetic refusal'), { code: 600 })) : call(req, data)],
      ['unanswered', 100, (again) => (req, data, call) => again() ? new Promise(() => {}) : call(req, data)],
    ]) {
      it(`a ${how} request drops the connection and the reconnect finishes the setup`, async () => {
        const call = fake.obs.call.bind(fake.obs)
        let failures = 2
        const respond = arrange(() => failures-- > 0)
        fake.obs.call = (req, data) => req === 'GetCurrentProgramScene' ? respond(req, data, call) : call(req, data)
        manager = new ObsManager(config(), () => {}, { reconnectIntervalMs: 50, requestTimeoutMs })
        await connected()
        assert.equal(fake.identifyCount, 3)
      })
    }
  })

  describe('a preview that setup could not read', () => {
    for (const [how, arrange] of [
      ['refused', () => Promise.reject(Object.assign(new Error('506 studio mode is not active'), { code: 506 }))],
      ['unanswered', () => new Promise(() => {})],
    ]) {
      it(`a ${how} preview request: one connection, the press is refused, a later press fades`, async () => {
        const call = fake.obs.call.bind(fake.obs)
        let failing = true
        fake.obs.call = (req, data) => failing && req === 'GetCurrentPreviewScene' ? arrange() : call(req, data)
        manager = new ObsManager(config(), () => {}, { reconnectIntervalMs: 50, requestTimeoutMs: 100 })
        await waitFor(() => manager.isConnected && manager.programSources.length > 0)
        await new Promise((r) => setTimeout(r, 300))
        assert.equal(fake.identifyCount, 1)
        fake.requests.length = 0
        manager.transitionCrossfadeDurationSecs = 0.2
        manager.transitionVisualDelaySecs = 0
        assert.equal((await manager.transition()).ignored, true)
        await new Promise((r) => setTimeout(r, 300))
        assert.deepEqual(fake.requests.filter((r) => !r.requestType.startsWith('Get')), [])
        failing = false
        assert.equal((await manager.transition()).ignored, true)
        await waitFor(() => manager.previewSources.length > 0)
        assert.equal((await manager.transition()).ignored, false)
        await waitFor(() => fake.obs.inputs['RTMP 1'].volumeDb === -100)
      })
    }
  })

  describe('a scene name that setup gets late (#30)', () => {
    // Answers the first name request of a side at once, but delivers it only on release.
    function holdName(request) {
      const call = fake.obs.call.bind(fake.obs)
      const held = { release: null }
      fake.obs.call = async (req, data) => {
        const answer = await call(req, data)
        if (req === request && !held.release) await new Promise((resolve) => { held.release = resolve })
        return answer
      }
      return held
    }

    for (const [side, request, other, written, untouched] of [
      ['preview', 'GetCurrentPreviewScene', 'program', 'REC 1', 'RTMP 2'],
      ['program', 'GetCurrentProgramScene', 'preview', 'REC 1', 'RTMP 1'],
    ]) {
      it(`a newer ${side} scene is kept, and the next transition fades its source`, async () => {
        const held = holdName(request)
        newManager()
        await waitFor(() => held.release)
        fake.obs[side] = 'Scene C'
        fake.emitEvent(`CurrentP${side.slice(1)}SceneChanged`, { sceneName: 'Scene C' })
        await waitFor(() => manager[`${side}Sources`][0]?.sourceName === 'REC 1')
        held.release()
        await waitFor(() => manager[`${other}Sources`].length > 0)
        await quiet()
        assert.equal(manager[`${side}SceneName`], 'Scene C')
        assert.deepEqual(manager[`${side}Sources`].map((s) => s.sourceName), ['REC 1'])

        fake.requests.length = 0
        manager.transitionCrossfadeDurationSecs = 0.2
        manager.transitionVisualDelaySecs = 0
        manager.transitionTargetDB = -10
        await (await manager.transition()).failure
        const names = fake.requestsOf('SetInputVolume').map((r) => r.requestData.inputName)
        assert.ok(names.includes(written), `writes: ${names}`)
        assert.ok(!names.includes(untouched), `writes: ${names}`)
      })
    }

    it('a late program name after SceneTransitionEnded does not replace a newer program scene', async () => {
      await startConnected()
      const held = holdName('GetCurrentProgramScene')
      fake.emitEvent('SceneTransitionEnded', {})
      await waitFor(() => held.release)
      fake.obs.program = 'Scene C'
      fake.emitEvent('CurrentProgramSceneChanged', { sceneName: 'Scene C' })
      await waitFor(() => manager.programSceneName === 'Scene C')
      held.release()
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(manager.programSceneName, 'Scene C')
    })
  })

  describe('a scene pair that changes during a transition (#30)', () => {
    // Program RTMP 1 at -6 dB, preview RTMP 2 at -12 dB, target -10 dB.
    async function press({ fadeSecs = 1, delaySecs = 0.3, prepare } = {}) {
      if (!manager) await startConnected({ tt_transition_direction: 'advance' }, prepare)
      manager.transitionCrossfadeDurationSecs = fadeSecs
      manager.transitionVisualDelaySecs = delaySecs
      manager.transitionTargetDB = -10
      return manager.transition()
    }
    const level = (name) => fake.obs.inputs[name].volumeDb
    const fading = () => waitFor(() => level('RTMP 1') < -6)
    const triggers = () => fake.requestsOf('TriggerStudioModeTransition').length
    const changePreview = () => fake.obs.call('SetCurrentPreviewScene', { sceneName: 'Scene C' })
    const changeProgram = (name) => {
      fake.obs.program = name
      fake.emitEvent('CurrentProgramSceneChanged', { sceneName: name })
    }
    async function assertStopped(notice) {
      assert.equal(level('RTMP 1'), -6)
      assert.equal(level('RTMP 2'), -12)
      assert.equal(fake.requestsOf('TriggerHotkeyByKeySequence').length, 0)
      assert.match(notice, /^Transition stopped: /)
      const sent = fake.requestsOf('SetInputVolume').length
      await new Promise((r) => setTimeout(r, 300))
      assert.equal(fake.requestsOf('SetInputVolume').length, sent, 'no write after the stop')
    }

    it('a preview change before the trigger: no trigger, both levels back, one message; a second press works', async () => {
      const { failure } = await press()
      await fading()
      await changePreview()
      const notice = await failure
      assert.equal(triggers(), 0)
      await assertStopped(notice)
      assert.match(notice, /preview scene changed/)
      assert.equal(level('REC 1'), -20)

      const again = await press({ fadeSecs: 0.2, delaySecs: 0 })
      assert.equal(again.ignored, false)
      assert.equal(await again.failure, null)
      assert.equal(triggers(), 1)
      assert.equal(level('RTMP 1'), -100)
    })

    it('a program change to another scene before the trigger: neither source of the pair stays up', async () => {
      const { failure } = await press()
      await fading()
      changeProgram('Scene C')
      const notice = await failure
      assert.equal(triggers(), 0)
      assert.match(notice, /program scene changed.*RTMP 1 and RTMP 2 are not on program/)
      await waitFor(() => level('RTMP 1') === -100 && level('RTMP 2') === -100, { message: 'both at -inf' })
    })

    it('OBS switching to the incoming scene by itself: no trigger, and the crossfade finishes', async () => {
      const { failure } = await press({ fadeSecs: 0.5 })
      await fading()
      changeProgram('Scene B')
      const notice = await failure
      assert.equal(triggers(), 0)
      assert.equal(level('RTMP 1'), -100)
      assert.equal(level('RTMP 2'), -10)
      assert.match(notice, /already switched/)
    })

    for (const [name, fadeSecs] of [['during the fades', 1], ['after the fades have ended', 0.05]]) {
      it(`a refused trigger ${name}: both levels back and one message; a second press works`, async () => {
        fake.failRequest('TriggerStudioModeTransition', 506, 'studio mode is not active')
        const { failure } = await press({ fadeSecs })
        const notice = await failure
        assert.equal(triggers(), 1)
        await assertStopped(notice)
        assert.match(notice, /studio mode is not active/)
        assert.equal((await press({ fadeSecs: 0.05, delaySecs: 0 })).ignored, false)
      })
    }

    it('a local incoming source at -inf goes back to -inf', async () => {
      fake.failRequest('TriggerStudioModeTransition', 506)
      const { failure } = await press({ prepare: (obs) => { obs.preview = 'Scene C'; obs.inputs['REC 1'].volumeDb = -100 } })
      await failure
      assert.equal(level('REC 1'), -100)
      assert.equal(level('RTMP 1'), -6)
    })

    it('a refused level restore is reported and does not leave the guard on', async () => {
      fake.failRequest('TriggerStudioModeTransition', 506)
      const call = fake.obs.call.bind(fake.obs)
      fake.obs.call = (req, data) => req === 'SetInputVolume' && data.inputName === 'RTMP 1' && data.inputVolumeDb === -6
        ? Promise.reject(Object.assign(new Error('synthetic restore refusal'), { code: 500 }))
        : call(req, data)
      const { failure } = await press()
      const notice = await failure
      assert.match(notice, /RTMP 1 \(synthetic restore refusal\)/)
      assert.equal(level('RTMP 2'), -10, 'with the program level refused, the incoming source is not lowered')
      assert.equal((await press({ delaySecs: 0 })).ignored, false)
    })

    // OBS answers the final program read (the second after the press) at once; the reply arrives on release.
    function holdFinalRead() {
      const call = fake.obs.call.bind(fake.obs)
      const held = { release: null }
      let reads = 0
      fake.obs.call = async (req, data) => {
        const answer = await call(req, data)
        if (req === 'GetCurrentProgramScene' && ++reads === 2) await new Promise((resolve) => { held.release = resolve })
        return answer
      }
      return held
    }

    it('one cut while the final program read is pending: the scene on air is up, one notice', async () => {
      await startConnected({ tt_transition_direction: 'advance' })
      const held = holdFinalRead()
      const { failure } = await press({ fadeSecs: 0.2, delaySecs: 0.05 })
      await waitFor(() => held.release)
      assert.equal(level('RTMP 1'), -100)
      changeProgram('Scene A')
      await waitFor(() => manager.programSceneName === 'Scene A')
      held.release()
      assert.match(await failure, /^Transition stopped: the program is not on the incoming scene\. RTMP 1 and RTMP 2 are both up/)
      assert.equal(level('RTMP 1'), -6)
      assert.equal(level('RTMP 2'), -10)
    })

    it('the program event for the incoming scene arrives while the final read is pending: no raise, no notice', async () => {
      await startConnected({ tt_transition_direction: 'advance' })
      const call = fake.obs.call.bind(fake.obs)
      // OBS switches, and its event comes later.
      fake.obs.call = async (req, data) => {
        if (req !== 'TriggerStudioModeTransition') return call(req, data)
        fake.obs.program = fake.obs.preview
        return {}
      }
      const held = holdFinalRead()
      const { failure } = await press({ fadeSecs: 0.2, delaySecs: 0.05 })
      await waitFor(() => held.release)
      const writes = fake.requestsOf('SetInputVolume').length
      fake.emitEvent('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
      await waitFor(() => manager.programSceneName === 'Scene B')
      held.release()
      assert.equal(await failure, null)
      assert.equal(fake.requestsOf('SetInputVolume').length, writes)
      assert.equal(level('RTMP 1'), -100)
    })

    it('a preview change after the trigger changes nothing', async () => {
      const { failure } = await press({ fadeSecs: 0.5, delaySecs: 0.05 })
      await waitFor(() => triggers() === 1)
      await changePreview()
      assert.equal(await failure, null)
      assert.equal(level('RTMP 1'), -100)
      assert.equal(level('RTMP 2'), -10)
    })
  })

  describe('fetchSceneList', () => {
    it('returns and stores the scene list from GetSceneList', async () => {
      await startConnected()
      const scenes = await manager.fetchSceneList()
      assert.deepEqual(scenes.map((s) => s.sceneName), ['RTMP All', 'Scene A', 'Scene B', 'Scene C', 'DSK 1'])
      assert.equal(fake.requestsOf('GetSceneList').length, 1)
    })
  })
})

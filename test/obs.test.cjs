const { describe, it, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const { ObsManager } = require('../obs.cjs')
const { FakeObsServer } = require('./fakes/obs-server.cjs')
const { waitFor, fakeNconf, quietConsole } = require('./helpers.cjs')

const PLAY = 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY'
const PAUSE = 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE'
const RESTART = 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART'

describe('ObsManager against a fake obs-websocket v5 server', () => {
  let fake
  let manager
  let updates

  function config(extra = {}) {
    return fakeNconf({ obs_hub_ws_address: fake.url, tt_transition_direction: 'advance', ...extra })
  }

  function newManager(extra = {}) {
    manager = new ObsManager(config(extra), () => { updates++ }, { reconnectIntervalMs: 50 })
    return manager
  }

  /** Waits until the on-connect fetch has finished (scenes, program and preview loaded). */
  async function connected() {
    await waitFor(
      () => manager.isConnected && manager.previewSceneName === fake.model.preview && manager.previewSources.length > 0 && manager.programSources.length > 0,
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

  async function startConnected(extra = {}) {
    newManager(extra)
    await connected()
    await quiet()
    fake.requests.length = 0 // tests assert only on what the call under test sends
    return manager
  }

  beforeEach(async () => {
    quietConsole()
    updates = 0
    fake = new FakeObsServer()
    await fake.start()
  })

  afterEach(async () => {
    manager?.close()
    manager = null
    await fake.stop()
    mock.restoreAll()
  })

  describe('connecting', () => {
    it('loads scenes, program and preview scenes and their ffmpeg sources', async () => {
      newManager()
      await connected()

      assert.deepEqual(manager.scenes.map((s) => s.sceneName), ['RTMP All', 'Scene A', 'Scene B', 'Scene C'])
      assert.equal(manager.programSceneName, 'Scene A')
      assert.equal(manager.previewSceneName, 'Scene B')
      assert.equal(manager.programSceneIndex, 1)
      assert.equal(manager.previewSceneIndex, 2)

      // Only ffmpeg_source items are sources: the browser_source overlay is ignored
      assert.deepEqual(manager.programSources.map((s) => s.sourceName), ['stream-a'])
      const [prog] = manager.programSources
      assert.equal(prog.dB, -6)
      assert.equal(prog.muted, false)
      assert.equal(prog.isLocal, false)
      assert.equal(prog.status, 'stream-a\n-6.0 dB\nUnmuted')

      const [prev] = manager.previewSources
      assert.equal(prev.sourceName, 'stream-b')
      assert.equal(prev.status, 'stream-b\n-12.0 dB\nUnmuted')
      // The transition target follows the preview source's volume
      assert.equal(manager.transitionTargetDB, -12)
    })

    it('hides all RTMP All items on connect, then enables only those in program/preview', async () => {
      newManager()
      await connected()
      await waitFor(() => fake.requestsOf('SetSceneItemEnabled').length >= 6, { message: 'RTMP All sync' })

      assert.deepEqual(manager.rtmpAllSources.map((s) => s.sourceName), ['stream-a', 'stream-b', 'stream-c'])
      const rtmp = fake.scene('RTMP All')
      const enabled = Object.fromEntries(rtmp.items.map((i) => [i.sourceName, i.enabled]))
      assert.deepEqual(enabled, { 'stream-a': true, 'stream-b': true, 'stream-c': false })
      assert.ok(fake.requestsOf('SetSceneItemEnabled').every((r) => r.requestData.sceneName === 'RTMP All'))
    })

    it('fires the priority update callback once connected', async () => {
      newManager()
      await connected()
      await waitFor(() => updates >= 1, { message: 'priority update' })
    })

    it('survives a studio-mode-off OBS (no preview scene)', async () => {
      fake.model.studioMode = false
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

      fake.model.program = 'Scene C'
      fake.model.preview = 'Scene A'
      fake.dropClients()

      await waitFor(() => !manager.isConnected, { message: 'disconnect detected' })
      assert.equal(manager.programSceneName, 'unknown')
      assert.equal(manager.previewSceneName, 'unknown')
      await waitFor(() => updates >= 1, { message: 'priority update on disconnect' })

      await connected()
      assert.equal(fake.identifyCount, before + 1)
      assert.equal(manager.programSceneName, 'Scene C')
      assert.equal(manager.programSources[0].sourceName, 'stream-c')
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
      assert.equal(manager.previewSources[0].sourceName, 'stream-b')
    })

    it('does not run past either end of the scene list', async () => {
      await startConnected()
      fake.emitEvent('CurrentPreviewSceneChanged', { sceneName: 'Scene C' })
      await waitFor(() => manager.previewSceneName === 'Scene C', { message: 'preview at last scene' })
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
      await waitFor(() => manager.programSceneName === 'Scene C', { message: 'program change' })
      assert.equal(manager.programSceneIndex, 3)
      assert.equal(manager.programSources[0].sourceName, 'stream-c')

      await waitFor(() => fake.scene('RTMP All').items.find((i) => i.sourceName === 'stream-c').enabled, { message: 'stream-c enabled in RTMP All' })
      await waitFor(() => !fake.scene('RTMP All').items.find((i) => i.sourceName === 'stream-a').enabled, { message: 'stream-a disabled in RTMP All' })
    })
  })

  describe('events from OBS', () => {
    it('InputVolumeChanged updates the preview or program source status, and ignores other inputs', async () => {
      await startConnected()
      updates = 0
      fake.emitEvent('InputVolumeChanged', { inputName: 'stream-b', inputVolumeDb: -9.5 })
      await waitFor(() => manager.previewSources[0].dB === -9.5, { message: 'preview dB' })
      assert.equal(manager.previewSources[0].status, 'stream-b\n-9.5 dB\nUnmuted')
      // Does not move the transition target (that would make a crossfade chase itself)
      assert.equal(manager.transitionTargetDB, -12)

      fake.emitEvent('InputVolumeChanged', { inputName: 'stream-a', inputVolumeDb: -3 })
      await waitFor(() => manager.programSources[0].dB === -3, { message: 'program dB' })

      const seen = updates
      fake.emitEvent('InputVolumeChanged', { inputName: 'stream-c', inputVolumeDb: -1 })
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(updates, seen)
    })

    it('InputMuteStateChanged updates the preview or program source status', async () => {
      await startConnected()
      fake.emitEvent('InputMuteStateChanged', { inputName: 'stream-b', inputMuted: true })
      await waitFor(() => manager.previewSources[0].muted === true, { message: 'preview muted' })
      assert.equal(manager.previewSources[0].status, 'stream-b\n-12.0 dB\nMuted')

      fake.emitEvent('InputMuteStateChanged', { inputName: 'stream-a', inputMuted: true })
      await waitFor(() => manager.programSources[0].muted === true, { message: 'program muted' })
    })

    it('throttles priority updates: first is immediate, a burst is collapsed to one delayed update', async () => {
      await startConnected()
      await waitFor(() => updates >= 1)
      await new Promise((r) => setTimeout(r, 1100)) // let the throttle window pass
      updates = 0
      fake.emitEvent('InputVolumeChanged', { inputName: 'stream-b', inputVolumeDb: -1 })
      await waitFor(() => updates === 1, { message: 'immediate update' })
      fake.emitEvent('InputVolumeChanged', { inputName: 'stream-b', inputVolumeDb: -2 })
      fake.emitEvent('InputVolumeChanged', { inputName: 'stream-b', inputVolumeDb: -3 })
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(updates, 1)
      await waitFor(() => updates === 2, { message: 'delayed update' })
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(updates, 2)
    })
  })

  describe('volume and mute requests', () => {
    it('setPreviewSourceVolume sets the preview source and the transition target', async () => {
      await startConnected()
      await manager.setPreviewSourceVolume(-15)
      await waitFor(() => fake.requestsOf('SetInputVolume').length === 1)
      assert.deepEqual(fake.requestsOf('SetInputVolume')[0].requestData, { inputName: 'stream-b', inputVolumeDb: -15 })
      assert.equal(manager.transitionTargetDB, -15)
    })

    it('mutePreviewSource / unmutePreviewSource set the preview source mute state', async () => {
      await startConnected()
      await manager.mutePreviewSource()
      await manager.unmutePreviewSource()
      await waitFor(() => fake.requestsOf('SetInputMute').length === 2)
      assert.deepEqual(fake.requestsOf('SetInputMute').map((r) => r.requestData), [
        { inputName: 'stream-b', inputMuted: true },
        { inputName: 'stream-b', inputMuted: false },
      ])
    })

    it('nudgeProgram{Softer,Louder} move the program source by 0.5 dB each press', async () => {
      await startConnected()
      await manager.nudgeProgramSofter()
      await waitFor(() => manager.programSources[0].dB === -6.5)
      await manager.nudgeProgramLouder()
      await manager.nudgeProgramLouder()
      await waitFor(() => fake.requestsOf('SetInputVolume').length === 3)
      assert.deepEqual(fake.requestsOf('SetInputVolume').map((r) => r.requestData), [
        { inputName: 'stream-a', inputVolumeDb: -6.5 },
        { inputName: 'stream-a', inputVolumeDb: -6 },
        { inputName: 'stream-a', inputVolumeDb: -5.5 },
      ])
      assert.equal(manager.transitionTargetDB, -12) // program nudges never touch the target
    })

    it('nudgePreview{Softer,Louder} move the preview source and the transition target by 0.5 dB', async () => {
      await startConnected()
      await manager.nudgePreviewLouder()
      await waitFor(() => fake.requestsOf('SetInputVolume').length === 1)
      assert.equal(manager.transitionTargetDB, -11.5)
      await manager.nudgePreviewSofter()
      await manager.nudgePreviewSofter()
      await waitFor(() => fake.requestsOf('SetInputVolume').length === 3)
      assert.deepEqual(fake.requestsOf('SetInputVolume').map((r) => r.requestData), [
        { inputName: 'stream-b', inputVolumeDb: -11.5 },
        { inputName: 'stream-b', inputVolumeDb: -12 },
        { inputName: 'stream-b', inputVolumeDb: -12.5 },
      ])
      assert.equal(manager.transitionTargetDB, -12.5)
    })
  })

  describe('media controls', () => {
    it('playPausePreviewSource pauses a playing source and plays a paused one', async () => {
      await startConnected()
      fake.input('stream-b').mediaState = 'OBS_MEDIA_STATE_PLAYING'
      await manager.playPausePreviewSource()
      await waitFor(() => fake.requestsOf('TriggerMediaInputAction').length === 1)
      fake.input('stream-b').mediaState = 'OBS_MEDIA_STATE_PAUSED'
      await manager.playPausePreviewSource()
      await waitFor(() => fake.requestsOf('TriggerMediaInputAction').length === 2)
      assert.deepEqual(fake.requestsOf('TriggerMediaInputAction').map((r) => r.requestData), [
        { inputName: 'stream-b', mediaAction: PAUSE },
        { inputName: 'stream-b', mediaAction: PLAY },
      ])
      assert.equal(fake.requestsOf('GetMediaInputStatus').length, 2)
    })

    it('playPauseProgramSource acts on the program source', async () => {
      await startConnected() // stream-a is playing
      await manager.playPauseProgramSource()
      await waitFor(() => fake.requestsOf('TriggerMediaInputAction').length === 1)
      assert.deepEqual(fake.requestsOf('TriggerMediaInputAction')[0].requestData, { inputName: 'stream-a', mediaAction: PAUSE })
    })

    for (const [method, source] of [['reloadPreviewSource', 'stream-b'], ['reloadProgramSource', 'stream-a']]) {
      it(`${method} restarts ${source} and re-applies its settings`, async () => {
        await startConnected()
        await manager[method]()
        await waitFor(() => fake.requestsOf('SetInputSettings').length === 1)
        assert.deepEqual(fake.requests.map((r) => r.requestType), ['GetInputSettings', 'TriggerMediaInputAction', 'SetInputSettings'])
        assert.deepEqual(fake.requestsOf('TriggerMediaInputAction')[0].requestData, { inputName: source, mediaAction: RESTART })
        assert.deepEqual(fake.requestsOf('SetInputSettings')[0].requestData, {
          inputName: source,
          inputSettings: fake.input(source).settings,
        })
      })
    }

    it('retransformPreviewSource centres the source and scales to the nearer dimension (height)', async () => {
      await startConnected() // stream-b is 1000x500: height is nearer 1080 -> scale 1080/500
      await manager.retransformPreviewSource()
      await waitFor(() => fake.requestsOf('SetSceneItemTransform').length === 1)
      assert.deepEqual(fake.requestsOf('GetSceneItemTransform')[0].requestData, { sceneName: 'Scene B', sceneItemId: 20 })
      assert.deepEqual(fake.requestsOf('SetSceneItemTransform')[0].requestData, {
        sceneName: 'Scene B',
        sceneItemId: 20,
        sceneItemTransform: { positionX: 960, positionY: 540, alignment: 0, scaleX: 1080 / 500, scaleY: 1080 / 500 },
      })
    })

    it('retransformPreviewSource scales to width when width is nearer 1920', async () => {
      await startConnected()
      fake.input('stream-b').transform = { sourceWidth: 1900, sourceHeight: 1000 }
      await manager.retransformPreviewSource()
      await waitFor(() => fake.requestsOf('SetSceneItemTransform').length === 1)
      const t = fake.requestsOf('SetSceneItemTransform')[0].requestData.sceneItemTransform
      assert.equal(t.scaleX, 1920 / 1900)
      assert.equal(t.scaleY, 1920 / 1900)
    })

    it('does nothing when the relevant scene has no media source', async () => {
      await startConnected()
      fake.model.preview = 'Scene B'
      fake.scene('Scene B').items.length = 0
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
    function fastTransition() {
      manager.transitionVisualDelaySecs = 0.05
      manager.transitionCrossfadeDurationSecs = 0.2
    }

    it('plays a local preview file, crossfades, triggers the studio transition, then advances the timetable', async () => {
      await startConnected({ tt_transition_direction: 'advance' })
      // Make the preview a local file, already at the target volume, so only the program fades out
      fake.model.preview = 'Scene C'
      fake.emitEvent('CurrentPreviewSceneChanged', { sceneName: 'Scene C' })
      await waitFor(() => manager.previewSceneName === 'Scene C' && manager.previewSources.length === 1)
      assert.equal(manager.previewSources[0].isLocal, true)
      fake.input('stream-c').muted = false
      manager.previewSources[0].muted = false
      manager.transitionTargetDB = -20
      fastTransition()
      manager.programSources[0].dB = -79 // two 0.5 dB steps from the mute threshold
      fake.requests.length = 0

      await manager.transition()
      await waitFor(() => fake.requestsOf('TriggerHotkeyByKeySequence').length === 1, { message: 'timetable hotkey' })
      await waitFor(() => fake.input('stream-a').muted && fake.input('stream-a').volumeDb === 0, { message: 'program fade finished' })

      assert.deepEqual(fake.requestsOf('TriggerMediaInputAction')[0].requestData, { inputName: 'stream-c', mediaAction: PLAY })
      assert.equal(fake.requestsOf('TriggerStudioModeTransition').length, 1)
      assert.deepEqual(fake.requestsOf('TriggerHotkeyByKeySequence')[0].requestData, { keyId: 'OBS_KEY_NUMMINUS' })
      // The transition comes before the timetable hotkey
      const order = fake.requests.map((r) => r.requestType)
      assert.ok(order.indexOf('TriggerStudioModeTransition') < order.indexOf('TriggerHotkeyByKeySequence'))
    })

    it('crossfades preview up to the target and program down to mute', async () => {
      await startConnected()
      fastTransition()
      manager.transitionTargetDB = -10 // preview is at -12: four 0.5 dB steps
      manager.programSources[0].dB = -79 // program: two steps down to -80, then mute and reset to 0 dB

      await manager.transition()
      await waitFor(() => fake.requestsOf('SetInputMute').length === 1, { message: 'program muted' })
      await waitFor(() => fake.input('stream-a').volumeDb === 0, { message: 'program volume reset' })
      await waitFor(() => fake.input('stream-b').volumeDb === -10, { message: 'preview at target' })

      assert.deepEqual(fake.requestsOf('SetInputVolume', (d) => d.inputName === 'stream-b').map((r) => r.requestData.inputVolumeDb), [-11.5, -11, -10.5, -10])
      assert.deepEqual(fake.requestsOf('SetInputVolume', (d) => d.inputName === 'stream-a').map((r) => r.requestData.inputVolumeDb), [-79.5, -80, 0])
      assert.deepEqual(fake.requestsOf('SetInputMute')[0].requestData, { inputName: 'stream-a', inputMuted: true })
      assert.equal(fake.input('stream-a').muted, true)
      await waitFor(() => fake.requestsOf('TriggerStudioModeTransition').length === 1)
    })

    it('unmutes a muted preview source from -80 dB before fading it in', async () => {
      await startConnected()
      fastTransition()
      fake.emitEvent('InputMuteStateChanged', { inputName: 'stream-b', inputMuted: true })
      await waitFor(() => manager.previewSources[0].muted === true)
      manager.transitionTargetDB = -78
      manager.programSources[0].dB = -79
      fake.requests.length = 0

      await manager.transition()
      await waitFor(() => fake.input('stream-b').volumeDb === -78, { message: 'preview faded in to target' })
      await waitFor(() => fake.input('stream-a').muted && fake.input('stream-a').volumeDb === 0, { message: 'program fade finished' })

      const previewOps = fake.requests.filter((r) => r.requestData?.inputName === 'stream-b').map((r) => [r.requestType, r.requestData.inputVolumeDb ?? r.requestData.inputMuted])
      assert.deepEqual(previewOps.slice(0, 2), [['SetInputVolume', -80], ['SetInputMute', false]])
      assert.equal(fake.input('stream-b').muted, false)
    })

    it('skips the crossfade when the preview is already louder than the target', async () => {
      await startConnected()
      fastTransition()
      manager.transitionTargetDB = -30 // preview at -12 is louder
      fake.requests.length = 0

      await manager.transition()
      await waitFor(() => fake.requestsOf('TriggerStudioModeTransition').length === 1)
      assert.equal(fake.requestsOf('SetInputVolume').length, 0)
      assert.equal(fake.requestsOf('SetInputMute').length, 0)
    })

    it('does not start a local-play request for a non-local preview source', async () => {
      await startConnected()
      fastTransition()
      manager.transitionTargetDB = -30
      await manager.transition()
      await waitFor(() => fake.requestsOf('TriggerStudioModeTransition').length === 1)
      assert.equal(fake.requestsOf('TriggerMediaInputAction').length, 0)
    })

    for (const [direction, key] of [['advance', 'OBS_KEY_NUMMINUS'], ['retract', 'OBS_KEY_NUMASTERISK']]) {
      it(`with tt_transition_direction=${direction}, a transition sends ${key}`, async () => {
        await startConnected({ tt_transition_direction: direction })
        fastTransition()
        manager.transitionTargetDB = -30
        await manager.transition()
        await waitFor(() => fake.requestsOf('TriggerHotkeyByKeySequence').length === 1)
        assert.deepEqual(fake.requestsOf('TriggerHotkeyByKeySequence')[0].requestData, { keyId: key })
      })
    }

    it('sends no timetable hotkey when tt_transition_direction is none', async () => {
      await startConnected({ tt_transition_direction: 'none' })
      fastTransition()
      manager.transitionTargetDB = -30
      await manager.transition()
      await waitFor(() => fake.requestsOf('TriggerStudioModeTransition').length === 1)
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(fake.requestsOf('TriggerHotkeyByKeySequence').length, 0)
    })

    it('sends no timetable hotkey when transition_advance_enabled is false', async () => {
      await startConnected({ transition_advance_enabled: false })
      fastTransition()
      manager.transitionTargetDB = -30
      await manager.transition()
      await waitFor(() => fake.requestsOf('TriggerStudioModeTransition').length === 1)
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(fake.requestsOf('TriggerHotkeyByKeySequence').length, 0)
    })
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

  describe('fetchSceneList', () => {
    it('returns and stores the scene list from GetSceneList', async () => {
      await startConnected()
      const scenes = await manager.fetchSceneList()
      assert.deepEqual(scenes.map((s) => s.sceneName), ['RTMP All', 'Scene A', 'Scene B', 'Scene C'])
      assert.equal(fake.requestsOf('GetSceneList').length, 1)
    })
  })
})

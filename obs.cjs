const OBSWebSocket = require('obs-websocket-js').default
const fs = require('fs')

const BLUR_FILTER_NAME = 'Blur'
const BLUR_FILTER_KIND = 'scale_filter'
const RTMP_ALL_SCENE = 'RTMP All'
const OBS_RESOURCE_NOT_FOUND = 600

const RECONNECT_INTERVAL_MS = 5000

const MIN_PRIORITY_UPDATE_INTERVAL_MS = 1000;

const NUDGE_DB = 0.5;

const MUTE_DB = -80;

module.exports.ObsManager = class {
  isConnected = false
  obsAddress = null
  programSceneName = "unknown"
  previewSceneName = "unknown"
  programSceneIndex = -1
  previewSceneIndex = -1
  programSources = []
  previewSources = []
  rtmpAllSources = []
  rtmpAllMap = {}
  scenes = []
  transitionTargetDB = -10;
  transitionCrossfadeDurationSecs = 10;
  transitionVisualDelaySecs = 5;

  obs = new OBSWebSocket()
  #reconnectInterval = null
  #priorityUpdateCallback = null
  #priorityUpdateTimeout = null
  #lastPriorityUpdateTS = 0
  #ttTransitionDirection = "none"
  #transitionAdvanceEnabled = true

  // Blur: one switch for the program picture. blurOn is the committed state.
  // blurSource: who set it. 'manual' (a press) holds until auto or the next scene;
  // 'auto' follows the cover endpoint (see cover.cjs).
  blurOn = false
  blurScene = null
  blurSource = 'auto'
  coverConfigured = false
  coverState = null // last fresh endpoint answer: true | false | null (none yet)
  #awaitingReconcile = false // set from connect until reconcileBlur finishes: auto must not act on a stale state
  #unreconciled = false // connected without an endpoint answer: the first answer re-checks every filter
  #blurResolution = '96x54'
  #blurStateFile = 'blur-state.json'
  #blurInFlight = null
  #blurInFlightTarget = null

  /**
   * Media sources listed under "RTMP All". Read on every call so sources added
   * or renamed mid-show are picked up. A failure propagates: an empty list
   * would let a switch claim success without touching any filter.
   */
  async #listBlurSources() {
    const resp = await this.obs.call('GetSceneItemList', {sceneName: RTMP_ALL_SCENE})
    return [...new Set(resp.sceneItems.filter(s => s.inputKind === 'ffmpeg_source').map(s => s.sourceName))]
  }

  #saveBlurState(on, scene, source = this.blurSource) {
    try {
      fs.writeFileSync(this.#blurStateFile, JSON.stringify({on, scene, source}))
    } catch (err) {
      console.log('Could not save blur state: '+err)
    }
  }

  #loadBlurState() {
    try {
      // State files from before the cover have no source: those were all manual.
      return {source: 'manual', ...JSON.parse(fs.readFileSync(this.#blurStateFile, 'utf8'))}
    } catch (err) {
      return {on: false, scene: null, source: 'auto'}
    }
  }

  /**
   * The one blur switch. On: Blur filter enabled on the media sources of the
   * program scene, disabled on every other listed source. Off: disabled on all.
   * Requests that agree with the switch in flight share it; others queue behind it.
   * Resolves to {on, missing} where missing names sources without a Blur filter.
   */
  async setBlur(on, source = 'manual') {
    on = !!on
    if (!this.isConnected) return {on: this.blurOn, missing: []}

    while (this.#blurInFlight) {
      if (this.#blurInFlightTarget === on) {
        const joined = await this.#blurInFlight
        // A press that joins an automatic switch still takes the hold.
        if (source === 'manual' && this.blurSource !== 'manual') {
          this.blurSource = 'manual'
          this.#saveBlurState(this.blurOn, this.blurScene)
        }
        return joined
      }
      await this.#blurInFlight.catch(() => {})
    }

    this.#blurInFlightTarget = on
    const run = this.#applyBlur(on, source).finally(() => {
      this.#blurInFlight = null
      this.#blurInFlightTarget = null
    })
    this.#blurInFlight = run
    return run
  }

  /** Toggle from the committed state, so repeated presses during a switch give one switch. */
  async toggleBlur() {
    return this.setBlur(!this.blurOn)
  }

  async #applyBlur(on, source) {
    const listed = await this.#listBlurSources()
    const scene = this.programSceneName
    let inProgram = new Set()
    if (on) {
      const resp = await this.obs.call('GetSceneItemList', {sceneName: scene})
      inProgram = new Set(resp.sceneItems
        .filter(s => s.inputKind === 'ffmpeg_source')
        .map(s => s.sourceName))
    } else {
      // Off is saved first: a crash half-way must not leave a saved "on".
      // blurOn itself only changes once every filter is off, so the toggle
      // target stays stable while the switch is in flight.
      this.#saveBlurState(false, scene, source)
    }

    const results = await Promise.allSettled(listed.map(name =>
      this.obs.call('SetSourceFilterEnabled', {
        sourceName: name,
        filterName: BLUR_FILTER_NAME,
        filterEnabled: on && inProgram.has(name)
      })))
    const missing = []
    let failure = null
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') return
      if (r.reason?.code === OBS_RESOURCE_NOT_FOUND) {
        console.log(`No Blur filter on ${listed[i]}`)
        missing.push(listed[i])
      } else {
        failure = failure ?? r.reason
      }
    })

    if (failure) {
      if (on) {
        // Part-way ON: put everything back off, best effort, and do not report on.
        await Promise.allSettled(listed.map(name =>
          this.obs.call('SetSourceFilterEnabled', {sourceName: name, filterName: BLUR_FILTER_NAME, filterEnabled: false})))
        this.blurOn = false
        this.blurScene = null
        this.#saveBlurState(false, null)
      } else {
        // Part-way OFF: some filters may still be on. Stay "on" so a press retries.
        this.#saveBlurState(this.blurOn, this.blurScene)
      }
      throw failure
    }

    this.blurOn = on
    this.blurScene = scene
    this.blurSource = source
    this.#saveBlurState(this.blurOn, this.blurScene)
    this.#priorityUpdate()
    return {on: this.blurOn, missing}
  }

  /** What auto wants: the endpoint's answer, or off when there is no cover endpoint; null = do nothing. */
  #autoTarget() {
    if (this.coverState !== null) return this.coverState
    return this.coverConfigured ? null : false
  }

  /**
   * Apply the endpoint's state while blur is on auto: switch when it differs, and
   * while cover is on, follow the program to the scene it is now on.
   */
  async #applyAuto() {
    if (this.blurSource !== 'auto' || this.#awaitingReconcile) return
    const target = this.#autoTarget()
    if (target === null) return
    const force = this.#unreconciled
    if (force && this.isConnected) this.#unreconciled = false
    if (!force && target === this.blurOn && (!target || this.blurScene === this.programSceneName)) return
    await this.setBlur(target, 'auto')
  }

  /** The cover endpoint's latest fresh answer. A manual hold keeps it for later. */
  async setCoverState(cover) {
    this.coverState = cover
    await this.#applyAuto()
  }

  /** /obs blur state:auto: drop the manual hold; the endpoint's state applies. */
  async releaseBlurHold() {
    if (this.blurSource === 'manual') {
      this.blurSource = 'auto'
      this.#saveBlurState(this.blurOn, this.blurScene)
    }
    await this.#applyAuto()
    this.#priorityUpdate()
  }

  /** A manual press belongs to the scene it was made on: a transition landing elsewhere releases it. */
  async #onTransitionEnded() {
    if (this.#blurInFlight) await this.#blurInFlight.catch(() => {})
    try {
      const cur = await this.obs.call('GetCurrentProgramScene')
      const scene = cur.currentProgramSceneName
      if (scene !== this.programSceneName) this.programSceneName = scene
      if (this.blurSource === 'manual') {
        if (scene === this.blurScene) return
        this.blurSource = 'auto'
        this.#saveBlurState(this.blurOn, this.blurScene)
      }
      await this.#applyAuto()
    } catch (err) {
      console.log('Blur transition check failed: '+err)
    }
  }

  /**
   * On connect. A saved manual state for the current scene is kept. Otherwise the
   * endpoint decides; with no answer yet (or none configured) nothing is switched
   * off, unless there is no cover endpoint at all.
   */
  async reconcileBlur() {
    try {
      await this.#reconcileBlur()
    } finally {
      this.#awaitingReconcile = false
    }
  }

  async #reconcileBlur() {
    const saved = this.#loadBlurState()
    if (saved.source === 'manual' && saved.scene === this.programSceneName) {
      this.blurSource = 'manual'
      await this.setBlur(saved.on, 'manual')
      return
    }
    this.blurSource = 'auto'
    if (this.coverConfigured && this.coverState === null) {
      // Nothing known about the endpoint: leave the filters as they are.
      this.blurOn = !!saved.on
      this.blurScene = saved.on ? saved.scene : null
      this.#unreconciled = true
      return
    }
    // Startup re-checks every filter, even when memory already agrees.
    const target = this.#autoTarget()
    if (target !== null) await this.setBlur(target, 'auto')
  }

  /**
   * Create the Blur filter (disabled) on each listed source that lacks it.
   * Refuses while streaming. Reports scene items without a bounding box.
   */
  async blurSetup() {
    if (!this.isConnected) return {refused: 'OBS is not connected.'}
    const status = await this.obs.call('GetStreamStatus')
    if (status.outputActive) return {refused: 'Refusing while the stream is active.'}

    const listed = await this.#listBlurSources()
    const created = []
    for (const name of listed) {
      const list = await this.obs.call('GetSourceFilterList', {sourceName: name})
      if (list.filters.some(f => f.filterName === BLUR_FILTER_NAME)) continue
      await this.obs.call('CreateSourceFilter', {
        sourceName: name,
        filterName: BLUR_FILTER_NAME,
        filterKind: BLUR_FILTER_KIND,
        filterSettings: {resolution: this.#blurResolution, sampling: 'bilinear'}
      })
      await this.obs.call('SetSourceFilterEnabled', {sourceName: name, filterName: BLUR_FILTER_NAME, filterEnabled: false})
      created.push(name)
    }

    const noBounds = []
    const listedSet = new Set(listed)
    const scenes = await this.fetchSceneList()
    for (const scene of scenes) {
      if (scene.sceneName === RTMP_ALL_SCENE) continue
      const resp = await this.obs.call('GetSceneItemList', {sceneName: scene.sceneName})
      for (const item of resp.sceneItems) {
        if (listedSet.has(item.sourceName) && item.sceneItemTransform?.boundsType === 'OBS_BOUNDS_NONE') {
          noBounds.push({scene: scene.sceneName, source: item.sourceName})
        }
      }
    }
    return {created, noBounds}
  }

  async fetchSceneList() {
    if (!this.isConnected) return;

    let data = await this.obs.call('GetSceneList');
    this.scenes = data.scenes;

    return this.scenes;
  }

  async nextPreviewScene() {
    if (!this.isConnected) return;

    let index = this.previewSceneIndex;
    index++;
    if (index < this.scenes.length) {
      this.obs.call("SetCurrentPreviewScene", {sceneName: this.scenes[index].sceneName});
    }
  }

  async prevPreviewScene() {
    if (!this.isConnected) return;

    let index = this.previewSceneIndex;
    index--;
    if (index >= 0) {
      this.obs.call("SetCurrentPreviewScene", {sceneName: this.scenes[index].sceneName});
    }
  }

  async setPreviewSourceVolume(dB) {
    if (!this.isConnected || this.previewSources.length < 1) return;

    this.#changeDB(this.previewSources[0].sourceName, dB)
    this.transitionTargetDB = dB;
  }

  async mutePreviewSource() {
    if (!this.isConnected || this.previewSources.length < 1) return;

    this.#setMute(this.previewSources[0].sourceName, true)
  }

  async unmutePreviewSource() {
    if (!this.isConnected || this.previewSources.length < 1) return;

    this.#setMute(this.previewSources[0].sourceName, false)
  }

  async playPausePreviewSource() {
    if (!this.isConnected || this.previewSources.length < 1) return;

    this.#togglePlayPause(this.previewSources[0].sourceName)
  }

  async playPauseProgramSource() {
    if (!this.isConnected || this.programSources.length < 1) return;

    this.#togglePlayPause(this.programSources[0].sourceName)
  }

  async reloadPreviewSource() {
    if (!this.isConnected || this.previewSources.length < 1) return;

    this.#reloadSource(this.previewSources[0].sourceName);
  }

  async reloadProgramSource() {
    if (!this.isConnected || this.programSources.length < 1) return;

    this.#reloadSource(this.programSources[0].sourceName);
  }

  async retransformPreviewSource() {
    if (!this.isConnected || this.previewSources.length < 1) return;

    let sceneName = this.previewSceneName;
    let sceneItemName = this.previewSources[0].sourceName;
    let sceneItemId = this.previewSources[0].sceneItemId;
    console.log(`GetSceneItemProperties: ${sceneName} / ${sceneItemName}`);

    let properties = await this.obs.call('GetSceneItemTransform', { sceneName: sceneName, sceneItemId: sceneItemId });
    // console.log(properties);

    let width = properties.sceneItemTransform.sourceWidth;
    let height = properties.sceneItemTransform.sourceHeight;
    let scale = 1;

    if (Math.abs(1920 - width) < Math.abs(1080 - height)) {
      // Width needs less scaling, so scale to width
      scale = 1920.0 / width;
    } else {
      // Height needs less scaling, so scale to height
      scale = 1080.0 / height;
    }

    let newProps = { }
    newProps.positionX = 1920/2;
    newProps.positionY = 1080/2;
    newProps.alignment = 0;
    newProps.scaleX = scale;
    newProps.scaleY = scale;
    // newProps.width = width*scale;
    // newProps.height = height*scale;
    console.log(newProps)
    
    this.obs.call('SetSceneItemTransform', {sceneName: sceneName, sceneItemId: sceneItemId, sceneItemTransform: newProps });
  }

  async transition() {
    if (!this.isConnected) return;


    if (this.previewSources.length > 0) {
      let previewSource = this.previewSources[0];
      // console.log("Transition to: ")
      // console.log(previewSource)

      if (previewSource.isLocal) {
        this.#playSource(previewSource.sourceName);
      }
    }

    // Crossfade audio in NUDGE_DB increments to transitionTargetDB over transitionCrossfadeDurationSecs
    this.#crossfadeTransitionToTarget();

    // Delay by tansitionVisualDelaySecs before triggering OBS transition
    setTimeout( () => {
      this.obs.call('TriggerStudioModeTransition');
      if (this.#transitionAdvanceEnabled) {
        this.ttAdvance();
      }
    }, this.transitionVisualDelaySecs*1000)
  }

  async ttAdvance() {
    if (!this.isConnected) return;

    if (this.#ttTransitionDirection === 'advance') {
      this.#timetable('advance')  
    } else if (this.#ttTransitionDirection === 'retract') {
      this.#timetable('retract')
    }
  }

  async ttRetract() {
    if (!this.isConnected) return;
    if (this.#ttTransitionDirection === 'advance') {
      this.#timetable('retract')  
    } else if (this.#ttTransitionDirection === 'retract') {
      this.#timetable('advance')
    }
  }

  async nudgeProgramSofter() {
    if (!this.isConnected) return;

    this.#changeDeltaProgramDB(-NUDGE_DB)
  }

  async nudgeProgramLouder() {
    if (!this.isConnected) return;

    this.#changeDeltaProgramDB(NUDGE_DB)
  }

  async nudgePreviewSofter() {
    if (!this.isConnected) return;

    this.#changeDeltaPreviewDB(-NUDGE_DB)
    this.transitionTargetDB -= NUDGE_DB
  }

  async nudgePreviewLouder() {
    if (!this.isConnected) return;

    this.#changeDeltaPreviewDB(NUDGE_DB)
    this.transitionTargetDB += NUDGE_DB
  }

  async #togglePlayPause(sourceName) {
    const data = await this.obs.call("GetMediaInputStatus", {inputName: sourceName});
    if (data.mediaState == "OBS_MEDIA_STATE_PLAYING") {
      this.obs.call('TriggerMediaInputAction', { inputName: sourceName, mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE" })
    } else {
      this.obs.call('TriggerMediaInputAction', { inputName: sourceName, mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY" })
    }
  }

  async #crossfadeTransitionToTarget() {
    if (!this.isConnected || this.programSources.length < 1 || this.previewSources.length < 1) return;

    const programSource = this.programSources[0]
    const previewSource = this.previewSources[0]

    if (previewSource.muted) {
      await this.#changeDB(previewSource.sourceName, MUTE_DB)
      previewSource.dB = MUTE_DB
      await this.#setMute(previewSource.sourceName, false)
    }

    if (previewSource.dB > this.transitionTargetDB) {
      console.log(`Crossfade requested, but source ${previewSource.sourceName} is already louder than ${this.transitionTargetDB}. Ignoring...`)
      return;
    }

    if (programSource.dB < MUTE_DB) {
      console.log(`Crossfade requested, but source ${programSource.sourceName} is already softer than mute threshold of ${MUTE_DB}. Ignoring...`)
      return;
    }

    // Preview source always nudges up
    let previewNudgeIterations = Math.round((this.transitionTargetDB - previewSource.dB)/NUDGE_DB)

    // Program sources always nudges down
    let programNudgeIterations = Math.round((programSource.dB - MUTE_DB)/NUDGE_DB)

    const previewNudgeIntervalMs = (this.transitionCrossfadeDurationSecs*1000)/previewNudgeIterations;
    const programNudgeIntervalMs = (this.transitionCrossfadeDurationSecs*1000)/programNudgeIterations;
    console.log(`Crossfade: ${previewNudgeIterations} nudges of ${previewSource.sourceName}, ${programNudgeIterations} of ${programSource.sourceName}`)

    // Need separate copies of these to keep track consistently through updates coming back
    // from OBS as volume changes
    let previewDB = previewSource.dB;
    let programDB = programSource.dB;

    if (previewNudgeIterations > 0) {
      let previewInterval = setInterval( async () => {
        previewDB += NUDGE_DB;
        this.#changeDB(previewSource.sourceName, previewDB)
        if (--previewNudgeIterations <= 0) {
          clearInterval(previewInterval)
        }
      }, previewNudgeIntervalMs)
    }

    if (programNudgeIterations > 0) {
      let programInterval = setInterval( async () => {
        programDB -= NUDGE_DB;
        this.#changeDB(programSource.sourceName, programDB);
        if (--programNudgeIterations <= 0) {
          await this.#setMute(programSource.sourceName, true)
          await this.#changeDB(programSource.sourceName, 0)
          clearInterval(programInterval)
        }
      }, programNudgeIntervalMs)
    }
  }

  async #reloadSource(sourceName) {
    let data = await this.obs.call('GetInputSettings', { inputName: sourceName })
    await this.obs.call('TriggerMediaInputAction', { inputName: sourceName, mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART"})
    this.obs.call('SetInputSettings', {
      inputName: sourceName,
      inputSettings: data.inputSettings
    })
  }

  async #setMute(sourceName, isMuted) {
    await this.obs.call("SetInputMute", { inputName: sourceName, inputMuted: isMuted })
  }
  
  async #changeDeltaProgramDB(deltaDB) {
    if (this.programSources.length < 1) return;
    let source = this.programSources[0];
    source.dB += deltaDB;

    await this.#changeDB(source.sourceName, source.dB)
  }

  async #changeDeltaPreviewDB(deltaDB) {
    if (this.previewSources.length < 1) return;
    let source = this.previewSources[0];
    source.dB += deltaDB;

    await this.#changeDB(source.sourceName, source.dB)
  }

  async #playSource(sourceName) {
    // console.log("#playSource: "+sourceName)
    await this.obs.call('TriggerMediaInputAction', { inputName: sourceName, mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY"})
  }

  async #changeDB(sourceName, newDB) {
    await this.obs.call('SetInputVolume', { inputName: sourceName, inputVolumeDb: newDB })
  }

  #timetable (direction) {
    if (direction === 'retract') {
      // this.obs.call('TriggerHotkeyByName', { hotkeyName: 'ROTATE_ccw' })
      this.obs.call('TriggerHotkeyByKeySequence', { keyId: 'OBS_KEY_NUMASTERISK' })
    } else {
      // this.obs.call('TriggerHotkeyByName', { hotkeyName: 'ROTATE_cw' })
      this.obs.call('TriggerHotkeyByKeySequence', { keyId: 'OBS_KEY_NUMMINUS' })
    }
  }

  constructor(nconf, priorityUpdateFunc, options = {}) {
    // options.client / options.autoConnect exist so tests can inject a fake OBS client
    if (options.client) this.obs = options.client
    const blurWidth = nconf.get('blur_width') || 96
    const blurHeight = nconf.get('blur_height') || 54
    this.#blurResolution = `${blurWidth}x${blurHeight}`
    this.#blurStateFile = nconf.get('blur_state_file') || 'blur-state.json'
    this.obsAddress = nconf.get('obs_hub_ws_address')

    this.#ttTransitionDirection = nconf.get('tt_transition_direction')
    // Defaults to true when unset, preserving the original behavior
    this.#transitionAdvanceEnabled = nconf.get('transition_advance_enabled') !== false
    if (options.autoConnect !== false) {
      this.#reconnectInterval = setInterval(() => { this.#connectOBS() }, RECONNECT_INTERVAL_MS)
    }
    
    // this.obs.on('ConnectionOpened', () => { this.#onOBSConnected() })
    this.obs.on('ConnectionClosed', () => { this.#onOBSDisconnected() })
    this.obs.on('CurrentProgramSceneChanged', async (data) => {
      await this.#updateProgramScene(data.sceneName);
      this.#priorityUpdate();
    })
    this.obs.on('SceneTransitionEnded', () => { this.#onTransitionEnded() })
    this.obs.on('CurrentPreviewSceneChanged', async (data) => {
      await this.#updatePreviewScene(data.sceneName)
      this.#priorityUpdate()
    })
    this.obs.on('InputVolumeChanged', (data) => {
      if (this.previewSources.length > 0 && data.inputName === this.previewSources[0].sourceName) {
        this.previewSources[0].dB = data.inputVolumeDb;

        // Can't do this otherwise transition crossfade will interfere with itself
        // this.transitionTargetDB = data.inputVolumeDb;

        this.previewSources[0].status = this.#makeSourceStatus(this.previewSources[0])
      } else if (this.programSources.length > 0 && data.inputName === this.programSources[0].sourceName) {
        this.programSources[0].dB = data.inputVolumeDb;
        this.programSources[0].status = this.#makeSourceStatus(this.programSources[0])
      } else {
        return;
      }
      this.#priorityUpdate()
    })
    this.obs.on('InputMuteStateChanged', (data) => {
      if (this.previewSources.length > 0 && data.inputName === this.previewSources[0].sourceName) {
        this.previewSources[0].muted = data.inputMuted;
        this.previewSources[0].status = this.#makeSourceStatus(this.previewSources[0])
      } else if (this.programSources.length > 0 && data.inputName === this.programSources[0].sourceName) {
        this.programSources[0].muted = data.inputMuted;
        this.programSources[0].status = this.#makeSourceStatus(this.programSources[0])
      } else {
        return;
      }
      this.#priorityUpdate()
    })
    // this.obs.on('error', err => {
    //   this.#onOBSError(err)
    // })

    this.#priorityUpdateCallback = priorityUpdateFunc
  }

  #priorityUpdate() {
    if (this.#priorityUpdateCallback === null) {
      return;
    }

    clearTimeout(this.#priorityUpdateTimeout);
    this.#priorityUpdateTimeout = null;

    let nowTS = Date.now();
    if (nowTS - this.#lastPriorityUpdateTS > MIN_PRIORITY_UPDATE_INTERVAL_MS) {
      this.#priorityUpdateCallback();
      this.#lastPriorityUpdateTS = nowTS;
      console.log("Immediate priority update at "+this.#lastPriorityUpdateTS);
    } else {
      this.#priorityUpdateTimeout = setTimeout( async () => {
        this.#priorityUpdateCallback();
        this.#lastPriorityUpdateTS = Date.now();
        console.log("Delayed priority update at "+this.#lastPriorityUpdateTS);
      }, MIN_PRIORITY_UPDATE_INTERVAL_MS)
    }
  }

  #findSceneIndex(sceneName) {
    // console.log(`findScene("${sceneName}")`)
    for (var i = 0; i < this.scenes.length; i++) {
      if (this.scenes[i].sceneName === sceneName) {
        return i
      }
    }
    return -1
  }

  #initOBS() {
    try {
      this.obs.disconnect()
    } catch (err) {
      // Do nothing
    }

    // this.obs = new OBSWebSocket()
  }

  #connectOBS() {
    this.#initOBS()

    let parsedAddress = this.obsAddress

    this.obs.connect( parsedAddress )
      .then( () => {
        this.#onOBSConnected();
      })
      .catch(err => {
        // this.onOBSError(err)
        console.log("Error connecting to OBS at "+this.obsAddress)
      })
  }

  #disconnectOBS() {
    this.obs.disconnect()
  }

  async #updateProgramScene(name) {
    this.programSceneName = name;
    this.programSceneIndex = this.#findSceneIndex(name)

    this.programSources = await this.#fetchSources(name);
    this.#syncRtmpAll();
  }

  async #updatePreviewScene(name) {
    this.previewSceneName = name;
    this.previewSceneIndex = this.#findSceneIndex(name);

    this.previewSources = await this.#fetchSources(name);

    if (this.previewSources.length > 0 && this.previewSources[0]) {
      this.transitionTargetDB = this.previewSources[0].dB;
    }
    this.#syncRtmpAll();
  }

  async #syncRtmpAll() {
    const trackMap = new Map(this.rtmpAllMap);

    for (const s of this.programSources.concat(this.previewSources)) {
      const rs = trackMap.get(s.sourceName)
      if (rs) {
        trackMap.delete(s.sourceName)
        await this.obs.call('SetSceneItemEnabled', {sceneName: "RTMP All", sceneItemId: rs.sceneItemId, sceneItemEnabled: true})
      }
    }

    for (const rs of trackMap.values()) {
      await this.obs.call('SetSceneItemEnabled', {sceneName: "RTMP All", sceneItemId: rs.sceneItemId, sceneItemEnabled: false})
    }
  }

  async #fetchSources(sceneName) {

    let response = await this.obs.call('GetSceneItemList', {sceneName: sceneName});
    let sources = response.sceneItems.filter(s => s.inputKind==="ffmpeg_source");
    for (const s of sources) {
      let volData = await this.obs.call('GetInputVolume', {inputName: s.sourceName})
      let muteData = await this.obs.call('GetInputMute', {inputName: s.sourceName})
      let sourceSettings = await this.obs.call('GetInputSettings', {inputName: s.sourceName});
      // console.log(sourceSettings);

      s.dB = volData.inputVolumeDb;
      s.muted = muteData.inputMuted;
      s.status = this.#makeSourceStatus(s)
      s.isLocal = sourceSettings.inputSettings.is_local_file
    }
    return sources;
  }

  #makeSourceStatus(s) {
    return `${s.sourceName}\n${s.dB.toFixed(1)} dB\n${s.muted?"Muted":"Unmuted"}`
  }

  #onOBSError(err) {
    if (err.code === 'CONNECTION_ERROR') {
      this.#disconnectOBS()
      this.#onOBSDisconnected()
      // this.obsAddressLabel = err.description
    }
    // this.obsConnectionPending = false
    console.error('OBS Websocket Error: ', err)
  }

  async #onOBSConnected() {
    clearInterval(this.#reconnectInterval)
    this.#awaitingReconcile = true
    this.isConnected = true

    this.scenes = await this.fetchSceneList();
    for (const scene of this.scenes) {
      if (scene.sceneName == "RTMP All") {
        this.rtmpAllSources = await this.#fetchSources(scene.sceneName);
        console.log("Fetched RTMP All sources. Count: "+this.rtmpAllSources.length)
        this.rtmpAllMap = new Map(this.rtmpAllSources.map((s) => [s.sourceName, s]));
        for (const s of this.rtmpAllSources) {
          // console.log(s)
          await this.obs.call('SetSceneItemEnabled', {sceneName: "RTMP All", sceneItemId: s.sceneItemId, sceneItemEnabled: false});
        }
      }
    }
    let programScene = await this.obs.call('GetCurrentProgramScene');
    await this.#updateProgramScene(programScene.currentProgramSceneName)
    try {
      let previewScene = await this.obs.call('GetCurrentPreviewScene');
      await this.#updatePreviewScene(previewScene.currentPreviewSceneName)
    } catch (err) {
      console.log(err);
    }
    try {
      await this.reconcileBlur()
    } catch (err) {
      console.log('Blur reconcile failed; filters may be left on until the next connect or switch: '+err)
    }
    this.#awaitingReconcile = false
    this.#priorityUpdate();
  }

  async #onOBSDisconnected() {
    clearInterval(this.#reconnectInterval)
    if (this.isConnected == true) {
      this.isConnected = false
      this.previewSceneName = "unknown"
      this.programSceneName = "unknown"
      this.#priorityUpdate();
    }
    this.#reconnectInterval = setInterval(() => { this.#connectOBS() }, RECONNECT_INTERVAL_MS)
  }
}

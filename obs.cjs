const OBSWebSocket = require('obs-websocket-js').default
const fs = require('fs')
const path = require('path')

const BLUR_FILTER_NAME = 'Blur'
const RTMP_ALL_SCENE = 'RTMP All'
const OBS_RESOURCE_NOT_FOUND = 600

const RECONNECT_INTERVAL_MS = 5000

const MIN_PRIORITY_UPDATE_INTERVAL_MS = 1000;

// A request OBS has not answered within this counts as refused. The client itself waits for ever (#25).
const REQUEST_TIMEOUT_MS = 5000

// What the presser is told when a request did not end in success. The error itself only goes to the log: an OBS
// comment can hold anything.
const PRESS_REFUSED = 'OBS refused the press.'
const PRESS_UNKNOWN = 'OBS did not answer. The press may have worked; check the status box.'
const TIMETABLE_UNKNOWN = 'OBS did not answer. The press may have worked; check the timetable.'
const RELOAD_SETTINGS_REFUSED = 'Partly done: OBS accepted the restart, but refused to re-apply the source settings.'
const RELOAD_SETTINGS_UNKNOWN = 'Partly done: OBS accepted the restart, but did not answer when asked to re-apply the source settings.'

// OBS said no: an answer with an obs-websocket status code. Anything else leaves the effect unknown.
const isRefusal = (err) => !err?.unanswered && Number.isInteger(err?.code)

// The longest transition OBS allows: SetCurrentSceneTransitionDuration takes 50 to 20000 ms
// (obs-websocket, docs/generated/protocol.md).
const MAX_TRANSITION_DURATION_MS = 20000

// A stopped transition waits no longer than this after its press for OBS to answer its level writes: the guard's
// bound when requests go unanswered (#25, #30).
const STOP_DEADLINE_MS = 21000

// The timetable row (#32). After the key, the movement is given its time, then the position is read this far
// apart until two reads agree, for at most the settle limit.
const TT_MOVE_MS = 1000 // default of timetable_move_ms
const TT_READ_APART_MS = 100
const TT_SETTLE_LIMIT_MS = 3000
const TT_SAME_POSITION = 0.5 // two reads this close agree
const TT_ROW_TOLERANCE = 0.25 // in rows

/** The optional timetable row settings, or null: without the four tt_row_* ones the row is not read or shown. */
function timetableSettings(nconf) {
  const [scene, item, firstOffset, height] = ['scene', 'item', 'first_offset', 'height'].map((k) => nconf.get(`tt_row_${k}`))
  if ([scene, item, firstOffset, height].every((v) => v === undefined)) return null
  if (!scene || !item || !Number.isFinite(firstOffset) || !Number.isFinite(height) || height === 0) {
    console.log('Timetable row not shown: it needs tt_row_scene, tt_row_item, tt_row_first_offset and a non-zero tt_row_height.')
    return null
  }
  const move = nconf.get('timetable_move_ms')
  const moveMs = Number.isFinite(move) && move >= 0 ? move : TT_MOVE_MS
  return {scene: String(scene), item: String(item), firstOffset, height, moveMs}
}

/** What the status box says for a position. A position between rows is never rounded into one. */
function describePosition(position, {firstOffset, height}) {
  const rows = (position - firstOffset) / height
  const row = 1 + Math.round(rows)
  return row >= 1 && Math.abs(rows - Math.round(rows)) <= TT_ROW_TOLERANCE ? `row ${row}` : 'not on a row'
}

const NUDGE_DB = 0.5;

// The lowest level a fade steps through. From there the fader goes to -inf.
const MUTE_DB = -80;

// OBS 33 (#4): mute does not silence monitoring and the stream hears the sources through their fader.
// Only -inf is silent there; obs-websocket reports it as -100 dB. A fader at -80 dB still reaches Master
// at about -62 dBFS.
const SILENT_DB = -100;

// A source at or below the fade floor: its fader no longer says what level it should play at.
const isAtFadeFloor = (source) => source.dB <= MUTE_DB;

const fadeSteps = (fromDB, toDB) => {
  const distanceDB = Math.abs(toDB - fromDB);
  return Number.isFinite(distanceDB) ? Math.ceil(distanceDB / NUDGE_DB) : 0;
};

// Returns early when the signal aborts.
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const done = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done);
});

const isAtInf = (source) => source.dB <= SILENT_DB

// Two fader readings are the same level (OBS rounds dB to 0.01; -100 is the reported -inf).
const sameLevel = (a, b) => (a <= SILENT_DB && b <= SILENT_DB) ||
  (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 0.05);

// Target for a preview source whose fader does not say what level it should play at: one at -inf, or the old
// program our own transition is still fading out.
const DEFAULT_TARGET_DB = 0;

module.exports.ObsManager = class {
  isConnected = false
  obsAddress = null
  obsPassword = null
  programSceneName = "unknown"
  previewSceneName = "unknown"
  programSceneIndex = -1
  previewSceneIndex = -1
  programSources = []
  previewSources = []
  rtmpAllSources = []
  rtmpAllMap = new Map()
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
  #ttSettings = null
  #ttStatus = null // what the last read said; null while unknown
  #ttReads = 0 // reads started: a newer one voids the older
  #ttReading = false
  #reconnectIntervalMs = RECONNECT_INTERVAL_MS
  #closed = false
  #requestTimeoutMs = REQUEST_TIMEOUT_MS
  #pendingRequests = new Set() // reject functions, called when the connection closes
  #connection = new AbortController() // aborted and replaced when the connection closes
  // Per side: notRead from the start of a source read until the latest one succeeds. The source list is empty
  // meanwhile, but an empty list alone says nothing: a scene may have no media source.
  #notRead = {program: false, preview: false}
  #reads = {program: 0, preview: 0} // reads started, to tell an overtaken one
  #reading = {program: 0, preview: 0} // reads in flight
  #eventsDuringRead = new Set() // one Map per read in flight: input name -> newest {dB?, muted?} from events
  #mediaStates = new Map() // input name -> what OBS last answered to GetMediaInputStatus
  #mediaReads = new Map() // input name -> reads started, to tell an overtaken one

  // Blur: one switch for the program picture. blurOn is the committed state.
  // blurSource: who set it. 'manual' (a press) holds until auto or the program settles on another scene;
  // 'auto' follows the cover endpoint (see cover.cjs).
  blurOn = false
  blurScene = null
  blurSource = 'auto'
  coverConfigured = false
  coverState = null // last fresh endpoint answer: true | false | null (none yet)
  #awaitingReconcile = false // set from connect until reconcileBlur finishes: auto must not act on a stale state
  #unreconciled = false // connected without an endpoint answer: the first answer re-checks every filter
  #blurStateFile = 'blur-state.json'
  #blurInFlight = null
  #blurInFlightTarget = null
  #blurInFlightMove = null
  #programMoves = 0 // program scene changes seen; tells a switch whether the program has moved since its press

  // Mute: one switch for the program sound. muteOn is the committed state.
  // muteSource: who set it. 'manual' (a press) holds until auto or the program settles on another scene;
  // 'auto' follows the cover endpoint.
  muteOn = false
  muteScene = null
  muteSource = 'auto'
  #muteStateFile = 'mute-state.json'
  #muteInFlight = null
  #muteInFlightTarget = null
  #muteInFlightMove = null
  // source name -> {foundDB, wroteDB, restoreDB, pending, moved}. foundDB is the level the mute found;
  // restoreDB is the level unmute restores (the transition target for a source the bot's transition brings
  // in); wroteDB is the level the bot last left the fader at, so a person's move is left alone.
  #muteTargets = new Map()
  #coverMuteAfterMs = 20000
  #coverTrueSince = null
  #coverFresh = false
  #coverMuteTimer = null
  #unreconciledMute = false // connected without an endpoint answer: the first answer re-checks the sound
  #restoredAutoMute = false // restart while auto-muted: keep the sound off until cover says false
  // While either is set, the scene the program left may still be on the stream (see #transitionPending).
  #botAwaitingEnd = false // the bot's own transition, from the press
  #obsTransitioning = false // OBS reported a transition that has started and not ended
  #botTransitions = 0

  /**
   * Every request to OBS goes through here, so none stays pending: it is rejected when the connection closes
   * or when no answer comes in time.
   */
  #call(request, data) {
    let fail, timer
    return new Promise((resolve, reject) => {
      fail = (why) => reject(Object.assign(new Error(`${why} to ${request}`), {unanswered: true}))
      this.#pendingRequests.add(fail)
      timer = setTimeout(() => fail(`no answer from OBS`), this.#requestTimeoutMs)
      this.obs.call(request, data).then(resolve, reject)
    }).finally(() => {
      clearTimeout(timer)
      this.#pendingRequests.delete(fail)
    })
  }

  // For requests nobody waits for.
  #logFailure(promise) {
    promise.catch((err) => console.log('OBS request failed: '+err))
  }

  /**
   * Media sources listed under "RTMP All". Read on every call so sources added
   * or renamed mid-show are picked up. A failure propagates: an empty list
   * would let a switch claim success without touching any filter.
   */
  async #listBlurSources() {
    const resp = await this.#call('GetSceneItemList', {sceneName: RTMP_ALL_SCENE})
    return [...new Set(resp.sceneItems.filter(s => s.inputKind === 'ffmpeg_source').map(s => s.sourceName))]
  }

  #saveBlurState(on, scene, source = this.blurSource) {
    try {
      fs.writeFileSync(this.#blurStateFile, JSON.stringify({on, scene, source}))
    } catch (err) {
      console.log('Could not save blur state: '+err)
    }
  }

  #saveMuteState(on = this.muteOn, scene = this.muteScene, source = this.muteSource) {
    const sources = {}
    for (const [name, rec] of this.#muteTargets) {
      if (!rec) continue
      const saved = {}
      if (Number.isFinite(rec.foundDB)) saved.foundDB = rec.foundDB
      if (Number.isFinite(rec.wroteDB)) saved.wroteDB = rec.wroteDB
      if (Number.isFinite(rec.restoreDB)) saved.restoreDB = rec.restoreDB
      if (rec.pending) saved.pending = true
      if (rec.moved) saved.moved = true
      sources[name] = saved
    }
    const state = {on, scene, source, sources}
    try {
      fs.writeFileSync(this.#muteStateFile, JSON.stringify(state))
    } catch (err) {
      console.log('Could not save mute state: '+err)
    }
  }

  #loadMuteState() {
    try {
      return {on: false, scene: null, source: 'auto', ...JSON.parse(fs.readFileSync(this.#muteStateFile, 'utf8'))}
    } catch (err) {
      return {on: false, scene: null, source: 'auto'}
    }
  }

  #restoreMuteTarget(saved) {
    if (!saved) return
    if (saved.sources && typeof saved.sources === 'object') {
      for (const [name, rec] of Object.entries(saved.sources)) {
        if (!rec || typeof rec !== 'object') continue
        const restoreDB = Number.isFinite(rec.restoreDB) ? rec.restoreDB
          : Number.isFinite(rec.foundDB) ? rec.foundDB
            : Number.isFinite(rec.targetDB) ? rec.targetDB : undefined
        if (!Number.isFinite(restoreDB)) continue
        const foundDB = Number.isFinite(rec.foundDB) ? rec.foundDB : restoreDB
        const wroteDB = Number.isFinite(rec.wroteDB) ? rec.wroteDB : SILENT_DB
        this.#muteTargets.set(name, {
          foundDB, wroteDB, restoreDB, pending: !!rec.pending, moved: !!rec.moved
        })
      }
      return
    }
    if (!saved.on || !Number.isFinite(saved.targetDB)) return
    const name = saved.sourceName ?? this.programSources[0]?.sourceName
    if (!name) return
    this.#muteTargets.set(name, {
      foundDB: saved.targetDB, wroteDB: SILENT_DB, restoreDB: saved.targetDB, pending: false, moved: false
    })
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
    // The scene the switch belongs to, read before any await.
    const press = {scene: this.programSceneName, move: this.#programMoves}

    while (this.#blurInFlight) {
      if (this.#blurInFlightTarget === on && this.#blurInFlightMove === press.move) {
        const joined = await this.#blurInFlight
        // A press that joins an automatic switch still takes the hold.
        if (source === 'manual' && this.blurSource !== 'manual' && !this.#superseded(press)) {
          this.blurSource = 'manual'
          this.#saveBlurState(this.blurOn, this.blurScene)
        }
        return joined
      }
      await this.#blurInFlight.catch(() => {})
    }
    // Write nothing if the program moved while this was queued (its scene is stale), or if auto must wait.
    if (press.move !== this.#programMoves || (source === 'auto' && this.#autoMustWait(on))) {
      await this.#followProgram()
      return {on: this.blurOn, missing: [], skipped: true}
    }

    this.#blurInFlightTarget = on
    this.#blurInFlightMove = press.move
    const run = this.#applyBlur(on, source, press).finally(() => {
      this.#blurInFlight = null
      this.#blurInFlightTarget = null
      this.#blurInFlightMove = null
    })
    this.#blurInFlight = run
    const result = await run
    // The program moved during a manual switch. Auto may have compared against the state from before this
    // switch: apply it again.
    if (source === 'manual' && press.move !== this.#programMoves) await this.#followProgram()
    return result
  }

  /** Toggle from the committed state, so repeated presses during a switch give one switch. */
  async toggleBlur() {
    return this.setBlur(!this.blurOn)
  }

  async #applyBlur(on, source, press) {
    const {scene} = press
    const listed = await this.#listBlurSources()
    let inProgram = new Set()
    if (on) {
      const resp = await this.#call('GetSceneItemList', {sceneName: scene})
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
      this.#call('SetSourceFilterEnabled', {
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
          this.#call('SetSourceFilterEnabled', {sourceName: name, filterName: BLUR_FILTER_NAME, filterEnabled: false})))
        this.blurOn = false
        this.blurScene = null
        this.#saveBlurState(false, null)
      } else {
        // Part-way OFF: some filters may still be on. Stay "on" so a press retries.
        this.#saveBlurState(this.blurOn, this.blurScene)
      }
      throw failure
    }

    const changed = this.blurOn !== on
    this.blurOn = on
    this.blurScene = scene
    // During a transition the hold is kept here and released when it settles.
    this.blurSource = this.#superseded(press) ? 'auto' : source
    this.#saveBlurState(this.blurOn, this.blurScene)
    this.#priorityUpdate()
    if (changed && source === 'auto' && this.coverConfigured) {
      const elapsed = this.#coverTrueSince !== null ? Date.now() - this.#coverTrueSince : null
      console.log(`Cover: blur ${on ? 'on' : 'off'}${elapsed !== null ? ` after ${elapsed} ms` : ''}`)
    }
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
    if (target === null || this.#autoMustWait(target)) return
    const force = this.#unreconciled
    if (!force && target === this.blurOn && (!target || this.blurScene === this.programSceneName)) return
    const {skipped} = await this.setBlur(target, 'auto')
    // Only now: a switch that failed is re-checked by the next answer.
    if (force && !skipped && this.isConnected) this.#unreconciled = false
  }

  /** The cover endpoint's latest fresh answer. A manual hold keeps it for later. */
  async setCoverState(cover) {
    this.coverState = cover
    this.#coverFresh = true
    if (cover) {
      if (this.#coverTrueSince === null) this.#coverTrueSince = Date.now()
    } else {
      this.#coverTrueSince = null
      this.#restoredAutoMute = false
    }
    this.#armCoverMuteTimer()
    const results = await Promise.allSettled([this.#applyAuto(), this.#applyMuteAuto()])
    this.#armCoverMuteTimer()
    const failed = results.find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
  }

  /** A stale or failed poll changes nothing, and a pending mute step waits for a fresh answer. */
  noteCoverUnavailable() {
    this.#coverFresh = false
    this.#clearCoverMuteTimer()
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

  /** /obs mute state:auto: drop the manual hold; the endpoint's state applies. */
  async releaseMuteHold() {
    if (this.muteSource === 'manual') {
      this.muteSource = 'auto'
      this.#restoredAutoMute = false
      this.#saveMuteState()
    }
    await this.#applyMuteAuto()
    this.#priorityUpdate()
  }

  /**
   * The one mute switch. On: silence the program source (and the incoming source during a transition)
   * and remember the level each should return to. Off: restore the source now in program to its
   * remembered level; every other fader is left as it is.
   */
  async setMute(on, source = 'manual') {
    on = !!on
    if (!this.isConnected) return {on: this.muteOn, skipped: true}
    const press = {scene: this.programSceneName, move: this.#programMoves}

    while (this.#muteInFlight) {
      if (this.#muteInFlightTarget === on && this.#muteInFlightMove === press.move) {
        const joined = await this.#muteInFlight
        if (source === 'manual' && this.muteSource !== 'manual' && !this.#superseded(press)) {
          this.muteSource = 'manual'
          this.#restoredAutoMute = false
          this.#saveMuteState()
        }
        return joined
      }
      await this.#muteInFlight.catch(() => {})
    }
    if (press.move !== this.#programMoves || (source === 'auto' && this.#autoMuteMustWait(on))) {
      await this.#followProgram()
      return {on: this.muteOn, skipped: true}
    }

    this.#muteInFlightTarget = on
    this.#muteInFlightMove = press.move
    const run = this.#applyMute(on, source, press).finally(() => {
      this.#muteInFlight = null
      this.#muteInFlightTarget = null
      this.#muteInFlightMove = null
    })
    this.#muteInFlight = run
    const result = await run
    if (source === 'manual' && press.move !== this.#programMoves) await this.#followProgram()
    return result
  }

  async toggleMute() {
    return this.setMute(!this.muteOn)
  }

  #transitionMuteTarget(source) {
    const targetDB = this.transitionTargetDB
    if (isAtFadeFloor(source)) return targetDB > MUTE_DB ? targetDB : source.dB
    return Math.max(source.dB, targetDB)
  }

  async #setSourceLevel(source, dB) {
    if (dB <= SILENT_DB) await this.#silence(source.sourceName)
    else await this.#changeDB(source.sourceName, dB)
    source.dB = dB
  }

  #restoreTargetForSource(source) {
    const entry = this.#transitionInfo?.sources.get(source.sourceName)
    if (entry) return entry.restoreDB
    return source.dB
  }

  #muteTargetsForOn() {
    const out = []
    const seen = new Set()
    const add = (s) => {
      if (!s || seen.has(s.sourceName)) return
      seen.add(s.sourceName)
      out.push(s)
    }
    for (const s of this.programSources) add(s)
    if (this.#transitionPending() || this.#transitionRunning || this.#transitionInfo) {
      for (const s of this.previewSources) add(s)
    }
    if (this.#transitionInfo) {
      for (const entry of this.#transitionInfo.sources.values()) add(entry.source)
    }
    return out
  }

  #unmuteTargetSources() {
    const out = []
    const seen = new Set()
    const add = (s) => {
      if (!s || seen.has(s.sourceName)) return
      seen.add(s.sourceName)
      out.push(s)
    }
    const info = this.#transitionInfo
    if (info) {
      const switched = this.programSceneName === info.press.previewScene
      const current = switched ? this.programSources : this.previewSources
      const matching = current.filter((s) => info.sources.get(s.sourceName)?.role === 'preview')
      if (matching.length > 0) for (const s of matching) add(s)
      else for (const entry of info.sources.values()) if (entry.role === 'preview') add(entry.source)
      return out
    }
    for (const s of this.programSources) add(s)
    return out
  }

  async #applyMute(on, source, press) {
    if (on) return this.#applyMuteOn(source, press)
    return this.#applyMuteOff(source, press)
  }

  async #applyMuteOn(source, press) {
    if (this.#transitionInfo?.run) this.#transitionInfo.run.muteStopped = true
    if (this.#notRead.program || this.#reading.program > 0) {
      throw new Error('the program media sources could not be read')
    }
    await this.#ensureProgramSource({ required: true })
    if (this.programSources.length === 0) throw new Error('the program scene has no media source to mute')
    const scene = press.scene
    const wasOn = this.muteOn
    const changed = !wasOn
    const prev = {
      muteOn: this.muteOn,
      muteScene: this.muteScene,
      muteSource: this.muteSource,
      restoredAutoMute: this.#restoredAutoMute,
      records: new Map([...this.#muteTargets].map(([name, rec]) => [name, { ...rec }]))
    }
    const targets = this.#muteTargetsForOn()
    for (const s of targets) {
      if (this.#muteTargets.has(s.sourceName)) continue
      try {
        const volume = await this.#call('GetInputVolume', { inputName: s.sourceName })
        if (Number.isFinite(volume?.inputVolumeDb)) s.dB = volume.inputVolumeDb
      } catch {}
      this.#muteTargets.set(s.sourceName, {
        foundDB: s.dB,
        wroteDB: s.dB,
        restoreDB: this.#restoreTargetForSource(s),
        pending: true,
        moved: false
      })
    }
    const intentSource = this.#superseded(press) ? 'auto' : source
    // Save the intent and every level before the first write: a lost answer or a crash still restores.
    this.#saveMuteState(true, scene, intentSource)
    const written = []
    try {
      for (const s of targets) {
        const rec = this.#muteTargets.get(s.sourceName)
        if (!rec || rec.moved || !rec.pending) continue
        if (isAtInf(s)) {
          s.dB = SILENT_DB
          rec.wroteDB = SILENT_DB
          rec.pending = false
          continue
        }
        try {
          await this.#silence(s.sourceName)
          s.dB = SILENT_DB
          rec.wroteDB = SILENT_DB
          rec.pending = false
          written.push(s)
        } catch (err) {
          if (err?.unanswered) {
            // A write without an answer counts as possibly done: keep the saved intent and levels.
            s.dB = SILENT_DB
            rec.wroteDB = SILENT_DB
            rec.pending = false
            written.push(s)
            continue
          }
          throw err
        }
      }
    } catch (err) {
      for (const s of written) {
        const rec = prev.records.get(s.sourceName) ?? this.#muteTargets.get(s.sourceName)
        if (Number.isFinite(rec?.restoreDB)) {
          try { await this.#setSourceLevel(s, rec.restoreDB) } catch {}
        }
      }
      this.muteOn = prev.muteOn
      this.muteScene = prev.muteScene
      this.muteSource = prev.muteSource
      this.#restoredAutoMute = prev.restoredAutoMute
      this.#muteTargets = prev.records
      this.#saveMuteState(prev.muteOn, prev.muteScene, prev.muteSource)
      throw err
    }
    this.muteOn = true
    this.muteScene = scene
    this.muteSource = this.#superseded(press) ? 'auto' : source
    if (source === 'manual') this.#restoredAutoMute = false
    this.#saveMuteState()
    this.#priorityUpdate()
    if (changed && source === 'auto' && this.coverConfigured) {
      const elapsed = this.#coverTrueSince !== null ? Date.now() - this.#coverTrueSince : null
      console.log(`Cover: mute on${elapsed !== null ? ` after ${elapsed} ms` : ''}`)
    }
    return {on: true}
  }

  async #applyMuteOff(source, press) {
    const scene = press.scene
    const wasOn = this.muteOn
    const prev = { muteOn: this.muteOn, muteScene: this.muteScene, muteSource: this.muteSource }
    const intentSource = this.#superseded(press) ? 'auto' : source
    // Save the off intent before the first write; keep the levels until every fader is restored.
    this.#saveMuteState(false, scene, intentSource)
    const restored = new Set()
    const restoreProgram = async () => {
      for (const s of this.#unmuteTargetSources()) {
        if (restored.has(s.sourceName)) continue
        const rec = this.#muteTargets.get(s.sourceName)
        if (!rec || rec.moved) continue
        try {
          const volume = await this.#call('GetInputVolume', { inputName: s.sourceName })
          if (Number.isFinite(volume?.inputVolumeDb)) s.dB = volume.inputVolumeDb
        } catch {}
        const atWritten = sameLevel(s.dB, rec.wroteDB)
        const pendingMaybe = rec.pending &&
          (sameLevel(s.dB, SILENT_DB) || sameLevel(s.dB, rec.foundDB))
        if (!atWritten && !pendingMaybe) continue // a person moved the fader: leave it
        restored.add(s.sourceName)
        await this.#setSourceLevel(s, rec.restoreDB)
        rec.wroteDB = rec.restoreDB
        rec.pending = false
      }
    }
    try {
      await restoreProgram()
      if (press.move !== this.#programMoves) await restoreProgram()
    } catch (err) {
      this.#saveMuteState(prev.muteOn, prev.muteScene, prev.muteSource)
      throw err
    }
    this.muteOn = false
    this.muteScene = scene
    this.muteSource = this.#superseded(press) ? 'auto' : source
    if (source === 'manual') this.#restoredAutoMute = false
    this.#muteTargets.clear()
    this.#saveMuteState()
    this.#priorityUpdate()
    if (wasOn && source === 'auto' && this.coverConfigured) console.log('Cover: mute off')
    return {on: false}
  }

  #autoMuteMustWait(on) {
    const waitTransition = this.#transitionPending() && (this.muteOn || !on)
    return waitTransition || this.#notRead.program || this.#reading.program > 0
  }

  /** The program source list is normally read on connect or a scene event; read it on demand in tests too. */
  async #ensureProgramSource({ required = false } = {}) {
    if (this.programSources.length > 0) return
    if (!this.isConnected || !this.programSceneName || this.programSceneName === 'unknown') {
      if (required) throw new Error('the program media sources could not be read')
      return
    }
    try {
      const sources = await this.#fetchSources(this.programSceneName)
      if (sources.length > 0) {
        this.programSources = sources
        for (const source of sources) this.#readMedia(source.sourceName)
      }
    } catch (err) {
      console.log('Mute: could not read the program source: '+err)
      if (required) throw new Error('the program media sources could not be read')
      return
    }
    if (required && this.programSources.length === 0) throw new Error('the program scene has no media source to mute')
  }

  #autoMuteTarget() {
    if (this.coverState === null) return this.coverConfigured ? null : false
    if (!this.coverState) return false
    if (!this.#coverFresh) return null
    if (this.#restoredAutoMute && this.muteSource === 'auto' && this.muteOn) return true
    if (this.#coverTrueSince === null) return false
    return Date.now() - this.#coverTrueSince >= this.#coverMuteAfterMs
  }

  async #applyMuteAuto() {
    if (this.muteSource !== 'auto' || this.#awaitingReconcile) return
    // A switch still in flight may commit after the endpoint changed: apply the latest target once it lands.
    if (this.#muteInFlight) await this.#muteInFlight.catch(() => {})
    const target = this.#autoMuteTarget()
    if (target === null || this.#notRead.program || this.#reading.program > 0) {
      this.#armCoverMuteTimer()
      return
    }
    const force = this.#unreconciledMute
    if (target && this.muteOn) {
      try {
        await this.#ensureMutedProgram()
        if (force && this.isConnected) this.#unreconciledMute = false
      } finally {
        this.#armCoverMuteTimer()
      }
      return
    }
    // Automatic off waits for a transition to end; the transition-ended handler re-runs this.
    if (!target && this.muteOn && this.#transitionPending()) {
      this.#armCoverMuteTimer()
      return
    }
    if (!force && target === this.muteOn) {
      this.#armCoverMuteTimer()
      return
    }
    try {
      await this.setMute(target, 'auto')
      if (force && this.isConnected) this.#unreconciledMute = false
    } finally {
      this.#armCoverMuteTimer()
    }
  }

  #clearCoverMuteTimer() {
    clearTimeout(this.#coverMuteTimer)
    this.#coverMuteTimer = null
  }

  #armCoverMuteTimer() {
    this.#clearCoverMuteTimer()
    if (!this.coverConfigured || !this.coverState || !this.#coverFresh || this.#coverTrueSince === null) return
    if (this.muteSource !== 'auto' || this.muteOn || this.#awaitingReconcile) return
    const remaining = this.#coverMuteAfterMs - (Date.now() - this.#coverTrueSince)
    if (remaining <= 0) return
    this.#coverMuteTimer = setTimeout(() => {
      this.#coverMuteTimer = null
      this.#onCoverMuteDue().catch((err) => console.log('Cover mute failed: '+err))
    }, remaining)
  }

  async #onCoverMuteDue() {
    if (!this.#coverFresh || this.coverState !== true) return
    await this.#applyMuteAuto()
  }

  /** Keep every media source now in program at -inf while mute is on; retry a refused write on later polls. */
  async #ensureMutedProgram() {
    if (!this.muteOn || !this.isConnected || this.programSources.length === 0) return
    if (this.#muteInFlightTarget === false) return
    let changed = false
    let failed = null
    for (const source of this.programSources) {
      let rec = this.#muteTargets.get(source.sourceName)
      if (!rec) {
        try {
          const volume = await this.#call('GetInputVolume', { inputName: source.sourceName })
          if (Number.isFinite(volume?.inputVolumeDb)) source.dB = volume.inputVolumeDb
        } catch {}
        rec = {
          foundDB: source.dB,
          wroteDB: source.dB,
          restoreDB: this.#restoreTargetForSource(source),
          pending: true,
          moved: false
        }
        this.#muteTargets.set(source.sourceName, rec)
        changed = true
      }
      if (rec.moved || !rec.pending) continue
      if (!sameLevel(source.dB, rec.foundDB) && !sameLevel(source.dB, SILENT_DB)) {
        // A person moved the fader since the mute found it: leave their move alone.
        rec.moved = true
        rec.restoreDB = source.dB
        rec.wroteDB = source.dB
        rec.pending = false
        changed = true
        continue
      }
      if (isAtInf(source)) {
        rec.wroteDB = SILENT_DB
        rec.pending = false
        changed = true
        continue
      }
      this.#saveMuteState()
      try {
        await this.#silence(source.sourceName)
        source.dB = SILENT_DB
        rec.wroteDB = SILENT_DB
        rec.pending = false
        changed = true
      } catch (err) {
        if (err?.unanswered) {
          source.dB = SILENT_DB
          rec.wroteDB = SILENT_DB
          rec.pending = false
          changed = true
        } else {
          rec.pending = true
          failed = err
        }
      }
    }
    if (changed) this.#saveMuteState()
    if (failed) throw failed
  }

  async reconcileMute() {
    const move = this.#programMoves
    await this.#reconcileMute()
    if (move !== this.#programMoves) await this.#followProgram()
  }

  async #reconcileMute() {
    this.#unreconciledMute = false
    this.#restoredAutoMute = false
    await this.#ensureProgramSource()
    this.#muteTargets.clear()
    const saved = this.#loadMuteState()
    if (saved.source === 'manual' && saved.scene === this.programSceneName) {
      this.muteSource = 'manual'
      this.muteScene = saved.scene
      this.#restoreMuteTarget(saved)
      await this.setMute(saved.on, 'manual')
      return
    }
    this.muteSource = 'auto'
    this.muteOn = !!saved.on
    this.muteScene = saved.on ? saved.scene : null
    if (saved.on) {
      this.#restoreMuteTarget(saved)
      this.#restoredAutoMute = true
    }
    if (this.coverConfigured && this.coverState === null) {
      // Nothing known about the endpoint: leave the fader as it is.
      this.#unreconciledMute = true
      return
    }
    if (this.coverState === true && this.#restoredAutoMute && this.#coverTrueSince === null) {
      this.#coverTrueSince = Date.now()
    }
    const target = this.#autoMuteTarget()
    if (target !== null) await this.setMute(target, 'auto')
  }

  // Ruling: the blur never comes off while the picture it hides can still be on the stream.
  #transitionPending() {
    return this.#botAwaitingEnd || this.#obsTransitioning
  }

  // Auto may still switch blur on from off during a transition: that takes nothing off.
  #autoMustWait(on) {
    return this.#transitionPending() && (this.blurOn || !on)
  }

  /** The program has left the scene of this press for good: the press takes no hold. */
  #superseded(press) {
    return press.move !== this.#programMoves && !this.#transitionPending()
  }

  #onProgramScene(scene) {
    if (scene !== this.programSceneName) {
      this.programSceneName = scene
      this.#programMoves++
    }
    this.#releaseLeftHold()
  }

  /** A manual press belongs to the scene it was made on. Released once the program has settled elsewhere. */
  #releaseLeftHold() {
    if (this.#transitionPending()) return
    if (this.blurSource === 'manual' && this.blurScene !== this.programSceneName) {
      this.blurSource = 'auto'
      this.#saveBlurState(this.blurOn, this.blurScene)
    }
    if (this.muteSource === 'manual' && this.muteScene !== this.programSceneName) {
      this.muteSource = 'auto'
      this.#restoredAutoMute = false
      this.#saveMuteState()
    }
  }

  #clearTransition() {
    this.#botAwaitingEnd = false
    this.#obsTransitioning = false
  }

  /**
   * The bot's transition is over and no SceneTransitionEnded came (it was interrupted): the scene change alone
   * decides. The bot's guard can end as early as the trigger, so OBS's transition duration is waited out too.
   */
  async #giveUpOnTransitionEnd() {
    if (!this.#botAwaitingEnd) return
    const transition = this.#botTransitions
    let durationMs = MAX_TRANSITION_DURATION_MS // unknown: the old picture may be on the stream that long
    try {
      // OBS answers null for a fixed transition: that is unknown too.
      const {transitionDuration} = await this.#call('GetCurrentSceneTransition')
      if (Number.isFinite(transitionDuration) && transitionDuration > 0) durationMs = transitionDuration
    } catch (err) {
      console.log('Blur: could not read the transition duration: '+err)
    }
    await sleep(durationMs)
    if (transition !== this.#botTransitions || !this.#botAwaitingEnd) return
    this.#clearTransition()
    this.#releaseLeftHold()
    await this.#followProgram()
  }

  async #followProgram() {
    try {
      await this.#applyAuto()
    } catch (err) {
      console.log('Blur scene check failed: '+err)
    }
    try {
      await this.#applyMuteAuto()
    } catch (err) {
      console.log('Mute scene check failed: '+err)
    }
  }

  // Outside: obs-websocket v5 does not send SceneTransitionEnded for an interrupted transition, and states no
  // order between it and CurrentProgramSceneChanged.
  async #onTransitionEnded() {
    this.#clearTransition()
    this.#releaseLeftHold()
    if (this.#blurInFlight) await this.#blurInFlight.catch(() => {})
    if (this.#muteInFlight) await this.#muteInFlight.catch(() => {})
    let update = null
    try {
      const read = this.#reads.program
      const cur = await this.#call('GetCurrentProgramScene')
      const scene = cur.currentProgramSceneName
      // A scene event that arrived meanwhile is newer than this answer. A new name takes its sources with it:
      // the side is not read until it has both.
      if (read === this.#reads.program && scene !== this.programSceneName) {
        this.#onProgramScene(scene)
        update = this.#updateProgramScene(scene).then(() => this.#priorityUpdate(),
          (err) => console.log('Program scene update failed: '+err))
      }
    } catch (err) {
      console.log('Blur transition check failed: '+err)
      return
    }
    await this.#followProgram()
    if (update) await update
  }

  /**
   * On connect. A saved manual state for the current scene is kept. Otherwise the
   * endpoint decides; with no answer yet (or none configured) nothing is switched
   * off, unless there is no cover endpoint at all.
   */
  async reconcileBlur() {
    const move = this.#programMoves
    try {
      await this.#reconcileBlur()
    } finally {
      this.#awaitingReconcile = false
    }
    // A scene change during the reconcile may not have been applied: auto was held off.
    if (move !== this.#programMoves) await this.#followProgram()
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

  async fetchSceneList() {
    if (!this.isConnected) return;

    let data = await this.#call('GetSceneList');
    this.scenes = data.scenes;

    return this.scenes;
  }

  async nextPreviewScene() {
    if (!this.isConnected) return;

    let index = this.previewSceneIndex;
    index++;
    if (index < this.scenes.length) {
      this.#logFailure(this.#call("SetCurrentPreviewScene", {sceneName: this.scenes[index].sceneName}));
    }
  }

  async prevPreviewScene() {
    if (!this.isConnected) return;

    let index = this.previewSceneIndex;
    index--;
    if (index >= 0) {
      this.#logFailure(this.#call("SetCurrentPreviewScene", {sceneName: this.scenes[index].sceneName}));
    }
  }

  async setPreviewSourceVolume(dB) {
    if (!this.isConnected || (this.previewSources.length < 1 && !this.#notRead.preview)) return;

    const source = this.previewSources[0]
    const heldByMute = !!source && this.muteOn && this.#muteTargets.has(source.sourceName)
    // Moving the fader of a source the bot left at the floor would put it on the stream: only the target changes.
    // So too while the preview is being read or the mute holds this source.
    if (source && !isAtFadeFloor(source) && !heldByMute) await this.#changeDB(source.sourceName, dB)
    this.transitionTargetDB = dB;
  }

  async mutePreviewSource() {
    if (!this.isConnected || this.previewSources.length < 1) return null;

    const source = this.previewSources[0]
    await this.#silence(source.sourceName)
    source.dB = SILENT_DB
    return { sourceName: source.sourceName }
  }

  async unmutePreviewSource() {
    if (!this.isConnected || this.previewSources.length < 1) return null;

    const source = this.previewSources[0]
    let muteCleared = false
    if (source.muted) {
      await this.#setMute(source.sourceName, false)
      source.muted = false
      muteCleared = true
    }
    let movedTo = null
    const heldByMute = this.muteOn && this.#muteTargets.has(source.sourceName)
    if (!heldByMute && isAtFadeFloor(source)) {
      await this.#changeDB(source.sourceName, this.transitionTargetDB)
      source.dB = this.transitionTargetDB
      movedTo = this.transitionTargetDB
    }
    return { sourceName: source.sourceName, movedTo, currentDB: source.dB, muteCleared }
  }

  // The media and timetable buttons resolve to null once OBS has accepted the press, otherwise to why nothing
  // happened. They never reject. What the press did reaches the status box through OBS's media events.
  async playPausePreviewSource() {
    return this.#pressSource('preview', (name) => this.#togglePlayPause(name))
  }

  async playPauseProgramSource() {
    return this.#pressSource('program', (name) => this.#togglePlayPause(name))
  }

  async reloadPreviewSource() {
    return this.#pressSource('preview', (name) => this.#reloadSource(name))
  }

  async reloadProgramSource() {
    return this.#pressSource('program', (name) => this.#reloadSource(name))
  }

  async #pressSource(side, act) {
    if (!this.isConnected) return 'OBS is not connected.'
    if (this.#notRead[side]) return `the bot has not read the ${side} scene from OBS yet.`
    const source = this[`${side}Sources`][0]
    if (!source) return `there is no ${side} media source.`
    return this.#outcome(act(source.sourceName))
  }

  async #outcome(request, unknown = PRESS_UNKNOWN) {
    try {
      await request
      return null
    } catch (err) {
      console.log('OBS request failed: '+err)
      if (err?.restarted) return isRefusal(err) ? RELOAD_SETTINGS_REFUSED : RELOAD_SETTINGS_UNKNOWN
      return isRefusal(err) ? PRESS_REFUSED : unknown
    }
  }

  async retransformPreviewSource() {
    if (!this.isConnected || this.previewSources.length < 1) return;

    let sceneName = this.previewSceneName;
    let sceneItemName = this.previewSources[0].sourceName;
    let sceneItemId = this.previewSources[0].sceneItemId;
    console.log(`GetSceneItemProperties: ${sceneName} / ${sceneItemName}`);

    let properties = await this.#call('GetSceneItemTransform', { sceneName: sceneName, sceneItemId: sceneItemId });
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
    
    this.#logFailure(this.#call('SetSceneItemTransform', {sceneName: sceneName, sceneItemId: sceneItemId, sceneItemTransform: newProps }));
  }

  // True from the press until the crossfade has ended and the studio transition has been sent. A second
  // press inside that window would start a second fade over the first (#6).
  #transitionRunning = false
  // The sources and intended levels of the bot's transition, while it is running. Mute uses them to know what
  // the fade was going to and which sources must be stopped/silenced.
  #transitionInfo = null

  async transition() {
    if (!this.isConnected) return;
    if (this.#transitionRunning) {
      return { ignored: true, notice: 'A transition is already running.' }
    }
    const notRead = ['preview', 'program'].filter((side) => this.#notRead[side])
    if (notRead.length > 0) {
      for (const side of notRead) this.#logFailure(this.#readAgain(side))
      return { ignored: true, notice: `The bot has not read the ${notRead.join(' and ')} scene from OBS yet. Reading it again: press Transition again in a few seconds.` }
    }
    this.#transitionRunning = true
    this.#botAwaitingEnd = true
    this.#botTransitions++
    // Nothing of this transition is sent once this connection has closed.
    const connection = this.#connection.signal

    // What the press saw. Read before the first await: an OBS event can replace any of it, and a preview
    // that arrives from here on sets the target of the next transition.
    const press = {
      programSource: this.programSources[0],
      previewSource: this.previewSources[0],
      programSources: [...this.programSources],
      previewSources: [...this.previewSources],
      targetDB: this.transitionTargetDB,
      // The pair this transition is for, and the levels to put back if it is stopped before the switch (#30).
      programScene: this.programSceneName,
      previewScene: this.previewSceneName,
      programDB: this.programSources[0]?.dB,
      previewDB: this.previewSources[0]?.dB,
      deadline: Date.now() + STOP_DEADLINE_MS,
      fadeMs: this.transitionCrossfadeDurationSecs * 1000,
      visualDelayMs: this.transitionVisualDelaySecs * 1000,
    }

    // Crossfade audio in NUDGE_DB increments to the target over the fade time. Refused volume writes end up
    // in `refused`, by source name; `written` holds the sources a write was sent for. Every request of the
    // transition goes through `noted`, which counts the unanswered ones.
    const stop = new AbortController()
    const run = {
      refused: new Map(), written: new Set(), unanswered: 0,
      muteStopped: this.muteOn,
      signal: AbortSignal.any([connection, stop.signal]),
      noted: (request) => request.catch((err) => {
        if (err?.unanswered) run.unanswered++
        throw err
      }),
    }
    const transitionSources = new Map()
    for (const s of press.programSources) {
      transitionSources.set(s.sourceName, { source: s, role: 'program', restoreDB: SILENT_DB })
    }
    for (const [i, s] of press.previewSources.entries()) {
      if (transitionSources.has(s.sourceName)) continue
      transitionSources.set(s.sourceName, {
        source: s,
        role: 'preview',
        restoreDB: i === 0 ? this.#transitionMuteTarget(s) : s.dB
      })
    }
    this.#transitionInfo = { press, sources: transitionSources, run, muteStopped: this.muteOn }

    try {
      if (press.previewSource?.isLocal) {
        await run.noted(this.#playSource(press.previewSource.sourceName));
      }
    } catch (err) {
      console.log('Transition: could not start the preview source: '+err)
      press.playUnanswered = !!err?.unanswered
    }

    const crossfade = this.#crossfadeTransitionToTarget(press, run);

    // Why the transition was stopped; the first reason counts. `lower`: the pair's program scene is known to be
    // on air, so the levels can be put back. Otherwise nothing is lowered (#30).
    let stopped = null
    let note = null
    const stopFades = (why, {lower = false} = {}) => {
      stopped ??= {why, lower}
      stop.abort()
    }

    // Delay by the visual delay before triggering OBS transition
    const trigger = sleep(press.visualDelayMs, connection)
      .then(() => this.#triggerPair(press, run, connection, stopFades))
      .then((said) => { note = said })

    // However the fade ends, the next press is allowed again. Only the trigger step stops a transition: a stop is
    // acted on without waiting for the fades, which may have writes still out; the deadline bounds that wait.
    const rest = Promise.allSettled([crossfade, trigger]).then((results) => {
      for (const r of results) {
        if (r.status === 'rejected' && !stopped) console.log('Transition: crossfade failed: '+r.reason)
      }
    })
    const failure = trigger.catch(() => {}).then(async () => {
      let notice = null
      try {
        if (!stopped) {
          await rest
          stopped = await this.#lookAtProgram(press, connection)
        }
        if (stopped && !connection.aborted) {
          notice = `Transition stopped: ${stopped.why} ${await this.#settleLevels(stopped, press, run, rest, connection)}`
        } else {
          notice = [note, this.#refusedNotice(run.refused)].filter(Boolean).join(' ') || null
        }
        if (connection.aborted && (stopped || run.written.size > 0)) {
          notice = 'The connection to OBS closed during the transition: the levels may be left partway through the fade. Check the picture and the levels.'
        }
      } finally {
        this.#transitionRunning = false
        if (this.#transitionInfo?.press === press) this.#transitionInfo = null
      }
      this.#giveUpOnTransitionEnd().catch((err) => console.log('Blur transition check failed: '+err))
      return notice
    })
    // failure resolves once the transition is over: null, or the one message for the operator.
    return { ignored: false, failure }
  }

  /**
   * The trigger switches to whatever is in preview, so it is sent only if OBS still has the pair of the press.
   * Returns a note for the presser, or null.
   */
  async #triggerPair(press, run, connection, stopFades) {
    if (connection.aborted) return null
    // Ask OBS: a scene event may still be on its way.
    const [program, preview] = await Promise.allSettled([
      run.noted(this.#call('GetCurrentProgramScene')),
      run.noted(this.#call('GetCurrentPreviewScene')),
    ])
    if (connection.aborted) return null
    // No await from here to the trigger.
    const asked = program.value?.currentProgramSceneName
    const pairDiffers = press.previewScene !== press.programScene
    // OBS has taken the incoming scene without the bot: the audio must go on following the picture.
    const switched = () => pairDiffers && this.programSceneName === press.previewScene
    const onAir = () => this.programSceneName === press.programScene
    if (switched() || (pairDiffers && asked === press.previewScene)) {
      return 'OBS had already switched to the incoming scene, so the bot did not trigger again. The audio crossfade went on.'
    }
    if (preview.reason?.unanswered || program.status === 'rejected') {
      stopFades('the bot could not ask OBS which scenes are up.')
    } else if (asked !== press.programScene || !onAir()) {
      stopFades('the program scene changed before the switch.')
    } else if (preview.status === 'rejected') {
      stopFades(`OBS rejected reading the preview scene (${preview.reason?.message ?? preview.reason}).`, {lower: true})
    } else if (preview.value.currentPreviewSceneName !== press.previewScene || this.previewSceneName !== press.previewScene) {
      stopFades('the preview scene changed before the switch.', {lower: true})
    } else {
      try {
        // Again: an unrelated transition may have ended since the press.
        this.#botAwaitingEnd = true
        await run.noted(this.#call('TriggerStudioModeTransition'));
        if (this.#transitionAdvanceEnabled) {
          this.ttAdvance();
        }
      } catch (err) {
        console.log('Transition: TriggerStudioModeTransition failed: '+err)
        if (connection.aborted || switched()) return null
        if (err?.unanswered) {
          // OBS may still run it later.
          stopFades('OBS did not answer the studio transition, so the picture may or may not switch.')
        } else {
          stopFades(`OBS rejected the studio transition (${err?.message ?? err}).`, {lower: onAir()})
        }
      }
    }
    return null
  }

  /**
   * Once the writes of an unstopped transition are done: the program must be on the incoming scene, whatever the
   * bot was told on the way. Returns null if it is, otherwise the reason to stop with nothing lowered (#30).
   */
  async #lookAtProgram(press, connection) {
    if (connection.aborted || press.programScene === press.previewScene) return null
    try {
      const read = this.#reads.program
      const {currentProgramSceneName} = await this.#call('GetCurrentProgramScene')
      // A program event that arrived meanwhile is newer than the answer. Without one the cached name may lag.
      const program = read === this.#reads.program ? currentProgramSceneName : this.programSceneName
      return program === press.previewScene ? null : {why: 'the program is not on the incoming scene.'}
    } catch (err) {
      console.log('Transition: could not read the program scene: '+err)
      return {why: 'the bot could not ask OBS which scene is on program.'}
    }
  }

  /**
   * The level writes of a stopped transition, on the press's connection only. With the pair's program scene on
   * air, both sources go back to their levels from before the press, the incoming one only once OBS has accepted
   * the program's and no request of the transition is unanswered. In every other case nothing is lowered: the
   * program source is raised to its old level and the incoming one to the target. Returns what to tell the operator.
   */
  async #settleLevels(stopped, press, run, rest, connection) {
    const {programSource, previewSource, programScene, programDB, previewDB, targetDB, deadline} = press
    const inTime = async (promise) => {
      const done = new AbortController()
      const late = sleep(Math.max(0, deadline - Date.now()), AbortSignal.any([connection, done.signal]))
      try {
        return await Promise.race([promise, late])
      } finally {
        done.abort()
      }
    }
    const asked = new Map() // source name -> the level last sent
    const failed = new Map() // source name -> why its level is not known to be set
    // True once OBS has accepted the level.
    const set = async (source, dB) => {
      if (connection.aborted) return false
      const name = source.sourceName
      if (this.muteOn && this.#muteTargets.has(name)) dB = SILENT_DB
      asked.set(name, dB)
      failed.set(name, 'no answer from OBS')
      try {
        await run.noted(dB <= SILENT_DB ? this.#silence(name) : this.#changeDB(name, dB))
        source.dB = dB
        failed.delete(name)
        return true
      } catch (err) {
        console.log(`Transition: could not set the level of ${name}: ${err}`)
        failed.set(name, err?.message ?? err)
        return false
      }
    }

    // Outside: obs-websocket handles each message on its own thread-pool thread (WebSocketServer::onMessage), so
    // a fade write still out could run after a level write sent now. Wait for the fades' answers first.
    await inTime(rest)

    if (stopped.lower) {
      // The program first: it is the one that is on air.
      const accepted = !run.written.has(programSource) || await inTime(set(programSource, programDB))
      const onAir = () => this.programSceneName === programScene
      if (!connection.aborted && accepted && run.unanswered === 0 && onAir()) {
        if (run.written.has(previewSource)) await inTime(set(previewSource, previewDB))
        // One look: OBS may have left the pair's program scene while the levels were put back.
        if (connection.aborted) return ''
        try {
          const now = await inTime(run.noted(this.#call('GetCurrentProgramScene')))
          if (now?.currentProgramSceneName === programScene && onAir()) {
            return failed.size === 0 ? 'The levels are back to what they were before the press.' : this.#levelsNotice(failed, [])
          }
        } catch (err) {
          console.log('Transition: could not read the program scene: '+err)
        }
      }
    }

    // By name, the higher level winning: the two scenes may share a source.
    const wanted = new Map()
    for (const [source, dB] of [[programSource, programDB], [previewSource, targetDB]]) {
      if (!source) continue
      const wantDB = this.muteOn && this.#muteTargets.has(source.sourceName) ? SILENT_DB : dB
      if (!(wanted.get(source.sourceName)?.dB >= wantDB)) wanted.set(source.sourceName, {source, dB: wantDB})
    }
    // All at once, each only once.
    await inTime(Promise.all([...wanted.values()]
      .filter(({source, dB}) => !(source.dB > dB) && asked.get(source.sourceName) !== dB)
      .map(({source, dB}) => set(source, dB))))
    return this.#levelsNotice(failed, [...wanted.keys()].filter((name) => !failed.has(name)))
  }

  #levelsNotice(failed, up) {
    const said = []
    if (failed.size > 0) said.push(`OBS did not take a level write for ${[...failed].map(([name, why]) => `${name} (${why})`).join(' and ')}.`)
    if (up.length > 0) said.push(`${up.join(' and ')} ${up.length > 1 ? 'are both' : 'is'} up.`)
    said.push('Check the picture and the levels.')
    return said.join(' ')
  }

  async ttAdvance() {
    return this.#pressTimetable({advance: 'advance', retract: 'retract'})
  }

  async ttRetract() {
    return this.#pressTimetable({advance: 'retract', retract: 'advance'})
  }

  async #pressTimetable(directions) {
    if (!this.isConnected) return 'OBS is not connected.'
    const direction = directions[this.#ttTransitionDirection]
    if (!direction) return 'there is no timetable direction configured (tt_transition_direction).'
    const sent = this.#timetable(direction)
    // Arrows and transitions alike. Not awaited: neither waits for the movement.
    this.#readTimetable(sent)
    return this.#outcome(sent, TIMETABLE_UNKNOWN)
  }

  /** Where the timetable stands, in words: undefined when not configured, null while unknown. */
  get timetableStatus() {
    return this.#ttSettings ? this.#ttStatus : undefined
  }

  /** For the status refresh: one read, which picks up a move made outside the bot. */
  refreshTimetable() {
    if (this.isConnected && !this.#ttReading) this.#readTimetable()
  }

  /**
   * Read where the timetable stands. `key` is the request of a key just sent: what was read before it is
   * dropped, and the movement is waited for. Only the latest read, on the connection it started on, counts.
   */
  async #readTimetable(key) {
    if (!this.#ttSettings) return
    const read = ++this.#ttReads
    const connection = this.#connection.signal
    const current = () => read === this.#ttReads && !connection.aborted
    this.#ttReading = true
    if (key) this.#ttStatus = null
    let status
    try {
      // Refused or unanswered, the position is read all the same.
      await key?.catch(() => {})
      const position = key ? await this.#settledPosition(current, connection) : await this.#readTimetablePosition()
      status = describePosition(position, this.#ttSettings)
    } catch (err) {
      if (current()) console.log('Could not read the timetable position: '+err)
      status = 'not readable'
    }
    if (!current()) return
    this.#ttReading = false
    const changed = status !== this.#ttStatus
    this.#ttStatus = status
    if (key || changed) this.#priorityUpdate()
  }

  // The position once two reads agree; at the limit, the last one read.
  async #settledPosition(current, connection) {
    await sleep(this.#ttSettings.moveMs, connection)
    const deadline = Date.now() + TT_SETTLE_LIMIT_MS
    let last, position
    while (current()) {
      position = await this.#readTimetablePosition()
      if (Math.abs(position - last) < TT_SAME_POSITION || Date.now() >= deadline) break
      last = position
      await sleep(TT_READ_APART_MS, connection)
    }
    return position
  }

  // The one place that knows which value OBS moves. The item's id changes with the scene collection, so it is
  // looked up each time.
  async #readTimetablePosition() {
    const {scene, item} = this.#ttSettings
    const {sceneItemId} = await this.#call('GetSceneItemId', {sceneName: scene, sourceName: item})
    const {sceneItemTransform} = await this.#call('GetSceneItemTransform', {sceneName: scene, sceneItemId})
    const {positionY} = sceneItemTransform
    if (!Number.isFinite(positionY)) throw new Error('the item has no vertical position')
    return positionY
  }

  // Returns a notice for the presser when nothing was written, null otherwise.
  async nudgeProgramSofter() {
    if (!this.isConnected) return null;

    return this.#changeDeltaProgramDB(-NUDGE_DB)
  }

  async nudgeProgramLouder() {
    if (!this.isConnected) return null;

    return this.#changeDeltaProgramDB(NUDGE_DB)
  }

  async nudgePreviewSofter() {
    if (!this.isConnected) return;

    if (!isAtFadeFloor(this.previewSources[0] ?? { dB: 0 })) this.#logFailure(this.#changeDeltaPreviewDB(-NUDGE_DB))
    this.transitionTargetDB -= NUDGE_DB
  }

  async nudgePreviewLouder() {
    if (!this.isConnected) return;

    if (!isAtFadeFloor(this.previewSources[0] ?? { dB: 0 })) this.#logFailure(this.#changeDeltaPreviewDB(NUDGE_DB))
    this.transitionTargetDB += NUDGE_DB
  }

  async #togglePlayPause(sourceName) {
    const data = await this.#call("GetMediaInputStatus", {inputName: sourceName});
    if (data.mediaState == "OBS_MEDIA_STATE_PLAYING") {
      await this.#call('TriggerMediaInputAction', { inputName: sourceName, mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE" })
    } else {
      await this.#call('TriggerMediaInputAction', { inputName: sourceName, mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY" })
    }
  }

  #refusedNotice(refused) {
    if (refused.size === 0) return null
    const list = [...refused].map(([name, {err, silencing}]) =>
      `${name} (${err?.message ?? err})${silencing ? ', which may still be audible' : ''}`)
    return `OBS rejected a volume write during the transition for ${list.join(' and ')}. Check the level.`
  }

  // A volume write of the transition. A write OBS refuses is noted and not retried, and the transition goes on.
  // Once the transition is stopped or its connection has closed it throws, which stops that fade.
  // Returns 'ok', 'refused' or 'unanswered'.
  async #transitionWrite(source, {refused, written, signal, noted}, write, {silencing = false} = {}) {
    signal.throwIfAborted()
    written.add(source)
    try {
      await noted(write())
      return 'ok'
    } catch (err) {
      signal.throwIfAborted()
      if (!refused.has(source.sourceName)) console.log(`Transition: volume write for ${source.sourceName} failed: ${err}`)
      if (silencing || !refused.has(source.sourceName)) refused.set(source.sourceName, {err, silencing})
      return err?.unanswered ? 'unanswered' : 'refused'
    }
  }

  async #crossfadeTransitionToTarget({ programSource, previewSource, targetDB, fadeMs, playUnanswered }, run) {
    if (!this.isConnected || !programSource || !previewSource) return;

    // OBS mute silences nothing on the stream (#4) and only hides the meter: clear one someone set.
    if (previewSource.muted) {
      run.signal.throwIfAborted()
      await run.noted(this.#setMute(previewSource.sourceName, false))
      previewSource.muted = false
    }

    // A preview source at -inf starts its fade at the floor, but only when the target is above the floor:
    // lifting it otherwise would put it on the stream without a fade.
    const previewOriginalDB = previewSource.dB
    const previewAtFloor = isAtFadeFloor(previewSource)
    const liftPreview = previewAtFloor && targetDB > MUTE_DB
    // The fade goes up from the floor, also after a refused lift.
    const previewStartDB = liftPreview ? MUTE_DB : previewSource.dB
    // The level the incoming source would play at without mute; remembered while mute is on.
    const previewMuteTarget = previewAtFloor
      ? (targetDB > MUTE_DB ? targetDB : previewOriginalDB)
      : Math.max(previewOriginalDB, targetDB)

    // The preview only moves up: one already at or above the target is left alone, as before #4.
    const previewFades = (!previewAtFloor || liftPreview) && previewStartDB < targetDB
    // The program only moves down: one already at or below the floor gets the -inf write and no fade.
    const programFades = programSource.dB > MUTE_DB
    const previewSteps = previewFades ? fadeSteps(previewStartDB, targetDB) : 0
    const programSteps = programFades ? fadeSteps(programSource.dB, MUTE_DB) : 0
    console.log(`Crossfade: ${previewSteps} nudges of ${previewSource.sourceName}, ${programSteps} of ${programSource.sourceName}`)
    if (!previewFades) {
      console.log(`Crossfade: source ${previewSource.sourceName} is at or above ${targetDB}`)
    }

    const silencePreviewForMute = async () => {
      if (!this.#muteTargets.has(previewSource.sourceName)) {
        this.#muteTargets.set(previewSource.sourceName, {
          foundDB: previewSource.dB,
          wroteDB: previewSource.dB,
          restoreDB: previewMuteTarget,
          pending: true,
          moved: false
        })
        this.#saveMuteState()
      }
      const outcome = await this.#transitionWrite(previewSource, run,
        () => this.#silenceProgram(previewSource), {silencing: true})
      const rec = this.#muteTargets.get(previewSource.sourceName)
      if (rec && outcome !== 'refused') {
        rec.wroteDB = SILENT_DB
        rec.pending = false
        this.#saveMuteState()
      }
    }

    // A fade with an unanswered write sends no more steps, only its final write: a silent OBS costs few time
    // limits (#25). An unanswered play request counts for the incoming fade: it has spent one already.
    let previewStalled = !!playUnanswered
    if (liftPreview && !previewStalled && !this.muteOn) {
      const lift = await this.#transitionWrite(previewSource, run,
        () => this.#changeDB(previewSource.sourceName, MUTE_DB))
      if (lift === 'ok') previewSource.dB = MUTE_DB
      previewStalled = lift === 'unanswered'
    }
    const fadePreview = async () => {
      if (this.muteOn) {
        await silencePreviewForMute()
        return
      }
      if (previewSteps === 0) return
      const stalled = previewStalled ||
        await this.#fadeSource(previewSource, previewStartDB, targetDB, fadeMs, run, { stopOnMute: true })
      if (this.muteOn) {
        await silencePreviewForMute()
        return
      }
      if (!stalled) return
      const last = await this.#transitionWrite(previewSource, run,
        () => this.#changeDB(previewSource.sourceName, targetDB))
      if (last === 'ok') previewSource.dB = targetDB
    }
    const fadeProgram = async () => {
      if (programSteps === 0) return
      await this.#fadeSource(programSource, programSource.dB, MUTE_DB, fadeMs, run, { stopOnMute: true })
    }
    // Both fades stop before the transition counts as ended (#25).
    const failed = (await Promise.allSettled([fadePreview(), fadeProgram()])).find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
    // The old program ends at -inf and stays there: muted at 0 dB it would still be heard (#4). A fader
    // between the floor and -inf is not silent either, so it is silenced here too. Only after both fades: until
    // the incoming source is up, this one is what the stream hears.
    await this.#transitionWrite(programSource, run,
      () => this.#silenceProgram(programSource), {silencing: true})
  }

  // One fade step per tick, and the next tick waits for OBS to answer. A tick that comes due while OBS is
  // still answering is dropped, so two writes never overlap. Callers pass one direction; every write is
  // clamped to the target, so the last step lands on it and none goes past it.
  // Returns true when it gave up on an unanswered write with steps still to go.
  async #fadeSource(source, startDB, targetDB, durationMs, run, { stopOnMute = false } = {}) {
    const steps = fadeSteps(startDB, targetDB)
    if (steps < 1) return false
    const stepDB = targetDB > startDB ? NUDGE_DB : -NUDGE_DB
    const intervalMs = durationMs / steps
    for (let step = 1; step <= steps; step++) {
      if (stopOnMute && (this.muteOn || run.muteStopped)) return false
      const tickStart = Date.now()
      const nextDB = startDB + step * stepDB
      const valueDB = stepDB > 0 ? Math.min(nextDB, targetDB) : Math.max(nextDB, targetDB)
      const outcome = await this.#transitionWrite(source, run,
        () => this.#changeDB(source.sourceName, valueDB))
      if (outcome === 'ok') source.dB = valueDB
      if (outcome === 'unanswered') return step < steps
      if (stopOnMute && (this.muteOn || run.muteStopped)) return false
      const remainingMs = intervalMs - (Date.now() - tickStart)
      if (remainingMs > 0) await sleep(remainingMs, run.signal)
    }
    return false
  }

  async #reloadSource(sourceName) {
    let data = await this.#call('GetInputSettings', { inputName: sourceName })
    await this.#call('TriggerMediaInputAction', { inputName: sourceName, mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART"})
    try {
      await this.#call('SetInputSettings', {
        inputName: sourceName,
        inputSettings: data.inputSettings
      })
    } catch (err) {
      throw Object.assign(err, {restarted: true})
    }
  }

  async #setMute(sourceName, isMuted) {
    await this.#call("SetInputMute", { inputName: sourceName, inputMuted: isMuted })
  }
  
  // obs-websocket takes nothing below -100 dB (#7). A program source at -inf cannot go softer; one that
  // would pass the floor goes to -inf. The stored level only moves once OBS has accepted the write.
  async #changeDeltaProgramDB(deltaDB) {
    if (this.programSources.length < 1) return null;
    let source = this.programSources[0];
    if (deltaDB > 0 && this.muteOn) return 'Program is muted.'
    if (deltaDB < 0 && isAtInf(source)) return 'Program source is already at -inf.'
    const nextDB = source.dB + deltaDB;

    try {
      if (nextDB <= SILENT_DB) {
        await this.#silence(source.sourceName)
        source.dB = SILENT_DB
      } else {
        await this.#changeDB(source.sourceName, nextDB)
        source.dB = nextDB
      }
    } catch (err) {
      console.log('Program volume change failed: '+err)
      return `OBS rejected the program volume change: ${err?.message ?? err}`
    }
    return null
  }

  async #changeDeltaPreviewDB(deltaDB) {
    if (this.previewSources.length < 1) return;
    let source = this.previewSources[0];
    if (this.muteOn && this.#muteTargets.has(source.sourceName)) return;
    source.dB += deltaDB;

    await this.#changeDB(source.sourceName, source.dB)
  }

  async #playSource(sourceName) {
    // console.log("#playSource: "+sourceName)
    await this.#call('TriggerMediaInputAction', { inputName: sourceName, mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY"})
  }

  async #silence(sourceName) {
    await this.#call('SetInputVolume', { inputName: sourceName, inputVolumeMul: 0 })
  }

  async #silenceProgram(source) {
    await this.#silence(source.sourceName)
    source.dB = SILENT_DB
  }

  async #changeDB(sourceName, newDB) {
    await this.#call('SetInputVolume', { inputName: sourceName, inputVolumeDb: newDB })
  }

  async #timetable (direction) {
    if (direction === 'retract') {
      // this.#call('TriggerHotkeyByName', { hotkeyName: 'ROTATE_ccw' })
      return this.#call('TriggerHotkeyByKeySequence', { keyId: 'OBS_KEY_NUMASTERISK' })
    } else {
      // this.#call('TriggerHotkeyByName', { hotkeyName: 'ROTATE_cw' })
      return this.#call('TriggerHotkeyByKeySequence', { keyId: 'OBS_KEY_NUMMINUS' })
    }
  }

  /**
   * @param nconf
   * @param {Function} priorityUpdateFunc
   * @param {{reconnectIntervalMs?: number, requestTimeoutMs?: number, client?: object, autoConnect?: boolean}} [options] test seams; defaults match production
   */
  constructor(nconf, priorityUpdateFunc, options = {}) {
    this.#reconnectIntervalMs = options.reconnectIntervalMs ?? RECONNECT_INTERVAL_MS
    this.#requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
    // options.client / options.autoConnect exist so tests can inject a fake OBS client
    if (options.client) this.obs = options.client
    this.#blurStateFile = nconf.get('blur_state_file') || 'blur-state.json'
    this.#muteStateFile = nconf.get('mute_state_file') ||
      path.join(path.dirname(this.#blurStateFile), 'mute-state.json')
    const rawMuteAfter = nconf.get('cover_mute_after_secs')
    const muteAfter = rawMuteAfter === null || rawMuteAfter === undefined || String(rawMuteAfter).trim() === ''
      ? 20 : Number(rawMuteAfter)
    if (Number.isFinite(muteAfter) && muteAfter >= 0) this.#coverMuteAfterMs = muteAfter * 1000
    this.obsAddress = nconf.get('obs_hub_ws_address')
    this.obsPassword = nconf.get('obs_hub_ws_password')

    this.#ttTransitionDirection = nconf.get('tt_transition_direction')
    // Defaults to true when unset, preserving the original behavior
    this.#transitionAdvanceEnabled = nconf.get('transition_advance_enabled') !== false
    this.#ttSettings = timetableSettings(nconf)
    if (options.autoConnect !== false) {
      this.#reconnectInterval = setInterval(() => { this.#connectOBS() }, this.#reconnectIntervalMs)
    }
    
    // this.obs.on('ConnectionOpened', () => { this.#onOBSConnected() })
    this.obs.on('ConnectionClosed', () => { this.#onOBSDisconnected() })
    this.obs.on('CurrentProgramSceneChanged', async (data) => {
      this.#onProgramScene(data.sceneName)
      const update = this.#updateProgramScene(data.sceneName).catch((err) => console.log('Program scene update failed: '+err))
      this.#followProgram()
      await update
      this.#priorityUpdate();
    })
    this.obs.on('SceneTransitionStarted', () => { this.#obsTransitioning = true })
    this.obs.on('SceneTransitionEnded', () => { this.#onTransitionEnded() })
    this.obs.on('CurrentPreviewSceneChanged', async (data) => {
      await this.#updatePreviewScene(data.sceneName).catch((err) => console.log('Preview scene update failed: '+err))
      this.#priorityUpdate()
    })
    this.obs.on('InputVolumeChanged', (data) => {
      this.#noteDuringRead(data.inputName, {dB: data.inputVolumeDb})
      let changed = false
      for (const sources of [this.previewSources, this.programSources]) {
        for (const source of sources) {
          if (source.sourceName !== data.inputName) continue
          source.dB = data.inputVolumeDb
          source.status = this.#makeSourceStatus(source)
          changed = true
        }
      }
      if (!changed) return
      this.#priorityUpdate()
    })
    this.obs.on('InputMuteStateChanged', (data) => {
      this.#noteDuringRead(data.inputName, {muted: data.inputMuted})
      let changed = false
      for (const sources of [this.previewSources, this.programSources]) {
        for (const source of sources) {
          if (source.sourceName !== data.inputName) continue
          source.muted = data.inputMuted
          source.status = this.#makeSourceStatus(source)
          changed = true
        }
      }
      if (!changed) return
      this.#priorityUpdate()
    })
    // Outside: OBS queues a media action and answers the request before performing it, so a read right after the
    // answer can show the old state. These events come after the state has changed (libobs process_media_actions).
    for (const event of ['MediaInputActionTriggered', 'MediaInputPlaybackStarted', 'MediaInputPlaybackEnded']) {
      this.obs.on(event, ({inputName}) => { this.#readMedia(inputName) })
    }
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

    this.obs.connect( parsedAddress, this.obsPassword )
      .then( () => {
        const connection = this.#connection.signal
        this.#onOBSConnected().catch((err) => {
          console.log('Could not finish connecting to OBS: '+err)
          // Drop the connection: its close handler arms the reconnect. One already gone has done that.
          if (!connection.aborted) this.obs.disconnect()
        });
      })
      .catch(err => {
        // this.onOBSError(err)
        console.log("Error connecting to OBS at "+this.obsAddress)
      })
  }

  #disconnectOBS() {
    this.obs.disconnect()
  }

  /**
   * Read the sources of one side's scene. Only the latest read of a side, on the connection it started on, counts:
   * returns false for any other, which changes nothing.
   */
  async #readSources(side, sceneName) {
    const read = ++this.#reads[side]
    const connection = this.#connection.signal
    this.#markNotRead(side)
    this.#reading[side]++
    const events = new Map()
    this.#eventsDuringRead.add(events)
    try {
      const sources = await this.#fetchSources(sceneName)
      if (read !== this.#reads[side] || connection.aborted) return false
      // An answer can be older than an event that arrived during the read: the event's value wins.
      for (const source of sources.filter((s) => events.has(s.sourceName))) {
        Object.assign(source, events.get(source.sourceName))
        source.status = this.#makeSourceStatus(source)
      }
      this[`${side}Sources`] = sources
      this.#notRead[side] = false
      // Not awaited: the audio levels must not wait for the media states.
      for (const source of sources) this.#readMedia(source.sourceName)
      return true
    } finally {
      this.#eventsDuringRead.delete(events)
      this.#reading[side]--
    }
  }

  #noteDuringRead(inputName, values) {
    for (const events of this.#eventsDuringRead) events.set(inputName, {...events.get(inputName), ...values})
  }

  #markNotRead(side) {
    this.#notRead[side] = true
    this[`${side}Sources`] = []
  }

  /**
   * Read one side for setup or a refused press: scene name first, then its sources. The check for a newer read
   * starts before the name is requested: a scene event or a closed connection while OBS answers drops it (#30).
   */
  async #readScene(side, apply) {
    const read = this.#reads[side]
    const connection = this.#connection.signal
    let scene
    this.#reading[side]++
    try {
      scene = side === 'program'
        ? (await this.#call('GetCurrentProgramScene')).currentProgramSceneName
        : (await this.#call('GetCurrentPreviewScene')).currentPreviewSceneName
    } finally {
      this.#reading[side]--
    }
    if (read !== this.#reads[side] || connection.aborted) return
    await apply(scene)
  }

  /** For a refused press, unless a read of this side is already running. */
  async #readAgain(side) {
    if (this.#reading[side] > 0) return
    await this.#readScene(side, async (scene) => {
      if (side === 'program') {
        this.#onProgramScene(scene)
        const update = this.#updateProgramScene(scene)
        this.#followProgram()
        await update
      } else {
        await this.#updatePreviewScene(scene)
      }
      this.#priorityUpdate()
    })
  }

  async #updateProgramScene(name) {
    this.programSceneName = name;
    this.programSceneIndex = this.#findSceneIndex(name)

    if (await this.#readSources('program', name)) {
      this.#logFailure(this.#syncRtmpAll());
      try {
        await this.#ensureMutedProgram()
      } catch (err) {
        console.log('Mute follow failed: '+err)
      }
      try {
        await this.#applyMuteAuto()
      } catch (err) {
        console.log('Mute scene check failed: '+err)
      }
    }
  }

  async #updatePreviewScene(name) {
    this.previewSceneName = name;
    this.previewSceneIndex = this.#findSceneIndex(name);

    // Read and applied before the await: the transition can end while OBS answers, and a volume the
    // operator sets meanwhile must not be overwritten.
    const duringTransition = this.#transitionRunning
    if (duringTransition) this.transitionTargetDB = DEFAULT_TARGET_DB

    if (!await this.#readSources('preview', name)) return

    if (!duringTransition && this.previewSources.length > 0 && this.previewSources[0]) {
      this.transitionTargetDB = isAtInf(this.previewSources[0]) ? DEFAULT_TARGET_DB : this.previewSources[0].dB;
    }
    this.#logFailure(this.#syncRtmpAll());
  }

  async #syncRtmpAll() {
    // With a side not read its list is empty, which would switch its item off for a moment.
    if (this.#notRead.program || this.#notRead.preview) return

    const trackMap = new Map(this.rtmpAllMap);

    for (const s of this.programSources.concat(this.previewSources)) {
      const rs = trackMap.get(s.sourceName)
      if (rs) {
        trackMap.delete(s.sourceName)
        await this.#call('SetSceneItemEnabled', {sceneName: "RTMP All", sceneItemId: rs.sceneItemId, sceneItemEnabled: true})
      }
    }

    for (const rs of trackMap.values()) {
      await this.#call('SetSceneItemEnabled', {sceneName: "RTMP All", sceneItemId: rs.sceneItemId, sceneItemEnabled: false})
    }
  }

  async #fetchSources(sceneName) {

    let response = await this.#call('GetSceneItemList', {sceneName: sceneName});
    let sources = response.sceneItems.filter(s => s.inputKind==="ffmpeg_source");
    for (const s of sources) {
      let volData = await this.#call('GetInputVolume', {inputName: s.sourceName})
      let muteData = await this.#call('GetInputMute', {inputName: s.sourceName})
      let sourceSettings = await this.#call('GetInputSettings', {inputName: s.sourceName});
      // console.log(sourceSettings);

      s.dB = volData.inputVolumeDb;
      s.muted = muteData.inputMuted;
      s.status = this.#makeSourceStatus(s)
      s.isLocal = sourceSettings.inputSettings.is_local_file
    }
    return sources;
  }

  #makeSourceStatus(s) {
    const level = isAtInf(s) ? "-inf dB\nSilent" : `${s.dB.toFixed(1)} dB\nAudible`
    const media = this.#mediaStates.get(s.sourceName)?.replace('OBS_MEDIA_STATE_', '').toLowerCase()
    return `${s.sourceName}\n${level}${media ? `\nMedia: ${media}` : ''}${s.muted?"\nOBS mute on (does not silence the stream)":""}`
  }

  /**
   * Ask OBS for a source's media state. The lines show none from here until the newest read of the source, on the
   * connection it started on, has answered. It belongs to the source, so a scene change does not void it.
   */
  async #readMedia(name) {
    const read = (this.#mediaReads.get(name) ?? 0) + 1
    this.#mediaReads.set(name, read)
    const connection = this.#connection.signal
    this.#showMedia(name, this.#mediaStates.delete(name))
    let state // stays unshown when OBS does not answer
    try {
      state = (await this.#call('GetMediaInputStatus', {inputName: name})).mediaState
    } catch (err) {
      console.log(`Could not read the media state of ${name}: ${err}`)
      return
    }
    if (read !== this.#mediaReads.get(name) || connection.aborted) return
    this.#mediaStates.set(name, state)
    this.#showMedia(name, true)
  }

  /** Compose the lines of a source again; `changed` also redraws the status box. */
  #showMedia(name, changed) {
    const shown = [...this.programSources, ...this.previewSources].filter((s) => s.sourceName === name)
    for (const s of shown) s.status = this.#makeSourceStatus(s)
    if (changed && shown.length > 0) this.#priorityUpdate()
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
    this.#markNotRead('program')
    this.#markNotRead('preview')
    this.isConnected = true
    try {
      this.scenes = await this.fetchSceneList();
      for (const scene of this.scenes) {
        if (scene.sceneName == "RTMP All") {
          this.rtmpAllSources = await this.#fetchSources(scene.sceneName);
          console.log("Fetched RTMP All sources. Count: "+this.rtmpAllSources.length)
          this.rtmpAllMap = new Map(this.rtmpAllSources.map((s) => [s.sourceName, s]));
          for (const s of this.rtmpAllSources) {
            // console.log(s)
            await this.#call('SetSceneItemEnabled', {sceneName: "RTMP All", sceneItemId: s.sceneItemId, sceneItemEnabled: false});
          }
        }
      }
      await this.#readScene('program', (name) => this.#updateProgramScene(name))
      try {
        await this.#readScene('preview', (name) => this.#updatePreviewScene(name))
      } catch (err) {
        console.log(err);
      }
      try {
        await this.reconcileBlur()
      } catch (err) {
        console.log('Blur reconcile failed; filters may be left on until the next connect or switch: '+err)
      }
      try {
        await this.reconcileMute()
      } catch (err) {
        console.log('Mute reconcile failed; sound may be left as it is until the next connect or switch: '+err)
      }
    } finally {
      this.#awaitingReconcile = false
    }
    this.#priorityUpdate();
    this.refreshTimetable();
  }

  /** Stops reconnecting and disconnects. Used by tests; the bot itself never calls it. */
  close() {
    this.#closed = true
    clearInterval(this.#reconnectInterval)
    clearTimeout(this.#priorityUpdateTimeout)
    this.#clearCoverMuteTimer()
    this.#initOBS()
  }

  async #onOBSDisconnected() {
    // Their waiters run after this method, and see the connection as gone.
    this.#connection.abort()
    this.#connection = new AbortController()
    this.#mediaStates.clear()
    this.#ttStatus = null
    this.#ttReading = false
    for (const fail of this.#pendingRequests) fail('connection closed before the answer')
    clearInterval(this.#reconnectInterval)
    if (this.#closed) return
    // An end event sent while disconnected never arrives.
    this.#clearTransition()
    this.#markNotRead('program')
    this.#markNotRead('preview')
    if (this.isConnected == true) {
      this.isConnected = false
      this.previewSceneName = "unknown"
      this.programSceneName = "unknown"
      this.#priorityUpdate();
    }
    this.#reconnectInterval = setInterval(() => { this.#connectOBS() }, this.#reconnectIntervalMs)
  }
}

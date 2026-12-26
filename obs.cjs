const {default: OBSWebSocket, EventSubscription} = require('obs-websocket-js')
const fs = require('fs')
const path = require('path')

const BLUR_FILTER_NAME = 'Blur'
const RTMP_ALL_SCENE = 'RTMP All'
const OBS_RESOURCE_NOT_FOUND = 600
const OBS_STUDIO_MODE_NOT_ACTIVE = 506

const RECONNECT_INTERVAL_MS = 5000
// A fader that is not confirmed where it should be is looked at again this often.
const FADER_RETRY_MS = 2000
// How long after its time limit a silence without an answer is still expected to take effect.
const LATE_WRITE_MS = 10000

const MIN_PRIORITY_UPDATE_INTERVAL_MS = 1000;

// Outside: InputVolumeMeters is high-volume (every 50 ms), so it is not part of All and has to be named at Identify,
// which every connect sends. It lists active inputs only, each channel as linear [magnitude, peak, inputPeak];
// inputPeak is measured before the fader and mute.
const EVENT_SUBSCRIPTIONS = EventSubscription.All | EventSubscription.InputVolumeMeters
const PEAK_HOLD_MS = 10000
// A source no event has listed for this long has no level.
const METER_GRACE_MS = 1000

// A sync of "RTMP All" with a failed request, and a program or preview scene that could not be read, are tried
// again this many times, this far apart.
const RTMP_RETRIES = 3
// The check before a Transition. Discord takes an answer to a click for 3 s.
const PRESS_CHECK_MS = 2000
const RTMP_RETRY_MS = 2000

// Who holds the blur, and with it what the picture should be. 'auto': the copyright watch. 'button': on until the
// button turns it off. 'off': off for this warning. 'command-on' and 'command-off' (/obs blur): warnings are
// ignored until /obs blur state:auto.
const BLUR_HOLDERS = ['auto', 'button', 'off', 'command-on', 'command-off']
const isManualBlur = (holder) => holder.startsWith('command-')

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
const MUTED_PRESS = 'Mute is on: the change takes effect when mute goes off.'
module.exports.MUTED_PRESS = MUTED_PRESS

// One state file writer: merges a patch into the current object (undefined deletes a key),
// writes a temporary file and renames it into place, so a failed write leaves the old file.
function saveStateFile(file, patch, label = 'state') {
  try {
    let state = {}
    try {
      const current = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (current && typeof current === 'object' && !Array.isArray(current)) state = current
    } catch (err) {}
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete state[key]
      else state[key] = value
    }
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state))
    fs.renameSync(`${file}.tmp`, file)
  } catch (err) {
    console.log(`Could not save ${label} state: `+err)
  }
}
module.exports.saveStateFile = saveStateFile
module.exports.isManualBlur = isManualBlur

// The lowest level a fade steps through. From there the fader goes to -inf.
const MUTE_DB = -80;

// OBS 33 (#4): mute does not silence monitoring and the stream hears the sources through their fader.
// Only -inf is silent there; obs-websocket reports it as -100 dB. A fader at -80 dB still reaches Master
// at about -62 dBFS.
const SILENT_DB = -100;

// A source at or below the fade floor: its fader no longer says what level it should play at.
const isAtFadeFloor = (source) => source.dB <= MUTE_DB;

// About one write per source and tick of a crossfade.
const FADE_TICK_MS = 100

// The crossfade is a straight line in amplitude: a side at `gain` (0 to 1) of its full level, never below the floor.
const fadeCurveDB = (levelDB, gain) => Math.max(levelDB + 20 * Math.log10(gain), MUTE_DB)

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
// program our own transition is still fading out. obs.defaultTargetDb in the config replaces it.
const DEFAULT_TARGET_DB = 0;

function defaultTargetDb(nconf) {
  const dB = nconf.get('obs:defaultTargetDb')
  if (dB === undefined || dB === null) return DEFAULT_TARGET_DB
  if (Number.isFinite(dB) && dB <= 0) return dB
  console.log(`obs.defaultTargetDb is not a level of 0 dB or less: using ${DEFAULT_TARGET_DB} dB.`)
  return DEFAULT_TARGET_DB
}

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
  scenes = []
  transitionTargetDB = -10;
  #defaultTargetDB = DEFAULT_TARGET_DB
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
  #fadeTickMs = FADE_TICK_MS
  #now = () => Math.floor(performance.now())
  #pendingRequests = new Set() // reject functions, called when the connection closes
  #connection = new AbortController() // aborted and replaced when the connection closes
  // Per side: notRead from the start of a source read until the latest one succeeds. The source list is empty
  // meanwhile, but an empty list alone says nothing: a scene may have no media source.
  #notRead = {program: false, preview: false}
  #reads = {program: 0, preview: 0} // reads started, to tell an overtaken one
  #reading = {program: 0, preview: 0} // reads in flight, without those a newer one has overtaken
  #readingSources = {program: null, preview: null} // the newest read of the sources, while it is in flight
  #eventsDuringRead = new Set() // one Map per read in flight: input name -> newest {dB?, muted?} from events
  #mediaStates = new Map() // input name -> what OBS last answered to GetMediaInputStatus
  #mediaReads = new Map() // input name -> reads started, to tell an overtaken one
  // The preview source's meter: {name, since, listedAt?, peaks: [{at, mul}], falling in level}
  #meter = null
  // Set by the connect setup. A manager that never ran it (the blur and cover hub checks) writes no "RTMP All" item.
  #managesRtmpAll = false
  #noPreview = false // OBS said that Studio Mode is off: there is no preview to read
  #rereading = {program: false, preview: false} // a failed read is being tried again
  // One sync at a time, per connection. changes counts the requests; pause ends the wait for a retry.
  #rtmp = {changes: 0, running: false, pause: null}
  #rtmpNotOn = [] // sources that the last sync to give up could not switch on
  #rtmpRetryMs = RTMP_RETRY_MS
  // Set once the connect setup is over: from then a scene change moves faders. A connect is not a scene change.
  #followsScenes = false
  // The fader pass a scene change asks for. changes tells an older pass from a newer one; raise holds the target
  // for a program source that nothing else brought up.
  // raiseOnly: after a stopped transition, the source of a third scene is brought up and nothing is lowered.
  // waiting: a try has failed, and the next is not due yet.
  #scenePass = {changes: 0, pending: false, raise: null, raiseOnly: false, tries: 0, waiting: false}
  #passing = null // the run of the pass under way: {again, done}
  #touched = new Map() // input name -> levels asked for or heard of, to tell a read that is out of date
  faderNotice = null // what the last pass could not do, for the status box
  // A pass's silence that is not yet known to have missed Program: source name -> {from, sent}.
  #lowering = new Map()
  #restoring = new Map() // source name -> the write that undoes such a silence
  #programNested = new Set() // media sources that Program shows through a nested scene or a group
  #previewNested = new Set() // the same for Preview
  #nestedScenes = {program: new Set(), preview: new Set()} // the scenes and groups they came from
  #silenced = new Set() // names whose fader the bot took to -inf and nothing has raised since

  // Blur: one switch for the program picture. blurOn is the committed state; blurSource is one of BLUR_HOLDERS.
  blurOn = false
  blurScene = null
  blurSource = 'auto'
  blurByWatch = false // whether the watch made the latest change of blurOn
  #blurPresses = 0 // presses and releases so far: a queued switch of an older one is dropped
  #blurTaken = {holder: 'auto', press: 0} // the last holder whose switch succeeded: what a failed press gives back
  coverConfigured = false
  coverState = null // last fresh endpoint answer: true | false | null (none yet)
  #coverSince = null // that answer's since: tells one warning from the next
  #offSince = null // the since of the warning "off for this warning" was pressed under
  #offEnded = 0 // times "off for this warning" has ended
  #awaitingReconcile = false // set from connect until reconcileBlur finishes: auto must not act on a stale state
  #unreconciled = false // the filters may differ from blurOn (no answer at connect, or a failed switch): re-check all
  #blurStateFile = 'blur-state.json'
  #blurInFlight = null
  #blurInFlightTarget = null
  #blurInFlightMove = null
  #programMoves = 0 // program scene changes seen; tells a switch whether the program has moved since its press

  // Mute: a flag on top of the faders. muteOn says whether the program is wanted silent; muteSource who set it:
  // 'manual' (a press) holds until auto or the program settles on another scene; 'auto' is off (the watch never mutes).
  muteOn = false
  muteScene = null
  muteSource = 'auto'
  #muteStateFile = 'mute-state.json'
  // Sources whose fader is not simply their own: silenced by the mute, or not yet put back. By source name:
  // base: the level the source should play at without mute. Transitions, presses and a person's move set it.
  // at: the level the fader was last known to be at. sent: a level sent and not known to have arrived.
  // moved: a person moved the fader during the mute, so the mute leaves it alone.
  #faders = new Map()
  #writes = new Map() // source name -> everything still out for it; the next job waits for it
  #silencing = new Map() // source name -> a silence sent and not yet answered
  #raising = new Map() // source name -> the level of a raise sent and not yet answered
  #strays = new Map() // source name -> levels sent and not answered: the bot's own, whenever they show
  #lateSilence = new Map() // source name -> until when a silence without an answer may still take effect
  #press = null // the bot transition whose levels are still moving
  #transitionKept = new Set() // sources a person moved during the bot's transition
  #unloaded = false // connecting for the first time: the saved state is not read yet, so not overwritten
  #retryTimer = null
  #muteShown = false // muteUnconfirmed as the status box last heard it
  #muteSwitches = 0 // setMute calls still writing
  #muteGeneration = 0
  #muteBefore = null // the flag before the switches still writing
  #awaitingMuteLoad = false // from connect until the saved mute state is read: nothing may overwrite it
  #coverTrueSince = null
  // While either is set, the scene the program left may still be on the stream (see #transitionPending).
  #botAwaitingEnd = false // the bot's own transition, from the press
  #obsTransitioning = false // OBS reported a transition that has started and not ended
  #botTransitions = 0
  // The latest bot transition: {from, to, names, known, carry, any}. A mute stays on through the program changes
  // it makes, also one OBS tells of late (`carry`, and `any` when OBS had left the pair at a stop without telling
  // yet). `names`: the sources of both scenes, `known` until one of them is edited.
  #pair = null
  #unansweredTrigger = null

  /**
   * Every request to OBS goes through here, so none stays pending: it is rejected when the connection closes
   * or when no answer comes in time.
   */
  #call(request, data, timeoutMs = this.#requestTimeoutMs) {
    let fail, timer
    return new Promise((resolve, reject) => {
      fail = (why) => reject(Object.assign(new Error(`${why} to ${request}`), {unanswered: true}))
      this.#pendingRequests.add(fail)
      timer = setTimeout(() => fail(`no answer from OBS`), timeoutMs)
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
   * The media items of "RTMP All", read on every use: an item can be added, removed or re-added mid-show, a source
   * renamed, and a source can have more than one item.
   */
  async #listRtmpAllItems() {
    const resp = await this.#call('GetSceneItemList', {sceneName: RTMP_ALL_SCENE})
    return resp.sceneItems.filter(s => s.inputKind === 'ffmpeg_source')
  }

  /**
   * Media sources listed under "RTMP All". A failure propagates: an empty list
   * would let a switch claim success without touching any filter.
   */
  async #listBlurSources() {
    return [...new Set((await this.#listRtmpAllItems()).map(s => s.sourceName))]
  }

  #saveBlurState(on, scene) {
    saveStateFile(this.#blurStateFile, {on, scene, source: this.blurSource}, 'blur')
  }

  #setBlurHolder(holder, press = null) {
    if (press !== null) this.#blurTaken = {holder, press}
    if (holder === this.blurSource) return
    this.blurSource = holder
    saveStateFile(this.#blurStateFile, {source: holder}, 'blur')
    this.#priorityUpdate()
  }

  /** What a restart needs for a held source: its base, or the two it may turn out to be in a running transition. */
  #levelsToSave(name, {base, moved}) {
    const press = this.#press
    if (!press || moved) return {base}
    const {programSource, previewSource, previewSources, previewNested, programDB, previewDB, targetDB} = press
    if (name === previewSource?.sourceName) {
      return {base: previewDB, after: targetDB > MUTE_DB ? Math.max(previewDB, targetDB) : previewDB}
    }
    if (name === programSource?.sourceName) {
      return previewSources.some((s) => s.sourceName === name) || previewNested.has(name) ? {base: programDB} : {base: programDB, after: SILENT_DB}
    }
    return {base}
  }

  // Written whole and renamed into place: a crash leaves the old file or the new one.
  #saveMuteState() {
    if (this.#unloaded) return // the file has not been read yet
    const sources = {}
    for (const [name, fader] of this.#faders) {
      sources[name] = {...this.#levelsToSave(name, fader), at: fader.at, sent: fader.sent, moved: fader.moved}
    }
    const transition = this.#press && this.#press.programScene !== this.#press.previewScene
      ? {from: this.#press.programScene, to: this.#press.previewScene} : undefined
    const state = {on: this.muteOn, scene: this.muteScene, source: this.muteSource, sources, transition,
      incoming: this.#pair?.carry ? this.#pair.to : undefined, strays: Object.fromEntries(this.#strays)}
    saveStateFile(this.#muteStateFile, state, 'mute')
  }

  #loadMuteState() {
    try {
      return {on: false, scene: null, source: 'auto', ...JSON.parse(fs.readFileSync(this.#muteStateFile, 'utf8'))}
    } catch (err) {
      return {on: false, scene: null, source: 'auto'}
    }
  }

  #loadBlurState() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.#blurStateFile, 'utf8'))
      if (BLUR_HOLDERS.includes(saved.source)) return saved
      // An older version's press ('manual', or no source) was the button. Its off does not say whether there was a
      // warning, so the next one blurs. Anything else is automatic.
      const pressed = saved.source === 'manual' || saved.source === undefined
      return {...saved, source: pressed && saved.on ? 'button' : 'auto'}
    } catch (err) {
      return {on: false, scene: null, source: 'auto'}
    }
  }

  /** Whether the picture should be blurred; null = not known, leave it. */
  #blurWanted() {
    switch (this.blurSource) {
      case 'button':
      case 'command-on': return true
      case 'off':
      case 'command-off': return false
      default: return this.coverState ?? (this.coverConfigured ? null : false)
    }
  }

  #holderAfterPress(on, source) {
    if (source === 'command' || isManualBlur(this.blurSource)) return on ? 'command-on' : 'command-off'
    if (on) return 'button'
    // With no reading since the start, a warning is what an automatic blur that is on says there was.
    const warning = this.coverState ??
      (this.coverConfigured && (this.blurSource === 'off' || (this.blurSource === 'auto' && this.blurOn)))
    return warning ? 'off' : 'auto'
  }

  /**
   * The one blur switch. On: Blur filter enabled on the media sources of the
   * program scene, disabled on every other listed source. Off: disabled on all.
   * source: 'button' or 'command' is a press and takes the hold at once; 'auto' applies what the holder wants.
   * Requests that agree with the switch in flight share it; others queue behind it, and the last press wins.
   * Resolves to {on, missing} where missing names sources without a Blur filter.
   */
  async setBlur(on, source = 'button') {
    on = !!on
    if (!this.isConnected) return {on: this.blurOn, missing: []}
    // The scene the switch belongs to, read before any await.
    const press = {scene: this.programSceneName, move: this.#programMoves}
    if (source === 'auto') return this.#switchBlur(on, source, press, null)

    const holder = this.#holderAfterPress(on, source)
    const offEnded = this.#offEnded
    if (holder === 'off') {
      this.#offSince = this.#coverSince
      saveStateFile(this.#blurStateFile, {offSince: this.#offSince}, 'blur')
    }
    this.#setBlurHolder(holder)
    const ticket = ++this.#blurPresses
    let result
    try {
      result = await this.#switchBlur(on, source, press, ticket)
    } catch (err) {
      // A failed press takes no hold. Part of the picture may have switched: put back what the holder wants.
      if (ticket === this.#blurPresses) this.#setBlurHolder(this.#blurTaken.holder)
      this.#followProgram()
      throw err
    }
    if (ticket === this.#blurPresses) this.#blurTaken = {holder: this.blurSource, press: ticket}
    else if (!result.skipped && ticket > this.#blurTaken.press) {
      this.#blurTaken = {holder: holder === 'off' && offEnded !== this.#offEnded ? 'auto' : holder, press: ticket}
    }
    // A reading or a scene change during the switch may not have been applied.
    const wanted = this.#blurWanted()
    if (press.move !== this.#programMoves || (wanted !== null && wanted !== this.blurOn)) await this.#followProgram()
    return result
  }

  async #switchBlur(on, source, press, ticket) {
    const skipped = () => ({on: this.blurOn, missing: [], skipped: true})
    while (this.#blurInFlight) {
      if (this.#blurInFlightTarget === on && this.#blurInFlightMove === press.move) {
        const joined = await this.#blurInFlight
        if (ticket !== null) this.blurByWatch = false
        return joined
      }
      await this.#blurInFlight.catch(() => {})
    }
    if (ticket !== null && ticket !== this.#blurPresses) return skipped()
    // Decided before a press that wants otherwise.
    if (source === 'auto' && this.blurSource !== 'auto' && on !== this.#blurWanted()) return skipped()
    // Write nothing if the program moved while this was queued (its scene is stale), or if auto must wait.
    if (press.move !== this.#programMoves || (source === 'auto' && this.#autoMustWait(on))) {
      await this.#followProgram()
      return skipped()
    }

    this.#blurInFlightTarget = on
    this.#blurInFlightMove = press.move
    const run = this.#applyBlur(on, source, press).finally(() => {
      this.#blurInFlight = null
      this.#blurInFlightTarget = null
      this.#blurInFlightMove = null
    })
    this.#blurInFlight = run
    return run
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
      this.#saveBlurState(false, scene)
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
      this.#unreconciled = true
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

    this.#unreconciled = false
    const changed = this.blurOn !== on
    this.blurOn = on
    this.blurScene = scene
    if (changed) this.blurByWatch = source === 'auto' && this.blurSource === 'auto'
    this.#saveBlurState(this.blurOn, this.blurScene)
    this.#priorityUpdate()
    if (changed && source === 'auto' && this.coverConfigured) {
      const elapsed = this.#coverTrueSince !== null ? Date.now() - this.#coverTrueSince : null
      console.log(`Cover: blur ${on ? 'on' : 'off'}${elapsed !== null ? ` after ${elapsed} ms` : ''}`)
    }
    return {on: this.blurOn, missing}
  }

  /** Switch to what the holder wants when it differs, and while blurred follow the program to its scene. */
  async #applyAuto() {
    if (this.#awaitingReconcile) return
    const target = this.#blurWanted()
    if (target === null || this.#autoMustWait(target)) return
    if (!this.#unreconciled && target === this.blurOn && (!target || this.blurScene === this.programSceneName)) return
    await this.setBlur(target, 'auto')
  }

  /** "Off for this warning" is over: the warning has cleared, or nothing is watched, or this is another one. */
  #endOffForWarning() {
    this.#offEnded++
    if (this.#blurTaken.holder === 'off') this.#blurTaken.holder = 'auto'
    if (this.blurSource === 'off') this.#setBlurHolder('auto')
  }

  /** A fresh answer that nothing is watched: no warning is open. The picture stays as it is. */
  setCoverIdle() {
    if (this.blurSource !== 'off') return
    // Forgotten, so that the old warning does not blur again by itself.
    this.coverState = null
    this.#coverTrueSince = null
    this.#endOffForWarning()
  }

  /** The cover endpoint's latest fresh answer. A held blur keeps it for later. */
  async setCoverState(cover, since = null) {
    this.coverState = cover
    this.#coverSince = since
    if (cover && since && this.#offSince && since !== this.#offSince) this.#endOffForWarning()
    // Pressed before this warning's since was known: the first one read is the one it was pressed under.
    if (cover && since && !this.#offSince && this.blurSource === 'off') {
      this.#offSince = since
      saveStateFile(this.#blurStateFile, {offSince: since}, 'blur')
    }
    if (cover) {
      if (this.#coverTrueSince === null) this.#coverTrueSince = Date.now()
    } else {
      this.#coverTrueSince = null
      this.#endOffForWarning()
    }
    await this.#applyAuto()
  }

  /** /obs blur state:auto: drop any hold; the endpoint's state applies. */
  async releaseBlurHold() {
    this.#setBlurHolder('auto', ++this.#blurPresses)
    await this.#applyAuto()
    this.#priorityUpdate()
  }

  /** /obs mute state:auto: drop the manual hold; mute turns off (the watch never mutes). */
  async releaseMuteHold() {
    if (this.muteSource === 'manual') {
      this.muteSource = 'auto'
      this.#saveMuteState()
    }
    await this.#applyMuteAuto()
    this.#priorityUpdate()
  }

  // ---- Mute ----
  // While the flag is on, the media sources of the program and preview scenes, and any source silenced before,
  // are held at -inf, and nothing is raised. Otherwise a held source goes to its base level. Whoever wants another
  // level changes the flag or the base; #bring writes the fader and only counts it as there once OBS has said so.
  // Work on a source is done one job at a time, except a silence, which never waits.

  /** Should the mute hold this source? Once held it stays held until the flag goes off. */
  #holds(name) {
    if (!this.muteOn) return false
    const named = (source) => source.sourceName === name
    return this.#faders.has(name) || this.programSources.some(named) || this.previewSources.some(named) ||
      (this.#transitionRunning && this.#transitionNames.has(name))
  }

  #wanted(fader) {
    if (!this.muteOn) return fader.base
    return fader.moved ? fader.at : SILENT_DB
  }

  /** The level the source should play at without mute. A write still out counts: the source's level is older. */
  #baseOf(source) {
    const name = source.sourceName
    const current = [...this.programSources, ...this.previewSources].find((s) => s.sourceName === name) ?? source
    return this.#faders.get(name)?.base ?? this.#raising.get(name) ?? (this.#silencing.has(name) ? SILENT_DB : current.dB)
  }

  /** True while the faders are not known to be what the flag says. */
  get muteUnconfirmed() {
    // Off: a fader already back at its base may still be watched for a late silence; that is not unconfirmed.
    if (!this.muteOn) return [...this.#faders.values()].some((f) => f.unread || f.sent !== undefined || !sameLevel(f.at, f.base))
    if (!this.isConnected) return true
    const names = new Set([...this.programSources, ...this.previewSources].map((s) => s.sourceName))
    for (const side of ['program', 'preview']) {
      if (!this.#notRead[side]) continue
      if (!this.#readingPair(side)) return true
      for (const name of this.#pair.names) names.add(name)
    }
    if (this.#transitionRunning) for (const name of this.#transitionNames) names.add(name)
    for (const name of this.#faders.keys()) names.add(name)
    return [...names].some((name) => {
      const fader = this.#faders.get(name)
      return !fader || fader.unread || fader.sent !== undefined || this.#raising.has(name) || !sameLevel(fader.at, SILENT_DB)
    })
  }

  /** The side is being read, and shows a scene of the latest transition: its sources are known without the answer. */
  #readingPair(side) {
    const scene = this[`${side}SceneName`]
    return !!this.#pair?.known && this.#reading[side] > 0 && (scene === this.#pair.from || scene === this.#pair.to)
  }

  /** Later jobs on the source wait for `work` too. */
  #track(name, work) {
    const settled = Promise.allSettled([this.#writes.get(name), work]).then(() => {
      if (this.#writes.get(name) === settled) this.#writes.delete(name)
    })
    this.#writes.set(name, settled)
    return work
  }

  #queue(name, job) {
    const before = this.#writes.get(name)
    return this.#track(name, before ? before.then(job) : job())
  }

  /**
   * The one place that writes a fader. While the mute flag is on nothing above -inf goes out: resolves to false,
   * and nothing is written. A write that got no answer may still take effect: its level stays known as the bot's.
   */
  async #writeFader(name, dB) {
    const silence = dB <= SILENT_DB
    if (!silence && this.muteOn) return false
    const out = silence ? this.#silencing : this.#raising
    out.set(name, dB)
    // A raised level is saved before it is sent: it may take effect after a lost connection or a restart.
    if (!silence) {
      this.#strays.set(name, [...(this.#strays.get(name) ?? []), dB].slice(-8))
      this.#saveMuteState()
    }
    const answered = () => {
      const left = this.#strays.get(name) ?? []
      const i = left.lastIndexOf(dB)
      if (!silence && i >= 0) left.splice(i, 1)
    }
    try {
      if (silence) await this.#silence(name)
      else await this.#changeDB(name, dB)
      if (silence) this.#silenced.add(name)
      else this.#silenced.delete(name)
      answered()
      return true
    } catch (err) {
      if (isRefusal(err)) answered()
      else if (silence) this.#lateSilence.set(name, Date.now() + LATE_WRITE_MS)
      throw err
    } finally {
      out.delete(name)
    }
  }

  async #readFader(name) {
    return (await this.#call('GetInputVolume', {inputName: name})).inputVolumeDb
  }

  /** Start holding a source: its base is where its fader is now. Saved before anything is written. */
  async #adopt(source) {
    const name = source.sourceName
    let dB = source.dB
    try {
      dB = await this.#readFader(name)
    } catch (err) {
      console.log(`Mute: could not read the level of ${name}: ${err}`)
      if (err?.code === OBS_RESOURCE_NOT_FOUND) throw err
    }
    if (this.#faders.has(name)) return this.#faders.get(name)
    if (!Number.isFinite(dB)) throw new Error(`the level of ${name} could not be read`)
    const fader = {base: dB, at: dB, moved: false}
    this.#faders.set(name, fader)
    this.#saveMuteState()
    return fader
  }

  /**
   * A silence does not wait for an older raise on the source that is still out. The settle job queued behind that
   * one reads the fader again and silences it again if it has to.
   */
  #hush(source) {
    const name = source.sourceName
    if (!this.#raising.has(name) || this.#silencing.has(name) || !this.#holds(name)) return
    let fader = this.#faders.get(name)
    if (fader?.moved) return
    if (!fader) {
      const dB = this.#raising.get(name)
      fader = {base: dB, at: dB, moved: false}
      this.#faders.set(name, fader)
    }
    fader.sent = SILENT_DB
    this.#saveMuteState()
    this.#track(name, this.#writeFader(name, SILENT_DB).then(() => {
      fader.at = SILENT_DB
      fader.sent = undefined
      fader.unread = false
      source.dB = SILENT_DB
    })).catch((err) => console.log(`Mute: could not silence ${name}: ${err}`))
  }

  /** Read a held fader. A level the bot did not put there is a person's move: it becomes the base. */
  async #look(name, fader) {
    let dB
    try {
      dB = await this.#readFader(name)
    } catch (err) {
      console.log(`Mute: could not read the level of ${name}: ${err}`)
      if (err?.code === OBS_RESOURCE_NOT_FOUND) throw err
      return
    }
    if (!Number.isFinite(dB)) return
    // The base itself counts as the bot's: OBS may come back from a restart with the levels from before the mute.
    const ours = [fader.at, fader.sent, fader.base, ...(this.#strays.get(name) ?? [])].some((known) => sameLevel(dB, known)) ||
      (dB <= SILENT_DB && (this.muteOn || this.#lateSilence.get(name) > Date.now()))
    if (!ours) {
      fader.base = dB
      fader.moved = true
      if (this.#transitionRunning) this.#transitionKept.add(name)
    }
    fader.at = dB
    fader.sent = undefined
    fader.unread = false
  }

  /**
   * Write a held fader to what it should be. Throws if it is not known to be there. `base`: a new base level, taken
   * only once OBS has the fader where it then belongs. While muted it does not decide what goes out, and is kept
   * for mute off at once.
   */
  async #bring(source, fader, base = fader.base) {
    const name = source.sourceName
    const before = fader.base
    if (this.muteOn) fader.base = base
    // Unless a person has moved the fader meanwhile.
    const confirmed = () => { if (fader.base === before) fader.base = base }
    const wanted = this.#wanted({...fader, base})
    if (fader.sent !== undefined || !sameLevel(fader.at, wanted)) {
      fader.sent = wanted
      this.#saveMuteState()
      try {
        // Not written: the mute came on. Its own settle takes it from here.
        if (!await this.#writeFader(name, wanted)) {
          fader.sent = undefined
          confirmed()
          return
        }
        fader.at = wanted
        fader.sent = undefined
        fader.unread = false
      } catch (err) {
        // Refused or unanswered: only the fader says what happened.
        await this.#look(name, fader)
        if (fader.sent !== undefined || !sameLevel(fader.at, wanted)) {
          this.#saveMuteState()
          throw err
        }
      }
    }
    confirmed()
    source.dB = fader.at
    // Where it should be and nothing to hide: the fader speaks for itself again. Not while a silence without an
    // answer may still land on it.
    if (!this.muteOn && sameLevel(fader.at, fader.base) && !(this.#lateSilence.get(name) > Date.now())) this.#faders.delete(name)
    this.#saveMuteState()
  }

  /**
   * Set the base level of a source, for a press or (`transition`) a transition step. While the mute is on a held
   * source takes the level when the mute lets go. Resolves to the level the fader is at. No level changes here before
   * OBS has confirmed it.
   *
   * `still`, required: asked at the moment of sending, after every wait, whether the write is still the right one.
   * If not, resolves to null with nothing written. `dB` may be a function of the level confirmed by then. `own`: the
   * bot's upkeep, not a newer wish for this level. `lowers`: a pass's silence, which can be undone.
   */
  #setLevel(source, dB, still, {transition = false, lowers = false, own = false} = {}) {
    const name = source.sourceName
    if (typeof still !== 'function') throw new TypeError(`A level write for ${name} states no guard`)
    const connection = this.#connection.signal
    // A newer level wins over the one a pass's silence would be undone to. Only one that is sent: not before the
    // guard has said yes.
    const claim = () => {
      if (own) return
      this.#touch(name)
      this.#lowering.delete(name)
      this.#restoring.delete(name)
    }
    // A silence never waits. The job below follows it up once the older one has ended. A pass's silence does: it
    // is decided again when it is sent.
    if (!lowers && dB <= SILENT_DB && this.#raising.has(name) && !this.#silencing.has(name) && still()) {
      claim()
      this.#track(name, this.#writeFader(name, SILENT_DB)).catch((err) => console.log(`Could not silence ${name}: ${err}`))
    }
    return this.#queue(name, async () => {
      connection.throwIfAborted()
      const fader = this.#faders.get(name) ?? (this.#holds(name) ? await this.#adopt(source) : null)
      const from = lowers ? fader ? fader.base : await this.#readFader(name) : undefined
      // No await from here to the write.
      const current = [...this.programSources, ...this.previewSources].find((s) => s.sourceName === name) ?? source
      const level = typeof dB === 'function' ? dB(fader ? fader.base : current.dB) : dB
      // Over a transition's own levels, a person's move wins.
      if (transition && level > SILENT_DB && (this.#transitionKept.has(name) || fader?.moved)) return fader?.at ?? source.dB
      if (!still()) return null
      claim()
      let lowering = null
      if (lowers) {
        if (from <= SILENT_DB) return null
        lowering = {from, sent: false}
        this.#lowering.set(name, lowering)
      }
      try {
        if (!fader) {
          if (!await this.#writeFader(name, level)) return source.dB
          for (const s of [source, ...this.programSources, ...this.previewSources]) {
            if (s.sourceName === name) s.dB = level
          }
          return level
        }
        if (level <= SILENT_DB) fader.moved = false
        await this.#bring(source, fader, level)
        return fader.at
      } finally {
        if (lowering) {
          lowering.sent = true
          // While Program is being read it may turn out that the source had come into it: kept until then.
          if (!this.#notRead.program && this.#lowering.get(name) === lowering) this.#lowering.delete(name)
        }
      }
    })
  }

  /** A level was asked for or heard of: what a pass read before this is out of date. */
  #touch(name) {
    this.#touched.set(name, (this.#touched.get(name) ?? 0) + 1)
  }

  /** Test seam: the guard of a level write is not optional. */
  setLevelForTest(...args) {
    return this.#setLevel(...args)
  }

  /** The program sources are known again: a silence that met one of them on its way in is undone. */
  #undoLowerings() {
    for (const [name, lowering] of this.#lowering) {
      const {sent} = lowering
      const source = this.programSources.find((s) => s.sourceName === name) ??
        (this.#programNested.has(name) ? {sourceName: name} : null)
      if (!source) {
        if (sent) this.#lowering.delete(name)
        continue
      }
      // Queued behind the silence.
      const record = {lowering, restored: null}
      this.#restoring.set(name, record) // first: the guard looks for it
      record.restored = this.#setLevel(source, () => lowering.from,
        () => this.#inProgram(name) && this.#restoring.get(name) === record, {own: true})
      record.restored.catch((err) => console.log(`Could not raise ${name} back: ${err}`))
      this.#noteSceneChange() // a pass reports a failure
    }
  }

  /** Program sources after the first that are at -inf because the bot lowered them. For the status box. */
  get silentInProgram() {
    // Under mute every program source is silent, and the Mute line says so.
    if (this.muteOn) return []
    return [...this.programSources.slice(1).filter((s) => s.dB <= SILENT_DB).map((s) => s.sourceName), ...this.#programNested]
      .filter((name) => this.#silenced.has(name))
  }

  /**
   * Bring every fader the mute has a say in to what it should be. Returns what failed, as [{name, error}]. A source
   * OBS no longer knows is not a failure: it is forgotten, its scene read again, and the rest settled once more.
   */
  async #settleFaders() {
    if (!this.isConnected || this.#awaitingMuteLoad || this.#closed) return []
    const gone = new Set()
    const sources = new Map()
    const add = (source) => { if (!sources.has(source.sourceName)) sources.set(source.sourceName, source) }
    for (const source of [...this.programSources, ...this.previewSources]) add(source)
    for (const name of this.#transitionNames) add({sourceName: name})
    for (const [name, fader] of this.#faders) add({sourceName: name, dB: fader.at})
    for (const source of sources.values()) this.#hush(source)
    const names = [...sources.keys()]
    const results = await Promise.allSettled([...sources.values()].map((source) => this.#queue(source.sourceName, async () => {
      let fader = this.#faders.get(source.sourceName)
      if (fader) await this.#look(source.sourceName, fader)
      else if (this.#holds(source.sourceName)) fader = await this.#adopt(source)
      if (fader) await this.#bring(source, fader)
    })))
    const failures = []
    for (const [i, {status, reason}] of results.entries()) {
      if (status !== 'rejected') continue
      if (reason?.code === OBS_RESOURCE_NOT_FOUND) gone.add(names[i])
      else failures.push({name: names[i], error: reason})
    }
    if (gone.size > 0) {
      await this.#forget(gone)
      const failures = await this.#settleFaders()
      // A sync that ran while the scenes were read again has switched nothing off.
      this.#requestRtmpSync()
      return failures
    }
    this.#afterSettle()
    if (failures.length > 0) console.log('Mute: a fader is not where it should be: '+failures[0].error)
    return failures
  }

  /** Sources OBS no longer knows leave the held set. Their scenes are read again: a new name joins there. */
  async #forget(names) {
    for (const name of names) {
      for (const map of [this.#faders, this.#strays, this.#lateSilence, this.#transitionNames]) map.delete(name)
    }
    const sides = ['program', 'preview'].filter((side) => this[`${side}Sources`].some((s) => names.has(s.sourceName)))
    for (const side of sides) this[`${side}Sources`] = this[`${side}Sources`].filter((s) => !names.has(s.sourceName))
    await Promise.all(sides.map((side) => this.#rereadSide(side)))
    this.#saveMuteState()
  }

  async #rereadSide(side) {
    try {
      await this.#readSources(side, this[`${side}SceneName`])
    } catch (err) {
      console.log(`Mute: could not read the ${side} scene again: ${err}`)
    }
    await this.#afterOvertaken() // a pass may have been put off by this read
  }

  /** A source renamed in OBS keeps its fader, and so what the mute knows of it. */
  #rename(from, to) {
    for (const map of [this.#faders, this.#strays, this.#lateSilence]) {
      if (!map.has(from)) continue
      map.set(to, map.get(from))
      map.delete(from)
    }
    if (this.#transitionNames.delete(from)) this.#transitionNames.add(to)
    if (this.#pair?.names.delete(from)) this.#pair.names.add(to)
    if (this.#transitionKept.delete(from)) this.#transitionKept.add(to)
    for (const source of [...this.programSources, ...this.previewSources]) {
      if (source.sourceName !== from) continue
      source.sourceName = to
      source.status = this.#makeSourceStatus(source)
    }
    this.#saveMuteState()
  }

  #afterSettle() {
    const unconfirmed = this.muteUnconfirmed
    if (unconfirmed !== this.#muteShown) {
      this.#muteShown = unconfirmed
      this.#priorityUpdate()
    }
    clearTimeout(this.#retryTimer)
    this.#retryTimer = null
    if (!unconfirmed || !this.isConnected || this.#closed) return
    this.#retryTimer = setTimeout(() => { this.#settleFaders() }, FADER_RETRY_MS)
    this.#retryTimer.unref?.()
  }

  /**
   * The one mute switch. The flag changes at once; the faders follow. Rejects, with the flag as before, when OBS
   * refuses to silence or the program cannot be read. An automatic call never touches a manual hold.
   */
  async setMute(on, source = 'manual') {
    on = !!on
    const skipped = () => ({on: this.muteOn, skipped: true})
    const notOurs = () => source === 'auto' && (this.muteSource === 'manual' || this.#autoMuteMustWait())
    if (!this.isConnected || this.#awaitingMuteLoad || notOurs()) return skipped()
    const press = {scene: this.programSceneName, move: this.#programMoves}
    if (on) {
      if (this.#notRead.program || this.#reading.program > 0) throw new Error('the program media sources could not be read')
      await this.#ensureProgramSource()
      if (press.move !== this.#programMoves) {
        await this.#followProgram()
        return skipped()
      }
    }
    if (this.#muteSwitches === 0) {
      this.#muteBefore = {on: this.muteOn, scene: this.muteScene, source: this.muteSource}
    }
    const generation = ++this.#muteGeneration
    this.muteOn = on
    this.muteScene = press.scene
    this.muteSource = this.#superseded(press) ? 'auto' : source
    if (source === 'manual') {
      // An explicit press takes back a fader a person moved.
      for (const fader of this.#faders.values()) fader.moved = false
    }
    if (!on) this.#leaveOffAirSilent()
    this.#saveMuteState() // before the first write
    this.#muteSwitches++
    // Only what is on the program, or what a running transition brings in, can make a mute fail. Any other held
    // source that refuses stays not confirmed and is retried.
    const onAir = new Set(this.programSources.map((s) => s.sourceName))
    if (this.#transitionRunning) for (const s of this.#press?.previewSources ?? []) onAir.add(s.sourceName)
    try {
      const failure = (await this.#settleFaders())
        .find(({name, error}) => onAir.has(name) && isRefusal(error))?.error
      // A newer switch has taken over: its outcome counts.
      if (generation !== this.#muteGeneration) return {on: this.muteOn}
      if (on && failure) {
        const before = this.#muteBefore
        this.muteOn = before.source === 'auto' ? false : before.on
        this.muteScene = before.scene
        this.muteSource = before.source
        this.#saveMuteState()
        await this.#settleFaders()
        throw failure
      }
    } finally {
      this.#muteSwitches--
    }
    this.#priorityUpdate()
    return {on: this.muteOn}
  }

  /** While a switch is still writing, a second press asks for the same thing again. */
  async toggleMute() {
    return this.setMute(this.#muteSwitches > 0 ? this.muteOn : !this.muteOn)
  }

  #autoMuteMustWait() {
    return this.#transitionPending() || this.#notRead.program || this.#reading.program > 0
  }

  /** The program source list is normally read on connect or a scene event; read it on demand in tests too. */
  async #ensureProgramSource() {
    const unread = () => new Error('the program media sources could not be read')
    if (this.programSources.length > 0) return
    if (!this.programSceneName || this.programSceneName === 'unknown') throw unread()
    const read = this.#reads.program
    let sources
    try {
      sources = await this.#fetchSources(this.programSceneName)
    } catch (err) {
      console.log('Mute: could not read the program source: '+err)
      throw unread()
    }
    // A scene event's own read is newer than this one, and knows the levels heard meanwhile.
    if (read !== this.#reads.program || this.programSources.length > 0) return
    if (sources.length === 0) throw new Error('the program scene has no media source to mute')
    this.programSources = sources
    for (const source of sources) this.#readMedia(source.sourceName)
  }

  // ---- Faders after a scene change ----
  // Every media source the bot handles (program, preview, "RTMP All") that is not in Program goes to -inf.

  /** `raise`: the program changed without the bot's crossfade, so nothing else brings the incoming source up. */
  #noteSceneChange({raise = false} = {}) {
    if (!this.#followsScenes) return
    const pass = this.#scenePass
    pass.changes++
    pass.pending = true
    pass.raiseOnly = false
    pass.tries = 0
    pass.waiting = false
    pass.gaveUp = false
    // The run under way is for the scene before: it writes nothing more, and may be waiting for an answer that does
    // not come. The new scene does not wait for it.
    this.#passing = null
    // The target from before the change: the preview it brings sets another.
    if (raise) pass.raise = {target: this.transitionTargetDB}
  }

  #dropScenePass() {
    this.#scenePass.also = []
    this.#scenePass.waiting = false
    this.#scenePass.raiseOnly = false
    this.#scenePass.pending = false
    this.#scenePass.raise = null
  }

  /**
   * Run the pass if one is due. Resolves to false while it is due and cannot run yet: the program is not known, or a
   * transition is under way. A newer scene change ends it before its next write.
   *
   * One at a time: a call during a run has it look once more, and resolves with it.
   */
  #runScenePass() {
    if (this.#passing) {
      this.#passing.again = true
      return this.#passing.done
    }
    const passing = {again: false, done: null}
    this.#passing = passing
    passing.done = (async () => {
      try {
        let passed
        do {
          passing.again = false
          passed = await this.#scenePassOnce()
        } while (passing.again && this.#passing === passing)
        return passed
      } finally {
        if (this.#passing === passing) this.#passing = null
      }
    })()
    return passing.done
  }

  async #scenePassOnce() {
    const pass = this.#scenePass
    if (!pass.pending) return true
    // After a failed try the next one waits its turn, whoever asks. Not done: mute does not go off by itself yet.
    if (pass.waiting) return false
    const blocked = () => !this.isConnected || this.#closed || this.#notRead.program || this.#reading.program > 0 ||
      this.#transitionRunning || this.#transitionPending()
    // Before the preview is read, a source lowered here would set the target from -inf. Under mute the pass must
    // come before the mute ends, and the target comes from the levels the mute holds.
    if (blocked() || (this.#reading.preview > 0 && !this.muteOn)) return false

    const change = pass.changes
    const connection = this.#connection.signal
    const program = this.programSceneName
    const read = this.#reads.program
    // Once overtaken it stays so: what it skipped meanwhile would otherwise count as done. Program may also be read
    // again without a scene change.
    let over = false
    const superseded = () => over ||= connection.aborted || change !== pass.changes || read !== this.#reads.program || blocked()
    // The same answer "RTMP All" is synced by.
    const inProgram = (name) => this.#inProgram(name)
    const silenceFailed = []
    const notes = []
    try {
      // Outside: OBS states no order between its scene and transition events, so ask before lowering.
      const {transitionCursor} = await this.#call('GetCurrentSceneTransitionCursor')
      const {currentProgramSceneName} = await this.#call('GetCurrentProgramScene')
      // Either way an event is on its way that brings the pass back.
      if (transitionCursor < 1 || currentProgramSceneName !== program) return false
      const shown = [...this.programSources, ...this.previewSources]
      // also: the sources of a stopped Transition, which neither scene may list any more.
      const names = new Set([...shown.map((s) => s.sourceName), ...pass.also ?? []])
      try {
        for (const item of await this.#listRtmpAllItems()) names.add(item.sourceName)
      } catch (err) {
        if (err?.code !== OBS_RESOURCE_NOT_FOUND) notes.push('Could not read "RTMP All": check the levels of the other sources.')
      }
      if (superseded()) return false

      const sourceOf = (name, dB) => shown.find((s) => s.sourceName === name) ?? {sourceName: name, dB}
      // After the writes that are out: a level read before them may not last.
      const levelOf = async (name) => {
        await this.#writes.get(name)
        return this.#faders.get(name)?.base ?? await this.#readFader(name)
      }
      for (const [name, record] of this.#restoring) {
        if (superseded()) return false
        // Off Program by now: nothing to undo, and no newer scene waits for its answer.
        if (!inProgram(name)) {
          this.#restoring.delete(name)
          continue
        }
        try {
          if (record.restored) await record.restored
          // Refused before: again, if the source is still on air and silent.
          else if (inProgram(name) && await levelOf(name) <= SILENT_DB) {
            if (superseded()) return false
            await this.#setLevel(sourceOf(name, SILENT_DB), () => record.lowering.from,
              () => !superseded() && inProgram(name) && this.#restoring.get(name) === record, {own: true})
          }
          if (this.#restoring.get(name) === record) this.#restoring.delete(name)
        } catch (err) {
          console.log(`Could not raise ${name} back: ${err}`)
          record.restored = null
          notes.push(`Could not raise ${name} back to ${record.lowering.from.toFixed(1)} dB. Check the level.`)
        }
      }

      // First up, then the rest down: the stream is not left without the incoming source.
      const incoming = this.programSources[0]?.sourceName
      const target = pass.raise?.target
      // One whose old level is still to be restored waits for that, up to the last try.
      if (incoming && target > SILENT_DB && !(this.#restoring.has(incoming) && pass.tries < RTMP_RETRIES)) {
        try {
          const since = this.#touched.get(incoming)
          if (await levelOf(incoming) <= SILENT_DB && !superseded()) {
            const at = await this.#setLevel(sourceOf(incoming), target,
              () => !superseded() && inProgram(incoming) && this.#touched.get(incoming) === since, {own: true})
            // Someone had a say meanwhile: look again.
            if (at === null && !superseded()) {
              this.#passing.again = true
              return false
            }
          }
          // Up: a later try of this pass leaves it to whoever moves it from here.
          if (!superseded()) pass.raise = null
        } catch (err) {
          console.log(`Could not raise ${incoming}: ${err}`)
          notes.push(`Could not raise ${incoming} to ${target} dB. Check the level.`)
        }
      }
      for (const name of pass.raiseOnly ? [] : names) {
        if (inProgram(name)) continue
        try {
          const held = this.#faders.get(name)
          const dB = await this.#readFader(name)
          // Under mute the fader is at -inf while the level it comes back to is not.
          if (dB <= SILENT_DB && !(held?.base > SILENT_DB) && !this.#raising.has(name)) continue
          if (superseded()) return false
          await this.#setLevel(sourceOf(name, dB), SILENT_DB, () => !superseded() && !inProgram(name), {lowers: true, own: true})
        } catch (err) {
          if (err?.code === OBS_RESOURCE_NOT_FOUND) continue
          console.log(`Could not silence ${name}: ${err}`)
          silenceFailed.push(name)
        }
      }
    } catch (err) {
      console.log('Could not check the faders after the scene change: '+err)
      notes.push('Could not check the faders after the scene change. Check the levels.')
    }
    if (superseded()) return false
    // A program source left at -inf by one refused request is silence on the stream: tried again.
    if ((notes.length > 0 || silenceFailed.length > 0) && pass.tries++ < RTMP_RETRIES) {
      pass.waiting = true
      sleep(this.#rtmpRetryMs, connection).then(() => {
        if (!connection.aborted && !this.#closed && pass.pending && change === pass.changes) {
          pass.waiting = false
          return this.#applyMuteAuto()
        }
      }).catch((err) => console.log('Mute scene check failed: '+err))
    } else {
      pass.gaveUp = notes.length > 0 || silenceFailed.length > 0
      this.#dropScenePass()
    }
    if (silenceFailed.length > 0) notes.unshift(`Could not set to -inf: ${silenceFailed.join(', ')}. Check the level.`)
    const notice = notes.join(' ') || null
    if (notice !== this.faderNotice) {
      this.faderNotice = notice
      this.#priorityUpdate()
    }
    return !pass.waiting
  }

  /**
   * Mute goes off while the pass of a scene change is unfinished, or has given up: what it has not silenced yet is
   * not raised. A level kept for a source that is not in Program is dropped, and the source stays at -inf.
   */
  #leaveOffAirSilent() {
    const pass = this.#scenePass
    const undone = pass.gaveUp || (pass.pending && !pass.raiseOnly)
    // A transition owns its levels: the incoming source is not in Program yet.
    if (!undone || this.#transitionRunning || this.#transitionPending()) return
    const kept = [...this.#faders].filter(([, fader]) => fader.base > SILENT_DB)
    if (this.#notRead.program || this.#reading.program > 0) {
      if (kept.length === 0) return
      this.faderNotice = `Mute went off before the program scene was read. Check the level of ${kept.map(([name]) => name).join(', ')}.`
      return
    }
    for (const [name, fader] of kept) {
      if (this.#inProgram(name)) continue
      fader.base = SILENT_DB
      fader.moved = false
    }
  }

  /** The watch never mutes: auto mute is off; a manual hold is left alone. */
  async #applyMuteAuto() {
    if (this.#awaitingReconcile || this.#awaitingMuteLoad) return
    // The pass comes before the mute ends: a source that has left Program is then not brought back up.
    const passed = await this.#runScenePass()
    // Passed for a scene that has changed again since: the newest pass decides when mute goes off.
    if (!passed || this.#scenePass.pending || this.muteSource !== 'auto' || !this.muteOn || this.#autoMuteMustWait()) {
      await this.#settleFaders()
      return
    }
    await this.setMute(false, 'auto')
  }

  /**
   * The saved faders. A transition that was running has two levels per source: from before the press, and for after
   * it. The scene in program says which counts.
   */
  #takeUpFaders(saved) {
    const switched = !!saved.transition && saved.transition.to === this.programSceneName
    this.#faders.clear()
    this.#press = null
    for (const [name, rec] of Object.entries(saved.sources ?? {})) {
      const base = switched && Number.isFinite(rec?.after) ? rec.after : rec?.base
      if (!Number.isFinite(base)) continue
      this.#faders.set(name, {base, at: rec.at, sent: rec.sent, moved: !!rec.moved, unread: true})
    }
    this.#strays = new Map(Object.entries(saved.strays ?? {}))
  }

  /** On connect: take up the saved flag and levels, finishing whatever a crash or a lost connection left. */
  async reconcileMute() {
    const move = this.#programMoves
    const saved = this.#loadMuteState()
    this.#takeUpFaders(saved)
    // On the scene it was made on, or the one the bot's transition was bringing in.
    const manual = saved.source === 'manual' && [saved.scene, saved.incoming].includes(this.programSceneName)
    this.#pair = null
    this.muteSource = manual ? 'manual' : 'auto'
    this.muteOn = !!saved.on
    this.muteScene = manual ? this.programSceneName : saved.scene
    this.#awaitingMuteLoad = false
    this.#unloaded = false
    try {
      await this.#ensureProgramSource()
    } catch (err) {
      console.log('Mute: '+err.message)
    }
    await this.#applyMuteAuto()
    if (move !== this.#programMoves) await this.#followProgram()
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
      this.#noteSceneChange({raise: !this.#transitionRunning})
      this.#carryMute(scene)
    }
    if (this.#transitionRunning) this.#press?.onProgram?.(scene)
    this.#releaseLeftHold()
  }

  /** The program has changed. A mute that is on goes along with a change that the bot's transition made or met. */
  #carryMute(scene) {
    const during = !!this.#pair && (this.#transitionRunning || this.#botAwaitingEnd)
    const late = !!this.#pair && (this.#pair.any || (this.#pair.carry && scene === this.#pair.to))
    if (!during && scene !== this.#pair?.to) this.#pair = null
    else if (!during && this.#pair) { this.#pair.carry = false; this.#pair.any = false }
    if (!(during || late) || !this.muteOn || this.muteSource !== 'manual') return
    this.muteScene = scene
    this.#saveMuteState()
  }

  /**
   * A manual mute belongs to the scene it was made on, or that the bot's transition has taken it to. Released once
   * the program has settled elsewhere.
   */
  #releaseLeftHold() {
    if (this.#transitionPending()) return
    if (this.muteSource === 'manual' && this.muteScene !== this.programSceneName) {
      this.muteSource = 'auto'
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
    const idle = !this.#obsTransitioning
    this.#clearTransition()
    if (idle && this.#pair) {
      this.#pair.carry = false
      this.#pair.any = false
      if (this.muteOn) this.#saveMuteState()
    }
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
      if (this.#pair) {
        this.#pair.carry = false
        this.#pair.any = false
        if (this.muteOn) this.#saveMuteState()
      }
    } catch (err) {
      console.log('Blur transition check failed: '+err)
      return
    }
    await this.#followProgram()
    if (update) await update
  }

  /**
   * On connect. The saved holder is kept and applied. On automatic with no answer yet nothing is switched off,
   * unless there is no cover endpoint at all.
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
    this.blurSource = saved.source
    this.#offSince = saved.offSince ?? null
    // The warning it was for has cleared, or there is no watch to have warned.
    if (this.blurSource === 'off' && (this.coverState === false || !this.coverConfigured)) this.blurSource = 'auto'
    this.#blurTaken = {holder: this.blurSource, press: this.#blurPresses}
    const target = this.#blurWanted()
    if (target === null) {
      // Nothing known about the endpoint: leave the filters as they are.
      this.blurOn = !!saved.on
      this.blurScene = saved.on ? saved.scene : null
      this.#unreconciled = true
      return
    }
    // Startup re-checks every filter, even when memory already agrees.
    await this.setBlur(target, 'auto')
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

  /**
   * A "Preview dB" pick. Resolves to what it did, for the operator: {failed} when nothing changed, else
   * {dB, moved, targetDB}: `moved` says the fader took the level and otherwise only the transition target did;
   * `stays` is then why an audible source kept its level: 'program' or 'lower'. targetDB is the target this press set.
   */
  async setPreviewSourceVolume(dB) {
    if (!this.isConnected) return {failed: 'disconnected'}
    const source = this.previewSources[0]
    if (!source && !this.#notRead.preview) return {failed: 'no-source'}

    // Moving the fader of a source the bot left at the floor would put it on the stream: only the target changes.
    // So too while the preview is being read. While muted the level is kept for when the mute goes off.
    // A pick never raises the preview, and never moves a source on air.
    const name = source?.sourceName
    const audible = !!source && !isAtFadeFloor({dB: this.#baseOf(source)})
    let stays = !audible ? null : !this.#offAir(name) ? 'program' : dB > this.#baseOf(source) ? 'lower' : null
    let moved = audible && !stays
    if (moved) {
      try {
        if (await this.#setLevel(source, dB, () => this.#offAir(name) && !(dB > this.#baseOf(source))) === null) {
          moved = false
          stays = this.#offAir(name) ? 'lower' : 'program'
        }
      } catch (err) {
        console.log('Preview volume change failed: '+err)
        return {failed: isRefusal(err) ? 'refused' : 'unanswered'}
      }
    }
    this.transitionTargetDB = dB;
    return {dB, moved, targetDB: dB, reading: !source, ...(stays && {stays})}
  }

  #meterFor(name) {
    if (this.#meter?.name !== name) this.#meter = {name, since: Date.now(), peaks: []}
    return this.#meter
  }

  // Runs some twenty times a second: nothing but the preview source's number is kept, and nothing is redrawn.
  #onMeters(inputs) {
    const name = this.previewSources[0]?.sourceName
    if (!name) return
    const meter = this.#meterFor(name)
    const input = inputs.find((i) => i.inputName === name)
    if (!input) return
    const now = Date.now()
    meter.listedAt = now
    let mul = 0
    for (const channel of input.inputLevelsMul) if (channel[2] > mul) mul = channel[2]
    const {peaks} = meter
    while (peaks.length > 0 && now - peaks[0].at > PEAK_HOLD_MS) peaks.shift()
    if (mul === 0) return
    // An earlier peak that is no higher can never be the highest again.
    while (peaks.length > 0 && peaks.at(-1).mul <= mul) peaks.pop()
    peaks.push({at: now, mul})
  }

  /**
   * The preview source's highest peak before the fader over the last 10 s: {state: 'level', dB, isLocal}, or why
   * there is no number: 'disconnected', 'no-source', 'waiting', 'silent' or 'no-level'.
   */
  get previewPeak() {
    if (!this.isConnected) return {state: 'disconnected'}
    const source = this.previewSources[0]
    const name = source?.sourceName
    if (!name) return {state: this.#notRead.preview ? 'waiting' : 'no-source'}
    const meter = this.#meterFor(name)
    const now = Date.now()
    const highest = meter.peaks.find((peak) => now - peak.at <= PEAK_HOLD_MS)
    if (highest) return {state: 'level', dB: 20 * Math.log10(highest.mul), isLocal: Boolean(source.isLocal)}
    if (now - (meter.listedAt ?? meter.since) > METER_GRACE_MS) return {state: 'no-level'}
    return {state: meter.listedAt === undefined ? 'waiting' : 'silent'}
  }

  #inProgram(name) {
    return this.programSources.some((source) => source.sourceName === name) || this.#programNested.has(name)
  }

  /** Whether a preview press may write this fader: never one in Program, or one that may be. */
  #offAir(name) {
    return !this.#notRead.program && this.#reading.program === 0 && !this.#inProgram(name)
  }

  /** Why the preview faders cannot be moved without risking one in Program, or null. */
  #previewBlocked() {
    const side = ['program', 'preview'].find((s) => this.#notRead[s] || this.#reading[s] > 0)
    return side ? `the ${side} scene has not been read from OBS` : null
  }

  /** Every media source of the preview scene to -inf, except those also in Program. */
  async mutePreviewSource() {
    if (!this.isConnected) return null;
    // During a transition the preview is what comes on air.
    const blocked = () => this.#transitionRunning || this.#transitionPending() ? 'a transition is running' : this.#previewBlocked()
    const refused = blocked()
    if (refused) return {refused}
    if (this.previewSources.length < 1) return null

    const result = {silenced: [], shared: [], failed: []}
    const sources = new Map(this.previewSources.map((s) => [s.sourceName, s]))
    for (const [name, source] of sources) {
      if (this.#inProgram(name)) {
        result.shared.push(name)
        continue
      }
      try {
        // Asked again when it is sent: the source may have come into Program.
        if (await this.#setLevel(source, SILENT_DB, () => !blocked() && !this.#inProgram(name)) === null) {
          (this.#inProgram(name) ? result.shared : result.failed).push(name)
          continue
        }
        result.silenced.push(name)
      } catch (err) {
        console.log(`Could not silence ${name}: ${err}`)
        result.failed.push(name)
      }
    }
    return result
  }

  async unmutePreviewSource() {
    if (!this.isConnected) return null;
    // As for mute: during a transition the preview is what comes on air.
    const blocked = () => this.#transitionRunning || this.#transitionPending() ? 'a transition is running' : this.#previewBlocked()
    const refused = blocked()
    if (refused) return {refused}
    if (this.previewSources.length < 1) return null

    const source = this.previewSources[0]
    if (this.#inProgram(source.sourceName)) return {sourceName: source.sourceName, shared: true}
    let muteCleared = false
    if (source.muted) {
      await this.#setMute(source.sourceName, false)
      source.muted = false
      muteCleared = true
    }
    let movedTo = null
    if (isAtFadeFloor({dB: this.#baseOf(source)})) {
      const name = source.sourceName
      const target = this.transitionTargetDB
      const at = await this.#setLevel(source, target,
        () => !blocked() && this.#offAir(name) && isAtFadeFloor({dB: this.#baseOf(source)}))
      if (at !== null) movedTo = target
      else if (this.#inProgram(name)) return {sourceName: name, shared: true}
      else if (blocked()) return {refused: blocked()}
    }
    return { sourceName: source.sourceName, movedTo, currentDB: this.#baseOf(source), muteCleared }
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
  // The sources of the bot's transition while it is running: the mute holds them too.
  #transitionNames = new Set()
  #transitionAsking = false // a press is asking OBS which scenes are up

  async transition() {
    if (!this.isConnected) return;
    if (this.#transitionRunning || this.#transitionAsking) {
      return { ignored: true, notice: 'A transition is already running.' }
    }
    const notRead = ['preview', 'program'].filter((side) => this.#notRead[side])
    if (notRead.length > 0) {
      for (const side of notRead) this.#logFailure(this.#readAgain(side))
      return { ignored: true, notice: `The bot has not read the ${notRead.join(' and ')} scene from OBS yet. Reading it again: press Transition again in a few seconds.` }
    }
    // Taking up the saved levels would end this transition's hold on the faders: nothing would stop its fades.
    if (this.#awaitingReconcile || this.#awaitingMuteLoad) {
      return { ignored: true, notice: 'The bot has just connected to OBS and is not ready yet: press Transition again in a few seconds.' }
    }
    // Nothing of this transition is sent once this connection has closed.
    const connection = this.#connection.signal

    // What the press saw. Read before the first await: an OBS event can replace any of it, and a preview
    // that arrives from here on sets the target of the next transition.
    const press = {
      programSource: this.programSources[0],
      previewSource: this.previewSources[0],
      programSources: [...this.programSources],
      previewSources: [...this.previewSources],
      previewNested: new Set(this.#previewNested),
      targetDB: this.transitionTargetDB,
      // The pair this transition is for, and the levels to put back if it is stopped before the switch (#30).
      programScene: this.programSceneName,
      previewScene: this.previewSceneName,
      programDB: this.programSources[0] && this.#baseOf(this.programSources[0]),
      previewDB: this.previewSources[0] && this.#baseOf(this.previewSources[0]),
      deadline: Date.now() + STOP_DEADLINE_MS,
      fadeMs: this.transitionCrossfadeDurationSecs * 1000,
      visualDelayMs: this.transitionVisualDelaySecs * 1000,
      // A cut just before the press may not have its source brought up yet: {target}.
      raiseDue: this.#scenePass.pending ? this.#scenePass.raise : null,
    }

    // With one scene on both sides the crossfade would take the source on air down.
    this.#transitionAsking = true
    try {
      const refusal = await this.#sameScene(press)
      if (refusal) return { ignored: true, notice: refusal }
    } finally {
      this.#transitionAsking = false
    }
    if (connection.aborted) return

    this.#unansweredTrigger = null
    this.#transitionRunning = true
    // A pass under way is over; one that is still due runs after the transition.
    this.#scenePass.changes++
    this.#scenePass.waiting = false
    this.#passing = null
    this.#botAwaitingEnd = true
    this.#botTransitions++

    // Crossfade audio along a straight line in amplitude over the fade time. Refused volume writes end up
    // in `refused`, by source name; `written` holds the sources a write was sent for. Every request of the
    // transition goes through `noted`, which counts the unanswered ones.
    this.#press = press
    this.#transitionKept = new Set()
    const stop = new AbortController()
    const run = {
      refused: new Map(), written: new Set(), unanswered: 0,
      signal: AbortSignal.any([connection, stop.signal]),
      noted: (request) => request.catch((err) => {
        if (err?.unanswered) run.unanswered++
        throw err
      }),
      triggerSent: false,
    }
    // Why the transition was stopped; the first reason counts. `lower`: the pair's program scene is known to be
    // on air, so the levels can be put back. Otherwise nothing is lowered (#30).
    let stopped = null
    let movesAtStop = 0
    let note = null
    const stopFades = (why, {lower = false, byScene = false} = {}) => {
      if (!stopped) {
        stopped = {why, lower, byScene}
        movesAtStop = this.#programMoves
      }
      stop.abort()
    }
    const halted = new Promise((resolve) => run.signal.addEventListener('abort', resolve, {once: true}))
    // Listening from before the first wait. Until the incoming scene has been on program, only a third scene is
    // one too many; after that, or once the trigger is out, anything but the incoming scene is.
    let incomingSeen = false
    press.onProgram = (scene) => {
      if (scene === press.previewScene) incomingSeen = true
      else if (incomingSeen || run.triggerSent) stopFades('the program is not on the incoming scene.', {byScene: true})
      else if (scene !== press.programScene) stopFades('the program scene changed before the switch.', {byScene: true})
    }
    this.#transitionNames = new Set([...press.programSources, ...press.previewSources].map((s) => s.sourceName))
    this.#pair = {from: press.programScene, to: press.previewScene, names: new Set(this.#transitionNames), known: true, carry: true, any: false}

    try {
      if (press.previewSource?.isLocal) {
        await run.noted(this.#playSource(press.previewSource.sourceName));
      }
    } catch (err) {
      console.log('Transition: could not start the preview source: '+err)
      press.playUnanswered = !!err?.unanswered
    }

    const crossfade = this.#crossfadeTransitionToTarget(press, run);

    // Delay by the visual delay before triggering OBS transition
    const trigger = sleep(press.visualDelayMs, run.signal)
      .then(() => this.#triggerPair(press, run, connection, stopFades))
      .then((said) => {
        note = said
        // OBS has the incoming scene, or the trigger for it: the old one on program ends the fades from here.
        incomingSeen = true
      })

    // However the fade ends, the next press is allowed again. Only the trigger step stops a transition: a stop is
    // acted on without waiting for the fades, which may have writes still out; the deadline bounds that wait.
    const faded = Promise.allSettled([crossfade])
    const rest = Promise.allSettled([crossfade, trigger]).then((results) => {
      for (const r of results) {
        if (r.status === 'rejected' && !stopped) console.log('Transition: crossfade failed: '+r.reason)
      }
    })
    const failure = Promise.race([trigger.catch(() => {}), halted]).then(async () => {
      let notice = null
      try {
        if (!stopped) await Promise.race([rest, halted])
        if (!stopped && !connection.aborted) {
          const missed = await this.#lookAtProgram(press, connection)
          if (missed) stopFades(missed.why)
        }
        if (stopped && !connection.aborted) {
          notice = `Transition stopped: ${stopped.why} ${await this.#settleLevels(stopped, press, run, faded, connection)}`
        } else {
          notice = [note, this.#refusedNotice(run.refused)].filter(Boolean).join(' ') || null
        }
        if (connection.aborted && (stopped || run.written.size > 0)) {
          notice = 'The connection to OBS closed during the transition: the levels may be left partway through the fade. Check the picture and the levels.'
        }
      } finally {
        this.#transitionRunning = false
        this.#transitionNames = new Set()
        // With the connection gone the levels are unfinished: the saved state keeps both.
        if (!connection.aborted) {
          this.#press = null
          if (this.#faders.size > 0) this.#saveMuteState()
        }
        // A stopped transition leaves the levels as it says (#30), whatever scene changes came while it ran. With the
        // press's connection closed there is nothing left to do: a reconnect moves no fader.
        if (stopped && !connection.aborted) {
          const leftPair = !stopped.lower && [press.programScene, press.previewScene].includes(this.programSceneName)
          if (leftPair && this.#pair) this.#pair.any = true
          else if (stopped.lower || !run.triggerSent) this.#pair = null
          const again = {pending: true, raise: {target: press.targetDB}, tries: 0, waiting: false}
          // A third scene is on program: neither side of the pair is, so the pass treats it as any scene change.
          const third = ![press.programScene, press.previewScene].includes(this.programSceneName)
          // So too if what came on program stopped it and program has changed again since.
          if (third || (stopped.byScene && movesAtStop !== this.#programMoves)) {
            const also = [...press.programSources, ...press.previewSources].map((s) => s.sourceName)
            Object.assign(this.#scenePass, again, {raiseOnly: false, also})
          } else {
            this.#dropScenePass()
            // The program scene's source was still to be brought up at the press: nothing has done it. Or the incoming
            // scene is on program, and OBS may have refused its source's raise. That is done now, and nothing else.
            const raise = this.programSceneName === press.programScene ? press.raiseDue : again.raise
            if (raise) Object.assign(this.#scenePass, again, {raiseOnly: true, raise})
          }
          // Never triggered: no transition of the bot's own is coming in OBS, so nothing waits for its end.
          if (third && !run.triggerSent) {
            this.#botAwaitingEnd = false
            this.#releaseLeftHold()
          }
        }
        // Blur too, where nothing else is going to bring it back here.
        if (stopped && !run.triggerSent && !connection.aborted) await this.#followProgram()
        else await this.#applyMuteAuto().catch((err) => console.log('Mute scene check failed: '+err))
      }
      this.#giveUpOnTransitionEnd().catch((err) => console.log('Blur transition check failed: '+err))
      return notice
    })
    // failure resolves once the transition is over: null, or the one message for the operator.
    return { ignored: false, failure }
  }

  /**
   * Why the press is refused, or null. By the cached names, or by what OBS answers now: an event may still be on its
   * way. Without an answer nothing is sent.
   */
  async #sameScene(press) {
    const same = 'Preview and Program show the same scene: there is nothing to transition to.'
    if (press.programScene === press.previewScene) return same
    try {
      // One request for both, so they are of one moment.
      const {currentProgramSceneName, currentPreviewSceneName} =
        await this.#call('GetSceneList', undefined, Math.min(PRESS_CHECK_MS, this.#requestTimeoutMs))
      if (currentProgramSceneName === currentPreviewSceneName) return same
      // The levels were read for the pair of the press. Another pair, and the fade could take down what is on air.
      const pair = (program, preview) => program === press.programScene && preview === press.previewScene
      return pair(currentProgramSceneName, currentPreviewSceneName) && pair(this.programSceneName, this.previewSceneName)
        ? null : 'The scenes have just changed, so nothing was sent. Press Transition again.'
    } catch (err) {
      console.log('Transition: could not ask OBS which scenes are up: '+err)
      return 'OBS did not say which scenes are up, so nothing was sent. Press Transition again.'
    }
  }

  /**
   * The trigger switches to whatever is in preview, so it is sent only if OBS still has the pair of the press.
   * Returns a note for the presser, or null.
   */
  async #triggerPair(press, run, connection, stopFades) {
    // run.signal: the transition is stopped, or the connection has closed.
    if (run.signal.aborted) return null
    // Muted: what is about to go on air is silenced first, also a source that was refused before.
    if (this.muteOn) await this.#settleFaders()
    if (run.signal.aborted) return null
    // Ask OBS: a scene event may still be on its way.
    const [program, preview] = await Promise.allSettled([
      run.noted(this.#call('GetCurrentProgramScene')),
      run.noted(this.#call('GetCurrentPreviewScene')),
    ])
    if (run.signal.aborted) return null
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
        run.triggerSent = true
        await run.noted(this.#call('TriggerStudioModeTransition'));
        if (this.#transitionAdvanceEnabled) {
          this.ttAdvance();
        }
      } catch (err) {
        console.log('Transition: TriggerStudioModeTransition failed: '+err)
        if (err?.unanswered && !switched()) this.#unansweredTrigger = {from: press.programScene, to: press.previewScene}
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
   * program source is raised to its old level and the incoming one to the target. With a third scene on program
   * only what that scene shows is raised; the scene pass takes the rest to -inf. Returns what to tell the operator.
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
      asked.set(name, dB)
      failed.set(name, 'no answer from OBS')
      if (Date.now() >= deadline) return false
      try {
        // Down only while the pair's program scene is on air: what this lowers is then the incoming source.
        const at = await run.noted(this.#setLevel(source, dB,
          () => !connection.aborted && Date.now() < deadline &&
            (dB >= this.#baseOf(source) || this.programSceneName === programScene),
          {transition: true}))
        if (at !== null) failed.delete(name)
        return at !== null
      } catch (err) {
        console.log(`Transition: could not set the level of ${name}: ${err}`)
        failed.set(name, err?.message ?? err)
        return false
      }
    }

    // Outside: obs-websocket handles each message on its own thread-pool thread (WebSocketServer::onMessage), so
    // a fade write still out could run after a level write sent now. Wait for the fades' answers first. Before their
    // first write there is nothing to wait for: the crossfade sends none once the transition is stopped (#68).
    if (run.written.size > 0) await inTime(rest)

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
            if (failed.size > 0) return this.#levelsNotice(failed, [])
            return this.muteOn ? 'Mute is on: the faders stay silent, and mute off brings back the levels from before the press.' : 'The levels are back to what they were before the press.'
          }
        } catch (err) {
          console.log('Transition: could not read the program scene: '+err)
        }
      }
    }

    // A third scene: what it shows has to be read to know which of the two is on air. Not read, Program is not known.
    const onThird = () => ![programScene, press.previewScene].includes(this.programSceneName)
    while (onThird() && this.#reading.program > 0 && !connection.aborted && Date.now() < deadline) await sleep(20, connection)
    const third = onThird() && !this.#notRead.program

    // By name, the higher level winning: the two scenes may share a source.
    const wanted = new Map()
    for (const [source, dB] of [[programSource, programDB], [previewSource, targetDB]]) {
      if (!source) continue
      if (!(wanted.get(source.sourceName)?.dB >= dB)) wanted.set(source.sourceName, {source, dB})
    }
    const gone = third ? [...wanted.keys()].filter((name) => !this.#inProgram(name)) : []
    for (const name of gone) wanted.delete(name)
    // All at once, each only once.
    await inTime(Promise.all([...wanted.values()]
      .filter(({source, dB}) => !(this.#baseOf(source) > dB) && asked.get(source.sourceName) !== dB)
      .map(({source, dB}) => set(source, dB))))
    return this.#levelsNotice(failed, [...wanted.keys()].filter((name) => !failed.has(name)), gone)
  }

  #levelsNotice(failed, up, gone = []) {
    const said = []
    if (failed.size > 0) said.push(`OBS did not take a level write for ${[...failed].map(([name, why]) => `${name} (${why})`).join(' and ')}.`)
    if (this.muteOn) said.push('Mute is on: no fader was raised.')
    else if (up.length > 0) said.push(`${up.join(' and ')} ${up.length > 1 ? 'are both' : 'is'} up.`)
    if (gone.length > 0) said.push(`${gone.join(' and ')} ${gone.length > 1 ? 'are' : 'is'} not on program and ${gone.length > 1 ? 'go' : 'goes'} to -inf.`)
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
    return this.#nudgePreview(-NUDGE_DB)
  }

  async nudgePreviewLouder() {
    return this.#nudgePreview(NUDGE_DB)
  }

  // As setPreviewSourceVolume, but the target moves by the step whatever becomes of the fader.
  async #nudgePreview(deltaDB) {
    if (!this.isConnected) return {failed: 'disconnected'}
    const source = this.previewSources[0]
    const audible = !!source && !isAtFadeFloor({dB: this.#baseOf(source)})
    const moved = audible && this.#offAir(source.sourceName)
    const write = !source || moved ? this.#changeDeltaPreviewDB(deltaDB) : null
    this.transitionTargetDB += deltaDB
    const targetDB = this.transitionTargetDB
    let sent
    try {
      sent = await write
    } catch (err) {
      console.log('Preview volume change failed: '+err)
      return {failed: isRefusal(err) ? 'refused' : 'unanswered', targetDB}
    }
    const noSource = !source && !this.#notRead.preview
    const written = moved && sent !== false
    return {dB: written ? sent : targetDB, moved: written, targetDB, reading: !source && !noSource, noSource, ...(audible && !written && !this.#offAir(source.sourceName) && {stays: 'program'})}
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

  async #crossfadeTransitionToTarget(press, run) {
    const { programSource, previewSource, previewSources, previewNested, targetDB, fadeMs, playUnanswered } = press
    // Without a media source on program there is only the incoming one to fade.
    if (!this.isConnected || !previewSource) return;

    // OBS mute silences nothing on the stream (#4) and only hides the meter: clear one someone set.
    if (previewSource.muted) {
      run.signal.throwIfAborted()
      await run.noted(this.#setMute(previewSource.sourceName, false))
      previewSource.muted = false
    }

    const levelsAfterSilence = new Map()
    const pendingSilences = [programSource, previewSource].filter((source) =>
      source && !this.#faders.has(source.sourceName) && this.#silencing.has(source.sourceName))
    if (pendingSilences.length > 0) await Promise.all(pendingSilences.map(async (source) => {
      const name = source.sourceName
      await this.#writes.get(name)
      run.signal.throwIfAborted()
      const dB = this.#lateSilence.get(name) > Date.now() && !this.#faders.has(name)
        // A read that fails too leaves the last known level: without one there would be no crossfade at all.
        ? await run.noted(this.#readFader(name)).catch((err) => {
            console.log(`Transition: could not read the level of ${name}: ${err}`)
            return this.#baseOf(source)
          })
        : this.#baseOf(source)
      run.signal.throwIfAborted()
      levelsAfterSilence.set(name, dB)
    }))
    if (levelsAfterSilence.has(programSource?.sourceName)) press.programDB = levelsAfterSilence.get(programSource.sourceName)
    if (levelsAfterSilence.has(previewSource.sourceName)) press.previewDB = levelsAfterSilence.get(previewSource.sourceName)

    // A preview source at -inf starts its fade at the floor, but only when the target is above the floor:
    // lifting it otherwise would put it on the stream without a fade. The levels are the base levels: under mute
    // the fade goes on unheard, and is where it should be when the mute lets go.
    const previewDB = levelsAfterSilence.get(previewSource.sourceName) ?? this.#baseOf(previewSource)
    const programDB = programSource ? levelsAfterSilence.get(programSource.sourceName) ?? this.#baseOf(programSource) : SILENT_DB
    const previewAtFloor = isAtFadeFloor({dB: previewDB})
    const liftPreview = previewAtFloor && targetDB > MUTE_DB
    // The fade goes up from the floor, also after a refused lift.
    const previewStartDB = liftPreview ? MUTE_DB : previewDB
    // A source the incoming scene shows too stays on the air: it is never faded down.
    const stays = !programSource || previewSources.some((s) => s.sourceName === programSource.sourceName) || previewNested.has(programSource.sourceName)
    // The preview only moves up: one already at or above the target is left alone, as before #4.
    const previewFades = (!previewAtFloor || liftPreview) && previewStartDB < targetDB
    // The program only moves down: one already at or below the floor gets the -inf write and no fade.
    const programFades = !stays && programDB > MUTE_DB
    console.log(`Crossfade: ${previewFades ? `${previewSource.sourceName} up to ${targetDB} dB` : 'nothing up'}, ${programFades ? `${programSource.sourceName} down from ${programDB} dB` : 'nothing down'}`)
    if (!previewFades) {
      console.log(`Crossfade: source ${previewSource.sourceName} is at or above ${targetDB}`)
    }

    // The guard of every write of the fades: the transition has not been stopped.
    const running = () => !run.signal.aborted
    let previewStalled = false
    // Muted: the incoming source is held before the picture can switch, also when it has no fade.
    if (this.#holds(previewSource.sourceName)) {
      await this.#transitionWrite(previewSource, run,
        () => this.#setLevel(previewSource, previewDB, running, {transition: true}), {silencing: true})
    }
    if (liftPreview && !playUnanswered) {
      const lift = await this.#transitionWrite(previewSource, run,
        () => this.#setLevel(previewSource, MUTE_DB, running, {transition: true}))
      previewStalled = lift === 'unanswered'
    }
    // One monotonic clock for both, so that their gains add up to one even if wall time steps.
    const clock = {startedAt: this.#now(), durationMs: fadeMs}
    const fadePreview = async () => {
      if (!previewFades) return
      const stalled = previewStalled || await this.#fadeSource(previewSource,
        {startDB: previewStartDB, rising: true, valueAt: (x) => fadeCurveDB(targetDB, x)}, clock, run)
      if (!stalled) return
      // The final write waits for the end of the curve: sent now, it would jump while the program source is loud (#68).
      const left = clock.durationMs - (this.#now() - clock.startedAt)
      if (programFades && left > 0) await sleep(Math.ceil(left), run.signal)
      await this.#transitionWrite(previewSource, run,
        () => this.#setLevel(previewSource, targetDB, running, {transition: true}))
    }
    const fadeProgram = async () => {
      if (!programFades) return
      await this.#fadeSource(programSource,
        {startDB: programDB, rising: false, valueAt: (x) => x < 1 ? fadeCurveDB(programDB, 1 - x) : MUTE_DB}, clock, run)
    }
    // Both fades stop before the transition counts as ended (#25).
    const failed = (await Promise.allSettled([fadePreview(), fadeProgram()])).find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
    // The old program ends at -inf and stays there: muted at 0 dB it would still be heard (#4). A fader
    // between the floor and -inf is not silent either, so it is silenced here too. Only after both fades: until
    // the incoming source is up, this one is what the stream hears.
    if (stays) return
    await this.#transitionWrite(programSource, run,
      () => this.#setLevel(programSource, SILENT_DB, running, {transition: true}), {silencing: true})
  }

  // `valueAt` takes the part of the fade time that has passed, 0 to 1, and runs one way. It is asked when the write
  // is sent, so a late or dropped write does not stretch the fade. Nothing is written until the curve has passed
  // the last level sent, `startDB` at first. A write waits for OBS to answer the one before, so two never overlap.
  // Returns true when it gave up on an unanswered write with the end still to go.
  async #fadeSource(source, {startDB, rising, valueAt}, {startedAt, durationMs}, run) {
    const elapsed = () => Math.max(0, this.#now() - startedAt)
    const now = () => valueAt(durationMs > 0 ? Math.min(elapsed() / durationMs, 1) : 1)
    let sentDB = startDB
    for (;;) {
      run.signal.throwIfAborted()
      const tickStart = this.#now()
      const last = elapsed() >= durationMs
      if (rising ? now() > sentDB : now() < sentDB) {
        const outcome = await this.#transitionWrite(source, run,
          () => this.#setLevel(source, () => (sentDB = now()), () => !run.signal.aborted, {transition: true}))
        if (outcome === 'unanswered') return sentDB !== valueAt(1)
      }
      if (last) return false
      // The end is not slept past: its write goes out on time.
      const waitMs = Math.min(this.#fadeTickMs - Math.max(0, this.#now() - tickStart), durationMs - elapsed())
      if (waitMs > 0) await sleep(Math.ceil(waitMs), run.signal)
    }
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
  // would pass the floor goes to -inf. The step is taken from the level confirmed when it is sent, so presses
  // add up and a refused one counts for nothing.
  async #changeDeltaProgramDB(deltaDB) {
    if (this.programSources.length < 1) return null;
    const source = this.programSources[0];
    const name = source.sourceName
    if (deltaDB < 0 && this.#baseOf(source) <= SILENT_DB) return 'Program source is already at -inf.'
    // Softer can do no harm anywhere. Louder only while the source is still the one on program.
    const still = () => deltaDB < 0 || (this.#reading.program === 0 && this.#inProgram(name))

    try {
      if (await this.#setLevel(source, (from) => Math.max(from + deltaDB, SILENT_DB), still) === null) {
        return 'The program scene has just changed, so nothing was written. Press again.'
      }
    } catch (err) {
      console.log('Program volume change failed: '+err)
      return `OBS rejected the program volume change: ${err?.message ?? err}`
    }
    return this.muteOn ? MUTED_PRESS : null
  }

  // Resolves to the level set, or false: not sent, the source has come into Program or is at the floor by now.
  async #changeDeltaPreviewDB(deltaDB) {
    if (this.previewSources.length < 1) return;
    const source = this.previewSources[0];
    let level
    const at = await this.#setLevel(source, (from) => (level = Math.max(from + deltaDB, SILENT_DB)),
      () => this.#offAir(source.sourceName) && !isAtFadeFloor({dB: this.#baseOf(source)}))
    return at === null ? false : level
  }

  async #playSource(sourceName) {
    // console.log("#playSource: "+sourceName)
    await this.#call('TriggerMediaInputAction', { inputName: sourceName, mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY"})
  }

  async #silence(sourceName) {
    await this.#call('SetInputVolume', { inputName: sourceName, inputVolumeMul: 0 })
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
   * @param {{reconnectIntervalMs?: number, requestTimeoutMs?: number, rtmpRetryMs?: number, fadeTickMs?: number, now?: () => number, client?: object, autoConnect?: boolean}} [options] test seams; defaults match production
   */
  constructor(nconf, priorityUpdateFunc, options = {}) {
    this.#reconnectIntervalMs = options.reconnectIntervalMs ?? RECONNECT_INTERVAL_MS
    this.#requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
    this.#rtmpRetryMs = options.rtmpRetryMs ?? RTMP_RETRY_MS
    this.#fadeTickMs = options.fadeTickMs ?? FADE_TICK_MS
    if (options.now) this.#now = options.now
    // options.client / options.autoConnect exist so tests can inject a fake OBS client
    if (options.client) this.obs = options.client
    this.#blurStateFile = nconf.get('blur_state_file') || 'blur-state.json'
    this.#muteStateFile = nconf.get('mute_state_file') ||
      path.join(path.dirname(this.#blurStateFile), 'mute-state.json')
    // From the start, so that a clear reading before the first connect already ends "off for this warning".
    const savedBlur = this.#loadBlurState()
    this.blurSource = savedBlur.source
    this.#offSince = savedBlur.offSince ?? null
    this.obsAddress = nconf.get('obs_hub_ws_address')
    this.obsPassword = nconf.get('obs_hub_ws_password')

    this.#ttTransitionDirection = nconf.get('tt_transition_direction')
    // Defaults to true when unset, preserving the original behavior
    this.#transitionAdvanceEnabled = nconf.get('transition_advance_enabled') !== false
    this.#ttSettings = timetableSettings(nconf)
    this.#defaultTargetDB = defaultTargetDb(nconf)
    if (options.autoConnect !== false) {
      // The flag counts from the start: nothing may be raised while connecting after a restart while muted.
      this.muteOn = !!this.#loadMuteState().on
      this.#unloaded = true
      this.#reconnectInterval = setInterval(() => { this.#connectOBS() }, this.#reconnectIntervalMs)
    }
    this.#priorityUpdateCallback = priorityUpdateFunc
    this.#attachClient()
  }

  #attachClient() {
    // this.obs.on('ConnectionOpened', () => { this.#onOBSConnected() })
    this.obs.on('ConnectionClosed', () => { this.#onOBSDisconnected() })
    this.obs.on('CurrentProgramSceneChanged', async (data) => {
      const uncertain = this.#unansweredTrigger
      if (uncertain && data.sceneName !== uncertain.from && data.sceneName !== uncertain.to) {
        this.#unansweredTrigger = null
        if (data.sceneName === this.programSceneName) this.#noteSceneChange({raise: true})
      }
      this.#onProgramScene(data.sceneName)
      const update = this.#updateProgramScene(data.sceneName).catch((err) => console.log('Program scene update failed: '+err))
      this.#followProgram()
      await update
      this.#priorityUpdate();
    })
    this.obs.on('SceneTransitionStarted', () => { this.#obsTransitioning = true })
    this.obs.on('SceneTransitionEnded', () => { this.#onTransitionEnded() })
    this.obs.on('CurrentPreviewSceneChanged', async (data) => {
      if (data.sceneName !== this.previewSceneName) this.#noteSceneChange()
      await this.#updatePreviewScene(data.sceneName).catch(async (err) => {
        console.log('Preview scene update failed: '+err)
        await this.#applyMuteAuto().catch((e) => console.log('Mute scene check failed: '+e))
      })
      this.#priorityUpdate()
    })
    this.obs.on('InputVolumeMeters', ({inputs}) => { this.#onMeters(inputs) })
    this.obs.on('InputVolumeChanged', (data) => {
      this.#noteDuringRead(data.inputName, {dB: data.inputVolumeDb})
      if (data.inputVolumeDb > SILENT_DB) {
        this.#silenced.delete(data.inputName)
        this.#touch(data.inputName)
        const lowering = this.#lowering.get(data.inputName) ?? this.#restoring.get(data.inputName)?.lowering
        // Its silence is still on the way: this is the newest level from before it.
        if (lowering && !lowering.sent) lowering.from = data.inputVolumeDb
        else {
          // Raised since the silence, by a person: that level wins over the one from before it.
          this.#lowering.delete(data.inputName)
          this.#restoring.delete(data.inputName)
        }
      }
      // A held fader that moved with nothing of ours on the way: look at it now, not at the next retry.
      const fader = this.#faders.get(data.inputName)
      if (fader && !sameLevel(data.inputVolumeDb, fader.at) && !sameLevel(data.inputVolumeDb, fader.sent)) {
        fader.unread = true
        this.#settleFaders()
      }
      // A running transition keeps the sources of its press, which a newer scene may not have been read over yet.
      for (const source of [...this.#press?.programSources ?? [], ...this.#press?.previewSources ?? []]) {
        if (source.sourceName === data.inputName) source.dB = data.inputVolumeDb
      }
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
    this.obs.on('InputNameChanged', ({oldInputName, inputName}) => {
      this.#rename(oldInputName, inputName)
      // A sync may have read the new name in "RTMP All" before this event, and switched its item off.
      if ([...this.programSources, ...this.previewSources].some((s) => s.sourceName === inputName)) this.#requestRtmpSync()
    })
    // A source added to the program or preview scene is known from now, so the mute holds it.
    this.obs.on('SceneItemCreated', async ({sceneName}) => {
      if (this.#pair) this.#pair.known = false
      try {
        if (sceneName === this.programSceneName || this.#nestedScenes.program.has(sceneName)) await this.#updateProgramScene(this.programSceneName)
        if (sceneName === this.previewSceneName || this.#nestedScenes.preview.has(sceneName)) await this.#rereadSide('preview')
        await this.#settleFaders()
        if (sceneName === this.programSceneName || sceneName === this.previewSceneName) this.#requestRtmpSync()
      } catch (err) {
        console.log('Could not read the edited scene: '+err)
      }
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

    this.obs.connect( parsedAddress, this.obsPassword, {eventSubscriptions: EVENT_SUBSCRIPTIONS} )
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
    if (side === 'preview') this.#noPreview = false
    // An overtaken read changes nothing any more: nobody waits for its answer.
    if (!this.#readingSources[side]) this.#reading[side]++
    this.#readingSources[side] = read
    const events = new Map()
    this.#eventsDuringRead.add(events)
    try {
      const nested = {sources: new Set(), scenes: new Set([sceneName, RTMP_ALL_SCENE])}
      const sources = await this.#fetchSources(sceneName, nested)
      if (read !== this.#reads[side] || connection.aborted) return false
      if (side === 'program') this.#programNested = nested.sources
      else this.#previewNested = nested.sources
      nested.scenes.delete(sceneName)
      nested.scenes.delete(RTMP_ALL_SCENE)
      this.#nestedScenes[side] = nested.scenes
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
    } catch (err) {
      if (read !== this.#reads[side]) return false
      this.#retryRead(side, connection)
      throw err
    } finally {
      this.#eventsDuringRead.delete(events)
      if (this.#readingSources[side] === read) {
        this.#readingSources[side] = null
        this.#reading[side]--
      }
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
    } catch (err) {
      if (side === 'preview' && err?.code === OBS_STUDIO_MODE_NOT_ACTIVE && read === this.#reads[side]) {
        if (!this.#noPreview) {
          this.#noPreview = true
          this.#requestRtmpSync()
        }
      } else {
        this.#retryRead(side, connection)
      }
      if (read === this.#reads[side] || connection.aborted) throw err
    } finally {
      this.#reading[side]--
    }
    if (connection.aborted) return
    if (read !== this.#reads[side]) return this.#afterOvertaken()
    await apply(scene)
  }

  /** Is there something on this side that the bot does not know? With Studio Mode off there is no preview. */
  #unread(side) {
    return this.#notRead[side] && !(side === 'preview' && this.#noPreview)
  }

  /**
   * After a failed read: the side is read again until it is known, or logged. Until then a source that has come on
   * program may be off in "RTMP All". One at a time per side; it ends with its connection.
   */
  async #retryRead(side, connection) {
    if (this.#rereading[side] || connection.aborted) return
    const over = () => connection.aborted || this.#closed || !this.#unread(side)
    this.#rereading[side] = true
    try {
      for (let tries = 0; tries < RTMP_RETRIES;) {
        await sleep(this.#rtmpRetryMs, connection)
        if (over()) return
        if (this.#reading[side] > 0) continue
        tries++
        await this.#readAgain(side).catch((err) => console.log(`Could not read the ${side} scene again: ${err}`))
      }
      if (!over()) console.log(`The ${side} scene is not read: gave up. Its items in "RTMP All" may be wrong until the next ${side} scene change.`)
    } finally {
      this.#rereading[side] = false
    }
  }

  /** For a refused press or a failed read, unless a read of this side is already running. */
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
      this.#undoLowerings()
      this.#requestRtmpSync()
      try {
        await this.#applyMuteAuto()
      } catch (err) {
        console.log('Mute scene check failed: '+err)
      }
    } else await this.#afterOvertaken()
  }

  /** A newer read of the side may have ended first: what it had to leave because this one was still out is due now. */
  async #afterOvertaken() {
    await this.#applyMuteAuto().catch((err) => console.log('Mute scene check failed: '+err))
  }

  async #updatePreviewScene(name) {
    this.previewSceneName = name;
    this.previewSceneIndex = this.#findSceneIndex(name);

    // Read and applied before the await: the transition can end while OBS answers, and a volume the
    // operator sets meanwhile must not be overwritten.
    const duringTransition = this.#transitionRunning
    if (duringTransition) this.transitionTargetDB = this.#defaultTargetDB

    if (!await this.#readSources('preview', name)) return this.#afterOvertaken()

    if (!duringTransition && this.previewSources.length > 0 && this.previewSources[0]) {
      const dB = this.#baseOf(this.previewSources[0])
      this.transitionTargetDB = dB <= SILENT_DB ? this.#defaultTargetDB : dB;
    }
    // Muted: what is now in preview is held too. A fader pass that is due runs first.
    await this.#applyMuteAuto()
    this.#requestRtmpSync()
  }

  /** Sources in program that could not be switched on in "RTMP All", until a sync succeeds. For the operator. */
  get rtmpNotOn() {
    return this.#rtmpNotOn.filter((name) => this.programSources.some((s) => s.sourceName === name))
  }

  #setRtmpNotOn(names) {
    if (names.length === 0 && this.#rtmpNotOn.length === 0) return
    this.#rtmpNotOn = names
    this.#priorityUpdate()
  }

  /** A scene's sources changed: sync "RTMP All" now, or once more after the request that is out. */
  #requestRtmpSync() {
    const sync = this.#rtmp
    sync.changes++
    sync.pause?.abort()
    if (!sync.running) this.#runRtmpSync(sync).catch((err) => console.log('RTMP All sync failed: '+err))
  }

  async #runRtmpSync(sync) {
    const connection = this.#connection.signal
    const over = () => connection.aborted || this.#closed
    sync.running = true
    try {
      let change, failures
      while (!over()) {
        if (change !== sync.changes) failures = 0
        change = sync.changes
        const superseded = () => over() || change !== sync.changes
        const notOn = new Set()
        const failed = await this.#syncRtmpAll(superseded, notOn)
        if (superseded()) continue
        if (failed.length === 0) return this.#setRtmpNotOn([])
        if (++failures > RTMP_RETRIES) {
          console.log(`RTMP All: gave up after ${failures} tries: ${failed.join(', ')}`)
          this.#setRtmpNotOn([...notOn])
          return
        }
        sync.pause = new AbortController()
        await sleep(this.#rtmpRetryMs, AbortSignal.any([connection, sync.pause.signal]))
      }
    } finally {
      sync.running = false
    }
  }

  /**
   * One run: switch on the items of the program and preview sources, then the others off, then read the items back
   * and correct a difference. Stops before the next request once superseded. Returns what failed, by name, and adds
   * to notOn each source that was to be switched on and may still be off.
   */
  async #syncRtmpAll(superseded, notOn) {
    if (!this.#managesRtmpAll) return []
    // A side that is not read has an empty list: its items must not be switched off for that.
    const unread = () => this.#unread('program') || this.#unread('preview')
    const current = () => new Set([...this.programSources, ...this.previewSources].map((s) => s.sourceName))
    const wanted = current()
    if (unread() && wanted.size === 0) return []

    const failed = []
    const write = async (items, on) => {
      for (const {sourceName, sceneItemId, sceneItemEnabled} of items) {
        if (superseded()) return
        // Looked at again before each switch off: a source may have come on program since the run started.
        if (!on && (unread() || current().has(sourceName))) continue
        try {
          await this.#call('SetSceneItemEnabled', {sceneName: RTMP_ALL_SCENE, sceneItemId, sceneItemEnabled: on})
        } catch (err) {
          console.log(`RTMP All: could not switch ${sourceName} ${on ? 'on' : 'off'}: ${err}`)
          failed.push(sourceName)
          if (on && !sceneItemEnabled) notOn.add(sourceName)
        }
      }
    }
    let listed = false
    try {
      const items = await this.#listRtmpAllItems()
      listed = true
      await write(items.filter((i) => wanted.has(i.sourceName)), true)
      await write(items.filter((i) => !wanted.has(i.sourceName)), false)
      if (failed.length > 0 || superseded() || unread()) return failed

      const after = await this.#listRtmpAllItems()
      const now = current()
      await write(after.filter((i) => !i.sceneItemEnabled && now.has(i.sourceName)), true)
      await write(after.filter((i) => i.sceneItemEnabled && !now.has(i.sourceName)), false)
    } catch (err) {
      // This scene collection has no "RTMP All". Another one may be loaded later.
      if (err?.code === OBS_RESOURCE_NOT_FOUND) return []
      console.log('RTMP All: could not read the items: '+err)
      failed.push('the item list')
      // Not read at all: nothing was switched on.
      if (!listed) for (const name of wanted) notOn.add(name)
    }
    return failed
  }

  /**
   * The media sources inside the scenes and groups among these items. "RTMP All" is left out: it holds every source,
   * and an overlay may carry it.
   */
  async #findNested(items, nested) {
    for (const {sourceName, sourceType, isGroup} of items) {
      if (sourceType !== 'OBS_SOURCE_TYPE_SCENE' || nested.scenes.has(sourceName)) continue
      nested.scenes.add(sourceName)
      const {sceneItems} = await this.#call(isGroup ? 'GetGroupSceneItemList' : 'GetSceneItemList', {sceneName: sourceName})
      for (const item of sceneItems) if (item.inputKind === 'ffmpeg_source') nested.sources.add(item.sourceName)
      await this.#findNested(sceneItems, nested)
    }
  }

  async #fetchSources(sceneName, nested = null) {

    let response = await this.#call('GetSceneItemList', {sceneName: sceneName});
    let sources = response.sceneItems.filter(s => s.inputKind==="ffmpeg_source");
    if (nested) await this.#findNested(response.sceneItems, nested)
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
    this.#awaitingMuteLoad = true
    this.#markNotRead('program')
    this.#markNotRead('preview')
    this.isConnected = true
    try {
      this.scenes = await this.fetchSceneList();
      this.#managesRtmpAll = true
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
      this.#awaitingMuteLoad = false
    }
    this.#followsScenes = true
    this.#priorityUpdate();
    this.refreshTimetable();
  }

  /**
   * Run setup over a client that is already connected. Used by hub checks, whose shared client is opened
   * and guarded before the manager exists; production connects through the reconnect timer.
   */
  async connectNow() {
    await this.#onOBSConnected()
  }

  /** Stops reconnecting and disconnects. Used by tests; the bot itself never calls it. */
  close() {
    this.#closed = true
    clearInterval(this.#reconnectInterval)
    clearTimeout(this.#priorityUpdateTimeout)
    clearTimeout(this.#retryTimer)
    this.#rtmp.pause?.abort()
    this.#initOBS()
  }

  async #onOBSDisconnected() {
    // Their waiters run after this method, and see the connection as gone.
    this.#connection.abort()
    this.#connection = new AbortController()
    this.#mediaStates.clear()
    this.#meter = null
    // The run on this connection ends by itself; a pending retry ends with the connection's signal.
    this.#rtmp = {changes: 0, running: false, pause: null}
    this.#rtmpNotOn = []
    this.#managesRtmpAll = false
    this.#noPreview = false
    this.#followsScenes = false
    this.#scenePass = {changes: 0, pending: false, raise: null, raiseOnly: false, tries: 0, waiting: false}
    this.#passing = null
    this.faderNotice = null
    this.#lowering.clear()
    this.#restoring.clear()
    this.#silenced.clear()
    this.#ttStatus = null
    this.#ttReading = false
    // Nothing held is known to be silent until it has been read on the next connection.
    for (const fader of this.#faders.values()) fader.unread = true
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

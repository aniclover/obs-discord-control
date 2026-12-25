#!/usr/bin/env node
// Hub check for #4: runs the bot's own transition handlers against a real OBS and reads the audio result
// back over obs-websocket. Needs the hub, so it is not a CI test. Environment: README.md.
//
// It touches faders, OBS mute and media playback, records them first and restores them at the end. It
// never starts a stream and never talks to Discord.
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { default: OBSWebSocket, EventSubscription } = require('obs-websocket-js')
const { ObsManager } = require('./obs.cjs')
const { CommandManager } = require('./commands.cjs')
const {
  RTMP_ALL_SCENE, envNumber, Interrupted, sleep, failDetail, requestTimeout, connectWithLimit,
  connectionClient, gate, currentScenes, snapshotSceneItems: snapshotSceneItemsShared, snapshotAudio,
  restoreSceneItems: restoreSceneItemsShared, restoreAudio, compareAudio, restoreOnce, restoreAfterRun
} = require('./hub-check-restore.cjs')
const { snapshotFilters, listMediaSources } = require('./hub-check-blur.cjs')

// obs-websocket reports a fader at -inf as -100 dB.
const SILENT_DB = -100

// InputVolumeMeters gives [magnitude, peak, inputPeak] per channel. Index 1 is the peak after the fader,
// which is what monitoring follows; index 2 is measured before the fader.
const METER_INDEX = 1

// -70 dBFS: a meter above this carries a level. A -80 dB fader reached Master at about -62 dBFS (#4).
const LEVEL_DB = -70
const LEVEL_MUL = 10 ** (LEVEL_DB / 20)
const isLevel = (mul) => mul > LEVEL_MUL

const CONNECT_TIMEOUT_MS = 30000
const SCENE_TIMEOUT_MS = 8000
const METER_WINDOW_MS = 5000
const SETTLE_MS = 2000

const CHECK_TARGET_DB = envNumber(process.env.HUB_CHECK_TARGET_DB, -12.5)
const CHECK_PROGRAM_DB = envNumber(process.env.HUB_CHECK_PROGRAM_DB, -20)
const MASTER_INPUT = process.env.HUB_CHECK_MASTER || 'Master'

const dbLabel = (mul) => (mul > 0 ? `${(20 * Math.log10(mul)).toFixed(1)} dBFS` : '-inf dBFS')

async function waitFor(predicate, ms, stepMs = 100, signal) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Interrupted()
    if (await predicate()) return true
    await sleep(stepMs, signal)
  }
  return false
}

// Index 2, before the fader: what the status box's "Preview peak" reads (#60).
const INPUT_PEAK_INDEX = 2

// Peak of every input over one window of the InputVolumeMeters event. `inputPeaks`, when given, also takes the
// peak before the fader of every input an event listed.
async function meterWindow(obs, ms, signal, inputPeaks) {
  const peaks = new Map()
  const listener = (data) => {
    for (const input of data.inputs ?? []) {
      if (inputPeaks) {
        const before = (input.inputLevelsMul ?? []).map((channel) => channel?.[INPUT_PEAK_INDEX] ?? 0)
        inputPeaks.set(input.inputName, Math.max(inputPeaks.get(input.inputName) ?? 0, ...before))
      }
      const levels = (input.inputLevelsMul ?? [])
        .map((channel) => (Array.isArray(channel) ? channel[METER_INDEX] : undefined))
        .filter((v) => typeof v === 'number')
      if (levels.length === 0) continue
      const peak = Math.max(...levels)
      peaks.set(input.inputName, Math.max(peaks.get(input.inputName) ?? 0, peak))
    }
  }
  obs.on('InputVolumeMeters', listener)
  try {
    await sleep(ms, signal)
  } finally {
    obs.off('InputVolumeMeters', listener)
  }
  return peaks
}

async function snapshotLevels(obs, names) {
  const entries = await snapshotAudio(obs, names)
  return new Map(entries.map((e) => [e.inputName, {
    volumeMul: e.volumeMul, volumeDb: e.volumeDb, muted: e.muted
  }]))
}

async function restoreLevels(obs, snapshot) {
  const entries = [...snapshot].map(([inputName, level]) => ({ inputName, ...level }))
  const { problems } = await restoreAudio(obs, entries, { verify: false })
  return problems
}

function levelMismatches(expected, current) {
  const entries = [...expected].map(([inputName, level]) => ({ inputName, ...level }))
  return compareAudio(entries, current)
}

async function snapshotMedia(obs, names) {
  const snapshot = new Map()
  for (const name of names) {
    try {
      const status = await obs.call('GetMediaInputStatus', { inputName: name })
      snapshot.set(name, status.mediaState)
    } catch {
      // Not a media input.
    }
  }
  return snapshot
}

const MEDIA_ACTION = {
  OBS_MEDIA_STATE_PLAYING: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY',
  OBS_MEDIA_STATE_PAUSED: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE',
  OBS_MEDIA_STATE_STOPPED: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP',
  OBS_MEDIA_STATE_ENDED: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP'
}

async function restoreMedia(obs, snapshot, waitMs = 1000) {
  const expected = new Map()
  const failures = []
  for (const [name, state] of snapshot) {
    const action = MEDIA_ACTION[state]
    if (!action) continue
    try {
      const now = (await obs.call('GetMediaInputStatus', { inputName: name })).mediaState
      if (now === state) continue
      await obs.call('TriggerMediaInputAction', { inputName: name, mediaAction: action })
      expected.set(name, state)
    } catch (err) {
      failures.push(`${name}: ${err?.message ?? err}`)
    }
  }
  await sleep(waitMs)
  for (const [name, state] of expected) {
    try {
      const got = (await obs.call('GetMediaInputStatus', { inputName: name })).mediaState
      const stopped = got === 'OBS_MEDIA_STATE_STOPPED' || got === 'OBS_MEDIA_STATE_ENDED'
      if (got !== state && !(state === 'OBS_MEDIA_STATE_STOPPED' && stopped)) {
        failures.push(`${name}: ${got}, expected ${state}`)
      }
    } catch (err) {
      failures.push(`${name}: ${err?.message ?? err}`)
    }
  }
  return failures
}

// Legacy helpers for tests; the shared restore module does the actual restore and read-back.
async function snapshotSceneItems(obs, sceneName = RTMP_ALL_SCENE) {
  try {
    const snapshot = await snapshotSceneItemsShared(obs, sceneName)
    return snapshot.items
  } catch {
    return null
  }
}

async function restoreSceneItems(obs, sceneName, items) {
  const { problems } = await restoreSceneItemsShared(obs, sceneName, items, { verify: false })
  return problems
}

async function ensurePlaying(manager, press, sourceName, signal, call = manager.obs.call.bind(manager.obs)) {
  if (manager.programSources[0]?.sourceName !== sourceName) return
  let state
  try {
    state = (await call('GetMediaInputStatus', { inputName: sourceName })).mediaState
  } catch {
    return
  }
  if (state === 'OBS_MEDIA_STATE_PLAYING' || state === 'OBS_MEDIA_STATE_RESTARTING') return
  await press('progPlayPause')
  await sleep(1000, signal)
}

// Check 1's restore parts, all through the shared restore code: scenes by name, the Blur filters the manager
// may switch off, faders, media playback, then the "RTMP All" snapshot taken before ObsManager exists.
function checkRestoreParts({ scenes, filters, sources = [], levels, media, sceneItems, mediaWaitMs = 1000, transitionWaitMs }) {
  const parts = []
  if (scenes) parts.push({ recorded: { scenes }, ...(transitionWaitMs !== undefined ? { transitionWaitMs } : {}) })
  if (filters) parts.push({ recorded: { filters }, sources })
  if (levels) {
    const audio = [...levels].map(([inputName, level]) => ({ inputName, ...level }))
    parts.push({ recorded: { audio } })
  }
  if (media) {
    parts.push({
      name: 'media playback restored',
      restore: async (client) => {
        const failures = await restoreMedia(client, media, mediaWaitMs)
        return [{ name: 'media playback restored', ok: failures.length === 0, detail: failures.join('; ') }]
      }
    })
  }
  if (sceneItems) {
    const snapshot = Array.isArray(sceneItems) ? { sceneName: RTMP_ALL_SCENE, items: sceneItems } : sceneItems
    parts.push({ recorded: { sceneItems: snapshot } })
  }
  return parts
}

async function restoreState({
  scenes, filters, sources, levels, media, sceneItems, client, timedOut = [], mediaWaitMs = 1000, transitionWaitMs
}) {
  return restoreOnce(client, checkRestoreParts({
    scenes, filters, sources, levels, media, sceneItems, mediaWaitMs, transitionWaitMs
  }), timedOut)
}

// The arguments are for tests: a stub client and manager, a spy for the restore, and an exit that returns.
async function main({
  env = process.env,
  client = new OBSWebSocket(),
  createManager = (nconf, options) => new ObsManager(nconf, null, options),
  restore = null,
  exit = (code) => { process.exitCode = code; process.exit(code) },
  signal: externalSignal,
  meterWindowMs = METER_WINDOW_MS,
  settleWaitMs = SETTLE_MS,
  mediaRestoreWaitMs = 1000
} = {}) {
  const address = env.OBS_HUB_WS_ADDRESS
  if (!address) {
    console.log('FAIL  configuration  — OBS_HUB_WS_ADDRESS is required (see README.md)')
    exit(2)
    return
  }

  const checks = []
  const check = (name, ok, detail = '') => {
    checks.push(ok)
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
    return ok
  }

  const password = env.OBS_HUB_WS_PASSWORD
  const timeoutMs = requestTimeout(env.HUB_CHECK_REQUEST_TIMEOUT_MS)
  const interrupt = new AbortController()
  const signal = interrupt.signal
  const onExternalAbort = () => interrupt.abort(externalSignal?.reason)
  if (externalSignal?.aborted) interrupt.abort(externalSignal.reason)
  else externalSignal?.addEventListener?.('abort', onExternalAbort, { once: true })
  const signalHandlers = []
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      console.log(`      ${sig}: stopping and restoring OBS, please wait`)
      interrupt.abort(Object.assign(new Error('interrupted'), { interrupted: true }))
    }
    signalHandlers.push([sig, handler])
    process.on(sig, handler)
  }
  const cleanupSignals = () => {
    for (const [sig, handler] of signalHandlers) process.off(sig, handler)
    externalSignal?.removeEventListener?.('abort', onExternalAbort)
  }
  const connect = () => client.connect(address, password)
  const conn = connectionClient(client, {
    reconnect: connect,
    onLost: () => interrupt.abort(Object.assign(new Error('connection lost'), { connectionLost: true })),
    timeoutMs,
  })

  // The "RTMP All" snapshot and the filters have to come before ObsManager: its first connect disables every
  // item there and switches the Blur filters off.
  let scenes = null
  let sceneItems = null
  let filters = null
  let sources = []
  try {
    await connectWithLimit(connect, timeoutMs, signal)
  } catch (err) {
    console.log(`FAIL  connected over obs-websocket  — ${failDetail(err, signal)}`)
    console.log('RESULT: FAIL (0/1 steps)')
    cleanupSignals()
    exit(1)
    return
  }
  try {
    scenes = await currentScenes(conn)
    const snapshot = await snapshotSceneItemsShared(conn, RTMP_ALL_SCENE)
    sceneItems = snapshot.items
    sources = await listMediaSources(conn, RTMP_ALL_SCENE)
    filters = await snapshotFilters(conn, sources)
  } catch (err) {
    console.log(`FAIL  recorded scenes, filters and "${RTMP_ALL_SCENE}" items  — ${failDetail(err, signal)}`)
    console.log('RESULT: FAIL (0/1 steps)')
    cleanupSignals()
    exit(1)
    return
  }

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-check-'))
  const config = {
    obs_hub_ws_address: address,
    obs_hub_ws_password: password,
    tt_transition_direction: 'none',
    transition_advance_enabled: false,
    blur_state_file: path.join(stateDir, 'blur-state.json'),
    mute_state_file: path.join(stateDir, 'mute-state.json')
  }
  const nconf = { get: (key) => config[key] }
  const bot = gate(conn, signal)

  let manager = null
  let commands = null
  let originals = null
  let levels = null
  let media = null
  const onUnhandled = (err) => {
    check('no OBS call rejected unhandled', false, err?.message ?? String(err))
  }
  process.on('unhandledRejection', onUnhandled)

  try {
    manager = createManager(nconf, { client: bot.botClient, autoConnect: false, requestTimeoutMs: timeoutMs })
    if (manager.obs === bot.botClient && typeof manager.connectNow === 'function') await manager.connectNow()
    commands = new CommandManager(nconf, manager, { streamListMsg: '' })

    // The buttons do not need Discord: the status box writes to this stub.
    const message = { edit: async () => {}, createdAt: Date.now(), editable: false }
    commands.ready({ send: async () => message })

    const press = (customId) => commands.interact({
      isCommand: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      customId,
      deferUpdate: async () => {}
    })
    const setTarget = (dB) => commands.interact({
      isCommand: () => true,
      isButton: () => false,
      isStringSelectMenu: () => false,
      commandName: 'obs',
      options: { getSubcommand: () => 'target_volume', getNumber: () => dB },
      reply: async () => {}
    })

    const connected = await waitFor(
      () => manager.isConnected && manager.programSources.length > 0 && manager.previewSources.length > 0,
      CONNECT_TIMEOUT_MS, 100, signal
    )
    check('ObsManager loaded program and preview over obs-websocket', connected,
      `${address}, program "${manager.programSceneName}", preview "${manager.previewSceneName}"`)
    if (!connected) return

    await conn.reidentify({
      eventSubscriptions: EventSubscription.All | EventSubscription.InputVolumeMeters
    }, signal)

    const studio = await bot.send('GetStudioModeEnabled')
    if (!check('OBS is in Studio Mode', studio.studioModeEnabled === true)) return

    // With one scene on both sides the transition has nothing to swap, and the "new program source is
    // heard" step would hear the source the check just faded out (#17). Refuse before writing anything.
    if (!check('precondition: program and preview are different scenes', manager.programSceneName !== manager.previewSceneName,
      `program "${manager.programSceneName}" and preview "${manager.previewSceneName}" are the same scene; choose a preview scene with a different media source and run again`)) return

    originals = {
      programScene: manager.programSceneName,
      previewScene: manager.previewSceneName,
      programSource: manager.programSources[0].sourceName,
      previewSource: manager.previewSources[0].sourceName
    }
    const names = [...new Set([originals.programSource, originals.previewSource])]
    // A scene change lowers every "RTMP All" source that is not in Program (#62): their faders are restored too.
    levels = await snapshotLevels(conn, [...new Set([...names, ...sources])])
    media = await snapshotMedia(conn, names)

    // The pass value asks for a program source that is audible, which needs its media playing and a fader
    // above the floor. Both are restored below.
    await ensurePlaying(manager, press, originals.programSource, signal, bot.send)
    const programVolume = await bot.send('GetInputVolume', { inputName: originals.programSource })
    if (programVolume.inputVolumeMul === 0) {
      await bot.send('SetInputVolume', { inputName: originals.programSource, inputVolumeDb: CHECK_PROGRAM_DB })
      await sleep(settleWaitMs, signal)
    }

    let peaks = await meterWindow(manager.obs, meterWindowMs, signal)
    const programHeard = isLevel(peaks.get(originals.programSource) ?? 0)
    const masterHeard = isLevel(peaks.get(MASTER_INPUT) ?? 0)
    check('program source is audible', programHeard,
      `${originals.programSource}: ${dbLabel(peaks.get(originals.programSource) ?? 0)}`)
    check(`${MASTER_INPUT} reads a level`, masterHeard,
      `${MASTER_INPUT}: ${dbLabel(peaks.get(MASTER_INPUT) ?? 0)}`)
    if (!programHeard || !masterHeard) return

    // A full transition takes the crossfade plus the visual delay.
    const settleMs = (manager.transitionCrossfadeDurationSecs + manager.transitionVisualDelaySecs) * 1000 + settleWaitMs

    await setTarget(CHECK_TARGET_DB)
    await press('transition')
    await sleep(settleMs, signal)
    const swapped = await waitFor(
      () => manager.programSources[0]?.sourceName === originals.previewSource
        && manager.previewSources[0]?.sourceName === originals.programSource,
      SCENE_TIMEOUT_MS, 100, signal
    )
    check('full transition swapped program and preview', swapped,
      `program "${manager.programSceneName}", preview "${manager.previewSceneName}"`)

    const outgoingVolume = await bot.send('GetInputVolume', { inputName: originals.programSource })
    check('outgoing source fader is -inf', outgoingVolume.inputVolumeDb <= SILENT_DB,
      `${originals.programSource}: ${outgoingVolume.inputVolumeDb} dB, mul ${outgoingVolume.inputVolumeMul}`)

    const outgoingMute = await bot.send('GetInputMute', { inputName: originals.programSource })
    check('outgoing OBS mute is off', outgoingMute.inputMuted === false,
      `${originals.programSource}: inputMuted ${outgoingMute.inputMuted}`)

    await ensurePlaying(manager, press, originals.previewSource, signal, bot.send)
    const mediaInputs = (await bot.send('GetInputList')).inputs
      .filter((input) => input.inputKind === 'ffmpeg_source')
      .map((input) => input.inputName)
      .filter((name) => name !== originals.previewSource && name !== MASTER_INPUT)
    const inputPeaks = new Map()
    peaks = await meterWindow(manager.obs, meterWindowMs, signal, inputPeaks)
    const newProgramHeard = isLevel(peaks.get(originals.previewSource) ?? 0)
    const talking = mediaInputs.filter((name) => isLevel(peaks.get(name) ?? 0))
    check('new program source is heard', newProgramHeard,
      `${originals.previewSource}: ${dbLabel(peaks.get(originals.previewSource) ?? 0)}`)
    check(`${MASTER_INPUT} carries only the new program source`, talking.length === 0,
      talking.length > 0
        ? `also metered: ${talking.map((name) => `${name} ${dbLabel(peaks.get(name))}`).join(', ')}`
        : `${mediaInputs.length} other media sources silent`)

    // Reads only. The outgoing source is now in preview, at -inf and still playing (#60). Live sources and
    // recordings may be metered differently, so the step names which it saw.
    const quiet = originals.programSource
    const { inputSettings } = await bot.send('GetInputSettings', { inputName: quiet })
    const { mediaState } = await bot.send('GetMediaInputStatus', { inputName: quiet })
    check(`preview source at -inf reports an input peak before the fader (${inputSettings?.is_local_file ? 'recording' : 'live source'})`,
      outgoingVolume.inputVolumeDb <= SILENT_DB && isLevel(inputPeaks.get(quiet) ?? 0),
      `${quiet}: ${inputPeaks.has(quiet) ? `input peak ${dbLabel(inputPeaks.get(quiet))}` : 'OBS sends no level for this source'}, ${mediaState}`)

    await bot.send('SetInputVolume', { inputName: originals.previewSource, inputVolumeMul: 0 })
    await sleep(settleWaitMs, signal)
    peaks = await meterWindow(manager.obs, meterWindowMs, signal)
    check(`silenced ${originals.previewSource} ⇒ ${MASTER_INPUT} is -inf`,
      !isLevel(peaks.get(MASTER_INPUT) ?? 0),
      `${MASTER_INPUT}: ${dbLabel(peaks.get(MASTER_INPUT) ?? 0)}`)
  } catch (err) {
    check('check ran without an exception', false, failDetail(err, signal))
  } finally {
    try { commands?.close?.() } catch {}
    try { manager?.close?.() } catch {}
    try { await bot.close() } catch {}
    try {
      if (restore) {
        for (const step of await restore({
          manager,
          originals,
          levels,
          media,
          sceneItems,
          client,
          scenes,
          filters,
          sources
        })) {
          check(step.name, step.ok, step.detail)
        }
      } else {
        const parts = checkRestoreParts({ scenes, filters, sources, levels, media, sceneItems, mediaWaitMs: mediaRestoreWaitMs })
        await restoreAfterRun(conn, { parts, check })
      }
    } catch (err) {
      check('restore ran without an exception', false, failDetail(err, signal))
    }

    try { fs.rmSync(stateDir, { recursive: true, force: true }) } catch {}
    try { await client.disconnect() } catch {}
    cleanupSignals()
    process.off('unhandledRejection', onUnhandled)

    const failed = checks.filter((ok) => !ok).length
    console.log(`RESULT: ${failed === 0 ? 'PASS' : 'FAIL'} (${checks.length - failed}/${checks.length} steps)`)
    const code = failed === 0 ? 0 : 1
    // Flush the output when stdout is a pipe, then leave the timers behind.
    process.stdout.write('', () => exit(code))
    setTimeout(() => exit(code), 5000).unref()
  }
}

module.exports = {
  snapshotLevels,
  restoreLevels,
  levelMismatches,
  snapshotSceneItems,
  restoreSceneItems,
  restoreMedia,
  meterWindow,
  envNumber,
  isLevel,
  restoreState,
  checkRestoreParts,
  main
}

if (require.main === module) {
  main()
}

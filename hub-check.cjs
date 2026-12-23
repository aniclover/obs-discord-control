#!/usr/bin/env node
// Hub check for #4: runs the bot's own transition handlers against a real OBS and reads the audio result
// back over obs-websocket. Needs the hub, so it is not a CI test. Environment: README.md.
//
// It touches faders, OBS mute and media playback, records them first and restores them at the end. It
// never starts a stream and never talks to Discord.
'use strict'

const { default: OBSWebSocket, EventSubscription } = require('obs-websocket-js')
const { ObsManager } = require('./obs.cjs')
const { CommandManager } = require('./commands.cjs')
const {
  RTMP_ALL_SCENE, envNumber, Interrupted, sleep, failDetail, requestTimeout, connectWithLimit,
  connectionClient, retry, currentScenes, snapshotSceneItems: snapshotSceneItemsShared, snapshotAudio,
  restoreSceneItems: restoreSceneItemsShared, restoreAudio, compareAudio, restoreOnce, restoreAfterRun
} = require('./hub-check-restore.cjs')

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

// Peak of every input over one window of the InputVolumeMeters event.
async function meterWindow(obs, ms, signal) {
  const peaks = new Map()
  const listener = (data) => {
    for (const input of data.inputs ?? []) {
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

async function ensurePlaying(manager, press, sourceName, signal) {
  if (manager.programSources[0]?.sourceName !== sourceName) return
  let state
  try {
    state = (await manager.obs.call('GetMediaInputStatus', { inputName: sourceName })).mediaState
  } catch {
    return
  }
  if (state === 'OBS_MEDIA_STATE_PLAYING' || state === 'OBS_MEDIA_STATE_RESTARTING') return
  await press('progPlayPause')
  await sleep(1000, signal)
}

// One studio transition puts the original pair back (check 1 swaps the pair with a transition, not by setting
// each scene directly). Read back what OBS reports.
async function restoreScenesStep(client, recordedScenes, timedOut = []) {
  try {
    const force = timedOut.some((w) => w.request === 'TriggerStudioModeTransition')
    const matches = (now) => now.program === recordedScenes.program &&
      (!recordedScenes.preview || now.preview === recordedScenes.preview)
    let now = await retry(() => currentScenes(client))
    if (force || !matches(now)) {
      await retry(() => client.call('TriggerStudioModeTransition'))
    }
    const deadline = Date.now() + SCENE_TIMEOUT_MS
    now = await retry(() => currentScenes(client))
    while (!matches(now) && Date.now() < deadline) {
      await sleep(100)
      now = await retry(() => currentScenes(client))
    }
    const ok = matches(now) && !force
    const detail = `program "${now.program}", preview "${now.preview}"` +
      (matches(now) ? (force ? ', a timed-out write may still take effect: check it' : '')
        : ` (expected program "${recordedScenes.program}", preview "${recordedScenes.preview}")`)
    return [{ name: 'original program and preview scenes restored', ok, detail }]
  } catch (err) {
    return [{ name: 'original program and preview scenes restored', ok: false, detail: err?.message ?? String(err) }]
  }
}

// Check 1's restore parts: the scene pair via one studio transition, faders through the shared restore code,
// media playback, then the "RTMP All" scene-item snapshot taken before ObsManager exists.
function checkRestoreParts({ scenes, levels, media, sceneItems, mediaWaitMs = 1000 }) {
  const parts = []
  if (scenes) {
    parts.push({
      name: 'original program and preview scenes restored',
      restore: (client, timedOut) => restoreScenesStep(client, scenes, timedOut)
    })
  }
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

async function restoreState({ scenes, levels, media, sceneItems, client, timedOut = [], mediaWaitMs = 1000 }) {
  return restoreOnce(client, checkRestoreParts({ scenes, levels, media, sceneItems, mediaWaitMs }), timedOut)
}

// The arguments are for tests: a stub client and manager, a spy for the restore, and an exit that returns.
async function main({
  env = process.env,
  client = new OBSWebSocket(),
  createManager = (nconf) => new ObsManager(nconf, null),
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

  // The "RTMP All" snapshot has to come before ObsManager: its first connect disables every item there.
  let scenes = null
  let sceneItems = null
  try {
    await connectWithLimit(connect, timeoutMs, signal)
    scenes = await currentScenes(conn)
    const snapshot = await snapshotSceneItemsShared(conn, RTMP_ALL_SCENE)
    sceneItems = snapshot.items
  } catch (err) {
    console.log(`FAIL  connected over obs-websocket  — ${failDetail(err, signal)}`)
    console.log('RESULT: FAIL (0/1 steps)')
    cleanupSignals()
    exit(1)
    return
  }

  const config = {
    obs_hub_ws_address: address,
    obs_hub_ws_password: password,
    tt_transition_direction: 'none',
    transition_advance_enabled: false
  }
  const nconf = { get: (key) => config[key] }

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
    manager = createManager(nconf)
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

    await manager.obs.reidentify({
      eventSubscriptions: EventSubscription.All | EventSubscription.InputVolumeMeters
    })

    const studio = await manager.obs.call('GetStudioModeEnabled')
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
    levels = await snapshotLevels(conn, names)
    media = await snapshotMedia(conn, names)

    // The pass value asks for a program source that is audible, which needs its media playing and a fader
    // above the floor. Both are restored below.
    await ensurePlaying(manager, press, originals.programSource, signal)
    const programVolume = await manager.obs.call('GetInputVolume', { inputName: originals.programSource })
    if (programVolume.inputVolumeMul === 0) {
      await manager.obs.call('SetInputVolume', { inputName: originals.programSource, inputVolumeDb: CHECK_PROGRAM_DB })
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

    const outgoingVolume = await manager.obs.call('GetInputVolume', { inputName: originals.programSource })
    check('outgoing source fader is -inf', outgoingVolume.inputVolumeDb <= SILENT_DB,
      `${originals.programSource}: ${outgoingVolume.inputVolumeDb} dB, mul ${outgoingVolume.inputVolumeMul}`)

    const outgoingMute = await manager.obs.call('GetInputMute', { inputName: originals.programSource })
    check('outgoing OBS mute is off', outgoingMute.inputMuted === false,
      `${originals.programSource}: inputMuted ${outgoingMute.inputMuted}`)

    await ensurePlaying(manager, press, originals.previewSource, signal)
    const mediaInputs = (await manager.obs.call('GetInputList')).inputs
      .filter((input) => input.inputKind === 'ffmpeg_source')
      .map((input) => input.inputName)
      .filter((name) => name !== originals.previewSource && name !== MASTER_INPUT)
    peaks = await meterWindow(manager.obs, meterWindowMs, signal)
    const newProgramHeard = isLevel(peaks.get(originals.previewSource) ?? 0)
    const talking = mediaInputs.filter((name) => isLevel(peaks.get(name) ?? 0))
    check('new program source is heard', newProgramHeard,
      `${originals.previewSource}: ${dbLabel(peaks.get(originals.previewSource) ?? 0)}`)
    check(`${MASTER_INPUT} carries only the new program source`, talking.length === 0,
      talking.length > 0
        ? `also metered: ${talking.map((name) => `${name} ${dbLabel(peaks.get(name))}`).join(', ')}`
        : `${mediaInputs.length} other media sources silent`)

    await manager.obs.call('SetInputVolume', { inputName: originals.previewSource, inputVolumeMul: 0 })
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
    try {
      if (restore) {
        for (const step of await restore({
          manager,
          originals,
          levels,
          media,
          sceneItems,
          client
        })) {
          check(step.name, step.ok, step.detail)
        }
      } else {
        const parts = checkRestoreParts({ scenes, levels, media, sceneItems, mediaWaitMs: mediaRestoreWaitMs })
        await restoreAfterRun(conn, { parts, check })
      }
    } catch (err) {
      check('restore ran without an exception', false, failDetail(err, signal))
    }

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

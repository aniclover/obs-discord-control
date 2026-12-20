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

const envNumber = (value, fallback) => {
  if (value === undefined || value === null || String(value).trim() === '') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}
const CHECK_TARGET_DB = envNumber(process.env.HUB_CHECK_TARGET_DB, -12.5)
const CHECK_PROGRAM_DB = envNumber(process.env.HUB_CHECK_PROGRAM_DB, -20)
const MASTER_INPUT = process.env.HUB_CHECK_MASTER || 'Master'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const dbLabel = (mul) => (mul > 0 ? `${(20 * Math.log10(mul)).toFixed(1)} dBFS` : '-inf dBFS')

async function waitFor(predicate, ms, stepMs = 100) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(stepMs)
  }
  return false
}

// Peak of every input over one window of the InputVolumeMeters event.
async function meterWindow(obs, ms) {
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
  await sleep(ms)
  obs.off('InputVolumeMeters', listener)
  return peaks
}

async function snapshotLevels(obs, names) {
  const snapshot = new Map()
  for (const name of names) {
    const volume = await obs.call('GetInputVolume', { inputName: name })
    const mute = await obs.call('GetInputMute', { inputName: name })
    snapshot.set(name, {
      volumeMul: volume.inputVolumeMul,
      volumeDb: volume.inputVolumeDb,
      muted: mute.inputMuted
    })
  }
  return snapshot
}

async function restoreLevels(obs, snapshot) {
  const failures = []
  for (const [name, level] of snapshot) {
    try {
      // -inf has no dB: writing -100 dB puts the fader at 1e-5, which still reaches Master.
      if (level.volumeMul === 0) {
        await obs.call('SetInputVolume', { inputName: name, inputVolumeMul: 0 })
      } else {
        await obs.call('SetInputVolume', { inputName: name, inputVolumeDb: level.volumeDb })
      }
      await obs.call('SetInputMute', { inputName: name, inputMuted: level.muted })
    } catch (err) {
      failures.push(`${name}: ${err?.message ?? err}`)
    }
  }
  return failures
}

function levelMismatches(expected, current) {
  const mismatches = []
  for (const [name, want] of expected) {
    const got = current.get(name)
    if (!got) {
      mismatches.push(`${name}: no reading`)
      continue
    }
    const faderRestored = want.volumeMul === 0
      ? got.volumeMul === 0
      : Math.abs(got.volumeDb - want.volumeDb) <= 0.05
    if (!faderRestored) {
      mismatches.push(`${name}: fader ${got.volumeDb} dB / mul ${got.volumeMul}, expected ${want.volumeDb} dB / mul ${want.volumeMul}`)
    }
    if (got.muted !== want.muted) {
      mismatches.push(`${name}: mute ${got.muted}, expected ${want.muted}`)
    }
  }
  return mismatches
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

async function restoreMedia(obs, snapshot) {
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
  await sleep(1000)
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

// "RTMP All" is a projection the bot writes on connect and on every scene change; the snapshot is taken
// before ObsManager exists and is restored last.
const RTMP_ALL_SCENE = 'RTMP All'

async function snapshotSceneItems(obs, sceneName) {
  try {
    const { sceneItems } = await obs.call('GetSceneItemList', { sceneName })
    return sceneItems.map((item) => ({ sceneItemId: item.sceneItemId, sceneItemEnabled: item.sceneItemEnabled }))
  } catch {
    return null
  }
}

async function restoreSceneItems(obs, sceneName, items) {
  const failures = []
  for (const item of items) {
    try {
      await obs.call('SetSceneItemEnabled', {
        sceneName,
        sceneItemId: item.sceneItemId,
        sceneItemEnabled: item.sceneItemEnabled
      })
    } catch (err) {
      failures.push(`${sceneName} item ${item.sceneItemId}: ${err?.message ?? err}`)
    }
  }
  return failures
}

async function ensurePlaying(manager, press, sourceName) {
  if (manager.programSources[0]?.sourceName !== sourceName) return
  let state
  try {
    state = (await manager.obs.call('GetMediaInputStatus', { inputName: sourceName })).mediaState
  } catch {
    return
  }
  if (state === 'OBS_MEDIA_STATE_PLAYING' || state === 'OBS_MEDIA_STATE_RESTARTING') return
  await press('progPlayPause')
  await sleep(1000)
}

// Every write the check made is undone here, one step at a time: the scene swap first, so the fader
// writes below are the last word, then faders and mutes, media, and the "RTMP All" snapshot.
async function restoreState({ manager, originals, levels, media, sceneItems, client }) {
  const steps = []
  const step = (name, ok, detail = '') => steps.push({ name, ok, detail })

  if (originals) {
    const restored = () => manager.programSceneName === originals.programScene
      && manager.previewSceneName === originals.previewScene
      && manager.programSources[0]?.sourceName === originals.programSource
      && manager.previewSources[0]?.sourceName === originals.previewSource
    try {
      if (!restored()) {
        await manager.obs.call('TriggerStudioModeTransition')
        await waitFor(restored, SCENE_TIMEOUT_MS)
      }
      step('original program and preview scenes restored', restored(),
        `program "${manager.programSceneName}", preview "${manager.previewSceneName}"`)
    } catch (err) {
      step('original program and preview scenes restored', false, err?.message ?? String(err))
    }
  }

  if (levels) {
    try {
      const failures = await restoreLevels(manager.obs, levels)
      const mismatches = levelMismatches(levels, await snapshotLevels(manager.obs, [...levels.keys()]))
      const problems = [...failures, ...mismatches]
      step('faders and mutes restored', problems.length === 0, problems.join('; '))
    } catch (err) {
      step('faders and mutes restored', false, err?.message ?? String(err))
    }
  }

  if (media) {
    try {
      const failures = await restoreMedia(manager.obs, media)
      step('media playback restored', failures.length === 0, failures.join('; '))
    } catch (err) {
      step('media playback restored', false, err?.message ?? String(err))
    }
  }

  try {
    const failures = sceneItems ? await restoreSceneItems(client, RTMP_ALL_SCENE, sceneItems) : []
    step(`"${RTMP_ALL_SCENE}" scene items restored`, failures.length === 0,
      failures.length > 0 ? failures.join('; ') : (sceneItems ? `${sceneItems.length} items` : `no "${RTMP_ALL_SCENE}" scene`))
  } catch (err) {
    step(`"${RTMP_ALL_SCENE}" scene items restored`, false, err?.message ?? String(err))
  }

  return steps
}

// The arguments are for tests: a stub client and manager, a spy for the restore, and an exit that returns.
async function main({
  env = process.env,
  client = new OBSWebSocket(),
  createManager = (nconf) => new ObsManager(nconf, null),
  restore = restoreState,
  exit = (code) => { process.exitCode = code; process.exit(code) }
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

  // The "RTMP All" snapshot has to come before ObsManager: its first connect disables every item there.
  let rtmpAll = null
  try {
    await client.connect(address, password)
    rtmpAll = await snapshotSceneItems(client, RTMP_ALL_SCENE)
  } catch (err) {
    console.log(`FAIL  connected over obs-websocket  — ${err?.message ?? err}`)
    console.log('RESULT: FAIL (0/1 steps)')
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

  const manager = createManager(nconf)
  const commands = new CommandManager(nconf, manager, { streamListMsg: '' })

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

  let originals = null
  let levels = null
  let media = null

  process.on('unhandledRejection', (err) => {
    check('no OBS call rejected unhandled', false, err?.message ?? String(err))
  })

  try {
    const connected = await waitFor(
      () => manager.isConnected && manager.programSources.length > 0 && manager.previewSources.length > 0,
      CONNECT_TIMEOUT_MS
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
    levels = await snapshotLevels(manager.obs, names)
    media = await snapshotMedia(manager.obs, names)

    // The pass value asks for a program source that is audible, which needs its media playing and a fader
    // above the floor. Both are restored below.
    await ensurePlaying(manager, press, originals.programSource)
    const programVolume = await manager.obs.call('GetInputVolume', { inputName: originals.programSource })
    if (programVolume.inputVolumeMul === 0) {
      await manager.obs.call('SetInputVolume', { inputName: originals.programSource, inputVolumeDb: CHECK_PROGRAM_DB })
      await sleep(SETTLE_MS)
    }

    let peaks = await meterWindow(manager.obs, METER_WINDOW_MS)
    const programHeard = isLevel(peaks.get(originals.programSource) ?? 0)
    const masterHeard = isLevel(peaks.get(MASTER_INPUT) ?? 0)
    check('program source is audible', programHeard,
      `${originals.programSource}: ${dbLabel(peaks.get(originals.programSource) ?? 0)}`)
    check(`${MASTER_INPUT} reads a level`, masterHeard,
      `${MASTER_INPUT}: ${dbLabel(peaks.get(MASTER_INPUT) ?? 0)}`)
    if (!programHeard || !masterHeard) return

    // A full transition takes the crossfade plus the visual delay.
    const settleMs = (manager.transitionCrossfadeDurationSecs + manager.transitionVisualDelaySecs) * 1000 + SETTLE_MS

    await setTarget(CHECK_TARGET_DB)
    await press('transition')
    await sleep(settleMs)
    const swapped = await waitFor(
      () => manager.programSources[0]?.sourceName === originals.previewSource
        && manager.previewSources[0]?.sourceName === originals.programSource,
      SCENE_TIMEOUT_MS
    )
    check('full transition swapped program and preview', swapped,
      `program "${manager.programSceneName}", preview "${manager.previewSceneName}"`)

    const outgoingVolume = await manager.obs.call('GetInputVolume', { inputName: originals.programSource })
    check('outgoing source fader is -inf', outgoingVolume.inputVolumeDb <= SILENT_DB,
      `${originals.programSource}: ${outgoingVolume.inputVolumeDb} dB, mul ${outgoingVolume.inputVolumeMul}`)

    const outgoingMute = await manager.obs.call('GetInputMute', { inputName: originals.programSource })
    check('outgoing OBS mute is off', outgoingMute.inputMuted === false,
      `${originals.programSource}: inputMuted ${outgoingMute.inputMuted}`)

    await ensurePlaying(manager, press, originals.previewSource)
    const mediaInputs = (await manager.obs.call('GetInputList')).inputs
      .filter((input) => input.inputKind === 'ffmpeg_source')
      .map((input) => input.inputName)
      .filter((name) => name !== originals.previewSource && name !== MASTER_INPUT)
    peaks = await meterWindow(manager.obs, METER_WINDOW_MS)
    const newProgramHeard = isLevel(peaks.get(originals.previewSource) ?? 0)
    const talking = mediaInputs.filter((name) => isLevel(peaks.get(name) ?? 0))
    check('new program source is heard', newProgramHeard,
      `${originals.previewSource}: ${dbLabel(peaks.get(originals.previewSource) ?? 0)}`)
    check(`${MASTER_INPUT} carries only the new program source`, talking.length === 0,
      talking.length > 0
        ? `also metered: ${talking.map((name) => `${name} ${dbLabel(peaks.get(name))}`).join(', ')}`
        : `${mediaInputs.length} other media sources silent`)

    await manager.obs.call('SetInputVolume', { inputName: originals.previewSource, inputVolumeMul: 0 })
    await sleep(SETTLE_MS)
    peaks = await meterWindow(manager.obs, METER_WINDOW_MS)
    check(`silenced ${originals.previewSource} ⇒ ${MASTER_INPUT} is -inf`,
      !isLevel(peaks.get(MASTER_INPUT) ?? 0),
      `${MASTER_INPUT}: ${dbLabel(peaks.get(MASTER_INPUT) ?? 0)}`)
  } catch (err) {
    check('check ran without an exception', false, err?.message ?? String(err))
  } finally {
    try {
      for (const step of await restore({
        manager,
        originals,
        levels,
        media,
        sceneItems: rtmpAll,
        client
      })) {
        check(step.name, step.ok, step.detail)
      }
    } catch (err) {
      check('restore ran without an exception', false, err?.message ?? String(err))
    }

    try { await client.disconnect() } catch {}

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
  main
}

if (require.main === module) {
  main()
}

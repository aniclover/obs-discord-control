#!/usr/bin/env node
// Hub check for #4: runs the bot's own transition handlers against a real OBS and reads the audio result
// back over obs-websocket. Needs the hub, so it is not a CI test. Environment: README.md.
//
// It touches faders, OBS mute and media playback, records them first and restores them at the end. It
// never starts a stream and never talks to Discord.
'use strict'

const { EventSubscription } = require('obs-websocket-js')
const { ObsManager } = require('./obs.cjs')
const { CommandManager } = require('./commands.cjs')

// obs-websocket reports a fader at -inf as -100 dB.
const SILENT_DB = -100

// -60 dBFS: a meter above this carries a level.
const LEVEL_MUL = 0.001

const CONNECT_TIMEOUT_MS = 30000
const SCENE_TIMEOUT_MS = 8000
const METER_WINDOW_MS = 5000
const SETTLE_MS = 2000

const number = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback)
const CHECK_TARGET_DB = number(process.env.HUB_CHECK_TARGET_DB, -12.5)
const CHECK_PROGRAM_DB = number(process.env.HUB_CHECK_PROGRAM_DB, -20)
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
      const levels = (input.inputLevelsMul ?? []).flat().filter((v) => typeof v === 'number')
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
  for (const [name, level] of snapshot) {
    // -inf has no dB: writing -100 dB puts the fader at 1e-5, which still reaches Master.
    if (level.volumeMul === 0) {
      await obs.call('SetInputVolume', { inputName: name, inputVolumeMul: 0 })
    } else {
      await obs.call('SetInputVolume', { inputName: name, inputVolumeDb: level.volumeDb })
    }
    await obs.call('SetInputMute', { inputName: name, inputMuted: level.muted })
  }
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
  for (const [name, state] of snapshot) {
    const action = MEDIA_ACTION[state]
    if (!action) continue
    const now = (await obs.call('GetMediaInputStatus', { inputName: name })).mediaState
    if (now === state) continue
    await obs.call('TriggerMediaInputAction', { inputName: name, mediaAction: action })
    expected.set(name, state)
  }
  await sleep(1000)
  const mismatches = []
  for (const [name, state] of expected) {
    const got = (await obs.call('GetMediaInputStatus', { inputName: name })).mediaState
    const stopped = got === 'OBS_MEDIA_STATE_STOPPED' || got === 'OBS_MEDIA_STATE_ENDED'
    if (got !== state && !(state === 'OBS_MEDIA_STATE_STOPPED' && stopped)) {
      mismatches.push(`${name}: ${got}, expected ${state}`)
    }
  }
  return mismatches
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

async function main() {
  const address = process.env.OBS_HUB_WS_ADDRESS
  if (!address) {
    console.log('FAIL  configuration  — OBS_HUB_WS_ADDRESS is required (see README.md)')
    process.exit(2)
  }

  const checks = []
  const check = (name, ok, detail = '') => {
    checks.push(ok)
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
    return ok
  }

  const config = {
    obs_hub_ws_address: address,
    obs_hub_ws_password: process.env.OBS_HUB_WS_PASSWORD,
    tt_transition_direction: 'none',
    transition_advance_enabled: false
  }
  const nconf = { get: (key) => config[key] }

  const manager = new ObsManager(nconf, null)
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
    check('connected over obs-websocket', connected,
      `${address}, program "${manager.programSceneName}", preview "${manager.previewSceneName}"`)
    if (!connected) return

    await manager.obs.reidentify({
      eventSubscriptions: EventSubscription.All | EventSubscription.InputVolumeMeters
    })

    const studio = await manager.obs.call('GetStudioModeEnabled')
    if (!check('OBS is in Studio Mode', studio.studioModeEnabled === true)) return

    const programSource = manager.programSources[0]
    const previewSource = manager.previewSources[0]
    const names = [...new Set([programSource.sourceName, previewSource.sourceName])]
    levels = await snapshotLevels(manager.obs, names)
    media = await snapshotMedia(manager.obs, names)

    // The pass value asks for a program source that is audible, which needs its media playing and a fader
    // above the floor. Both are restored below.
    await ensurePlaying(manager, press, programSource.sourceName)
    const programVolume = await manager.obs.call('GetInputVolume', { inputName: programSource.sourceName })
    if (programVolume.inputVolumeMul === 0) {
      await manager.obs.call('SetInputVolume', { inputName: programSource.sourceName, inputVolumeDb: CHECK_PROGRAM_DB })
      await sleep(SETTLE_MS)
    }

    let peaks = await meterWindow(manager.obs, METER_WINDOW_MS)
    const programHeard = (peaks.get(programSource.sourceName) ?? 0) > LEVEL_MUL
    const masterHeard = (peaks.get(MASTER_INPUT) ?? 0) > LEVEL_MUL
    check('program source is audible', programHeard,
      `${programSource.sourceName}: ${dbLabel(peaks.get(programSource.sourceName) ?? 0)}`)
    check(`${MASTER_INPUT} reads a level`, masterHeard,
      `${MASTER_INPUT}: ${dbLabel(peaks.get(MASTER_INPUT) ?? 0)}`)
    if (!programHeard || !masterHeard) return

    // A full transition takes the crossfade plus the visual delay.
    const settleMs = (manager.transitionCrossfadeDurationSecs + manager.transitionVisualDelaySecs) * 1000 + SETTLE_MS

    await setTarget(CHECK_TARGET_DB)
    await press('transition')
    await sleep(settleMs)
    const swapped = await waitFor(
      () => manager.programSources[0]?.sourceName === previewSource.sourceName
        && manager.previewSources[0]?.sourceName === programSource.sourceName,
      SCENE_TIMEOUT_MS
    )
    check('full transition swapped program and preview', swapped,
      `program "${manager.programSceneName}", preview "${manager.previewSceneName}"`)

    const outgoingVolume = await manager.obs.call('GetInputVolume', { inputName: programSource.sourceName })
    check('outgoing source fader is -inf', outgoingVolume.inputVolumeDb <= SILENT_DB,
      `${programSource.sourceName}: ${outgoingVolume.inputVolumeDb} dB, mul ${outgoingVolume.inputVolumeMul}`)

    const outgoingMute = await manager.obs.call('GetInputMute', { inputName: programSource.sourceName })
    check('outgoing OBS mute is off', outgoingMute.inputMuted === false,
      `${programSource.sourceName}: inputMuted ${outgoingMute.inputMuted}`)

    await ensurePlaying(manager, press, previewSource.sourceName)
    const mediaInputs = (await manager.obs.call('GetInputList')).inputs
      .filter((input) => input.inputKind === 'ffmpeg_source')
      .map((input) => input.inputName)
      .filter((name) => name !== previewSource.sourceName && name !== MASTER_INPUT)
    peaks = await meterWindow(manager.obs, METER_WINDOW_MS)
    const newProgramHeard = (peaks.get(previewSource.sourceName) ?? 0) > LEVEL_MUL
    const talking = mediaInputs.filter((name) => (peaks.get(name) ?? 0) > LEVEL_MUL)
    check('new program source is heard', newProgramHeard,
      `${previewSource.sourceName}: ${dbLabel(peaks.get(previewSource.sourceName) ?? 0)}`)
    check(`${MASTER_INPUT} carries only the new program source`, talking.length === 0,
      talking.length > 0
        ? `also metered: ${talking.map((name) => `${name} ${dbLabel(peaks.get(name))}`).join(', ')}`
        : `${mediaInputs.length} other media sources silent`)

    await manager.obs.call('SetInputVolume', { inputName: previewSource.sourceName, inputVolumeMul: 0 })
    await sleep(SETTLE_MS)
    peaks = await meterWindow(manager.obs, METER_WINDOW_MS)
    check(`silenced ${previewSource.sourceName} ⇒ ${MASTER_INPUT} is -inf`,
      (peaks.get(MASTER_INPUT) ?? 0) <= LEVEL_MUL,
      `${MASTER_INPUT}: ${dbLabel(peaks.get(MASTER_INPUT) ?? 0)}`)

    // Swap the original scenes back, so the fader restore does not leave the program on a silent source.
    await setTarget(CHECK_TARGET_DB)
    await press('transition')
    await sleep(settleMs)
    const back = await waitFor(
      () => manager.programSources[0]?.sourceName === programSource.sourceName
        && manager.previewSources[0]?.sourceName === previewSource.sourceName,
      SCENE_TIMEOUT_MS
    )
    check('transitioned back to the original scenes', back,
      `program "${manager.programSceneName}", preview "${manager.previewSceneName}"`)
  } catch (err) {
    check('check ran without an exception', false, err?.message ?? String(err))
  } finally {
    if (levels) {
      try {
        await restoreLevels(manager.obs, levels)
        const current = await snapshotLevels(manager.obs, [...levels.keys()])
        const mismatches = levelMismatches(levels, current)
        check('faders and mutes restored', mismatches.length === 0, mismatches.join('; '))
      } catch (err) {
        check('faders and mutes restored', false, err?.message ?? String(err))
      }
    }
    if (media) {
      try {
        const mismatches = await restoreMedia(manager.obs, media)
        check('media playback restored', mismatches.length === 0, mismatches.join('; '))
      } catch (err) {
        check('media playback restored', false, err?.message ?? String(err))
      }
    }

    const failed = checks.filter((ok) => !ok).length
    console.log(`RESULT: ${failed === 0 ? 'PASS' : 'FAIL'} (${checks.length - failed}/${checks.length} steps)`)
    process.exitCode = failed === 0 ? 0 : 1
    // Flush the output when stdout is a pipe, then leave the timers behind.
    process.stdout.write('', () => process.exit(process.exitCode))
    setTimeout(() => process.exit(process.exitCode), 5000).unref()
  }
}

module.exports = { snapshotLevels, restoreLevels, levelMismatches }

if (require.main === module) {
  main()
}

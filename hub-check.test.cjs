// The restore path of hub-check.cjs, against a stub that keeps the level state in memory.
const test = require('node:test')
const assert = require('node:assert')
const { snapshotLevels, restoreLevels, levelMismatches, restoreSceneItems, meterWindow, envNumber, isLevel, restoreState, main } = require('./hub-check.cjs')

function fakeObs(initial) {
  const state = new Map(Object.entries(initial).map(([name, level]) => [name, { ...level }]))
  const calls = []
  return {
    calls,
    state,
    async call(name, args) {
      calls.push({ name, ...args })
      switch (name) {
        case 'GetInputVolume': {
          const level = state.get(args.inputName)
          return { inputVolumeMul: level.mul, inputVolumeDb: level.db }
        }
        case 'GetInputMute':
          return { inputMuted: state.get(args.inputName).muted }
        case 'SetInputVolume': {
          const level = state.get(args.inputName)
          if ('inputVolumeMul' in args) {
            level.mul = args.inputVolumeMul
            level.db = args.inputVolumeMul === 0 ? -100 : 20 * Math.log10(args.inputVolumeMul)
          } else {
            level.db = args.inputVolumeDb
            level.mul = 10 ** (args.inputVolumeDb / 20)
          }
          return {}
        }
        case 'SetInputMute':
          state.get(args.inputName).muted = args.inputMuted
          return {}
        default:
          throw new Error(`unexpected call ${name}`)
      }
    }
  }
}

// A raw obs-websocket client that keeps the state a restore must put back. Used by the main() exit tests.
function stateClient({
  scenes = { program: 'Scene A', preview: 'Scene B' },
  items = [],
  audio = {},
  media = {},
  ignoreSetSceneItem = null
} = {}) {
  const { EventEmitter } = require('node:events')
  const state = {
    scenes: { ...scenes },
    items: items.map((item) => ({ ...item })),
    audio: Object.fromEntries(Object.entries(audio).map(([name, level]) => [name, { ...level }])),
    media: { ...media }
  }
  const calls = []
  const client = new EventEmitter()
  client.state = state
  client.calls = calls
  client.connects = 0
  client.connect = async () => { client.connects++; return {} }
  client.disconnect = async () => {}
  client.call = async (name, args = {}) => {
    calls.push({ name, ...args })
    switch (name) {
      case 'GetCurrentProgramScene':
        return { currentProgramSceneName: state.scenes.program }
      case 'GetCurrentPreviewScene':
        return { currentPreviewSceneName: state.scenes.preview }
      case 'SetCurrentProgramScene':
        state.scenes.program = args.sceneName
        return {}
      case 'SetCurrentPreviewScene':
        state.scenes.preview = args.sceneName
        return {}
      case 'TriggerStudioModeTransition': {
        const program = state.scenes.program
        state.scenes.program = state.scenes.preview
        state.scenes.preview = program
        return {}
      }
      case 'GetSceneItemList':
        return { sceneItems: state.items.map((item) => ({ ...item })) }
      case 'SetSceneItemEnabled': {
        if (ignoreSetSceneItem === args.sceneItemId) return {}
        const item = state.items.find((entry) => entry.sceneItemId === args.sceneItemId)
        if (!item) throw new Error(`scene item ${args.sceneItemId} not found`)
        item.sceneItemEnabled = args.sceneItemEnabled
        return {}
      }
      case 'GetInputVolume': {
        const level = state.audio[args.inputName]
        if (!level) throw new Error(`input ${args.inputName} not found`)
        return { inputVolumeDb: level.volumeDb, inputVolumeMul: level.volumeMul }
      }
      case 'GetInputMute': {
        const level = state.audio[args.inputName]
        if (!level) throw new Error(`input ${args.inputName} not found`)
        return { inputMuted: level.muted }
      }
      case 'SetInputVolume': {
        const level = state.audio[args.inputName]
        if (!level) throw new Error(`input ${args.inputName} not found`)
        if ('inputVolumeMul' in args) {
          level.volumeMul = args.inputVolumeMul
          level.volumeDb = args.inputVolumeMul === 0 ? -100 : 20 * Math.log10(args.inputVolumeMul)
        } else {
          level.volumeDb = args.inputVolumeDb
          level.volumeMul = args.inputVolumeDb <= -100 ? 0 : 10 ** (args.inputVolumeDb / 20)
        }
        return {}
      }
      case 'SetInputMute':
        state.audio[args.inputName].muted = args.inputMuted
        return {}
      case 'GetMediaInputStatus': {
        const mediaState = state.media[args.inputName]
        if (mediaState === undefined) throw new Error(`input ${args.inputName} is not media`)
        return { mediaState }
      }
      case 'TriggerMediaInputAction':
        state.media[args.inputName] = args.mediaAction === 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY'
          ? 'OBS_MEDIA_STATE_PLAYING'
          : 'OBS_MEDIA_STATE_PAUSED'
        return {}
      default:
        throw new Error(`unexpected call ${name}`)
    }
  }
  return client
}

function checkClient(options = {}) {
  return stateClient({
    scenes: { program: 'Scene A', preview: 'Scene B' },
    items: [
      { sceneItemId: 1, sourceName: 'REC 1', sceneItemEnabled: true },
      { sceneItemId: 2, sourceName: 'REC 2', sceneItemEnabled: true },
      { sceneItemId: 3, sourceName: 'REC 3', sceneItemEnabled: false }
    ],
    audio: {
      'REC 1': { volumeDb: -10, volumeMul: 10 ** (-10 / 20), muted: false },
      'REC 2': { volumeDb: -30, volumeMul: 10 ** (-30 / 20), muted: true }
    },
    media: {
      'REC 1': 'OBS_MEDIA_STATE_PLAYING',
      'REC 2': 'OBS_MEDIA_STATE_PLAYING'
    },
    ...options
  })
}

// The manager side of check 1: same audio and scene state as the raw client, with OBS calls delegated to it.
function checkManager(client, { failAt = null, onMeterWindow = null, meterEmit = true } = {}) {
  const { EventEmitter } = require('node:events')
  const manager = {
    isConnected: true,
    programSceneName: client.state.scenes.program,
    previewSceneName: client.state.scenes.preview,
    programSources: [{ sourceName: 'REC 1', status: 'REC 1', dB: -10 }],
    previewSources: [{ sourceName: 'REC 2', status: 'REC 2', dB: -30 }],
    transitionTargetDB: -12.5,
    transitionCrossfadeDurationSecs: 0,
    transitionVisualDelaySecs: 0,
    blurOn: false,
    blurSource: 'auto',
    muteOn: false,
    muteSource: 'auto',
    timetableStatus: null,
    closed: false,
    close() { manager.closed = true },
    async prevPreviewScene() {},
    async nextPreviewScene() {},
    async playPauseProgramSource() { return {} },
    async playPausePreviewSource() { return {} },
    obs: null
  }
  const obs = new EventEmitter()
  obs.reidentify = async () => {}
  obs.call = async (name, args = {}) => {
    if (failAt === name) throw new Error('boom')
    if (name === 'GetStudioModeEnabled') return { studioModeEnabled: true }
    if (name === 'GetInputList') {
      return {
        inputs: [
          { inputName: 'REC 1', inputKind: 'ffmpeg_source' },
          { inputName: 'REC 2', inputKind: 'ffmpeg_source' },
          { inputName: 'Master', inputKind: 'wasapi_output_capture' }
        ]
      }
    }
    if (name === 'TriggerStudioModeTransition') return manager.transition()
    return client.call(name, args)
  }
  const baseOn = obs.on.bind(obs)
  obs.on = (event, listener) => {
    const result = baseOn(event, listener)
    if (event === 'InputVolumeMeters') {
      onMeterWindow?.()
      if (meterEmit) {
        setTimeout(() => {
          const mediaPeak = (name) => client.state.audio[name].volumeDb > -70 ? 0.5 : 0
          const masterPeak = Math.max(mediaPeak('REC 1'), mediaPeak('REC 2'))
          obs.emit('InputVolumeMeters', {
            inputs: [
              { inputName: 'REC 1', inputLevelsMul: [[0, mediaPeak('REC 1'), mediaPeak('REC 1')]] },
              { inputName: 'REC 2', inputLevelsMul: [[0, mediaPeak('REC 2'), mediaPeak('REC 2')]] },
              { inputName: 'Master', inputLevelsMul: [[0, masterPeak, masterPeak]] }
            ]
          })
        }, 5)
      }
    }
    return result
  }
  manager.obs = obs
  manager.transition = async () => {
    if (failAt === 'transition') throw new Error('boom')
    const oldProgram = manager.programSources[0].sourceName
    const newProgram = manager.previewSources[0].sourceName
    ;[manager.programSources, manager.previewSources] = [manager.previewSources, manager.programSources]
    ;[manager.programSceneName, manager.previewSceneName] = [manager.previewSceneName, manager.programSceneName]
    client.state.scenes.program = manager.programSceneName
    client.state.scenes.preview = manager.previewSceneName
    client.state.audio[oldProgram].volumeMul = 0
    client.state.audio[oldProgram].volumeDb = -100
    const target = manager.transitionTargetDB
    client.state.audio[newProgram].volumeDb = target
    client.state.audio[newProgram].volumeMul = 10 ** (target / 20)
    client.state.audio[newProgram].muted = false
    return {}
  }
  return manager
}

function mutateRtmpAllOnConnect(client) {
  for (const item of client.state.items) item.sceneItemEnabled = !item.sceneItemEnabled
}

async function runMain(options) {
  const lines = []
  const log = console.log
  let exitCode
  console.log = (...args) => lines.push(args.join(' '))
  try {
    await main({
      env: { OBS_HUB_WS_ADDRESS: 'ws://stub:4455' },
      exit: (code) => { exitCode = code },
      ...options
    })
  } finally {
    console.log = log
  }
  for (let i = 0; i < 100 && exitCode === undefined; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  return { lines, exitCode }
}

test('restore puts a -inf fader back with inputVolumeMul, not a -100 dB write', async () => {
  const obs = fakeObs({
    'REC 1': { mul: 0.316, db: -10, muted: false },
    'REC 2': { mul: 0, db: -100, muted: true }
  })
  const before = await snapshotLevels(obs, ['REC 1', 'REC 2'])

  // What the check does: silence the old program, unmute it, silence the new one.
  await obs.call('SetInputVolume', { inputName: 'REC 1', inputVolumeMul: 0 })
  await obs.call('SetInputMute', { inputName: 'REC 1', inputMuted: true })
  await obs.call('SetInputVolume', { inputName: 'REC 2', inputVolumeMul: 0 })
  obs.calls.length = 0

  await restoreLevels(obs, before)

  assert.deepStrictEqual(obs.calls, [
    { name: 'SetInputVolume', inputName: 'REC 1', inputVolumeDb: -10 },
    { name: 'SetInputMute', inputName: 'REC 1', inputMuted: false },
    { name: 'SetInputVolume', inputName: 'REC 2', inputVolumeMul: 0 },
    { name: 'SetInputMute', inputName: 'REC 2', inputMuted: true }
  ])
  assert.strictEqual(obs.state.get('REC 2').mul, 0)
  assert.deepStrictEqual(levelMismatches(before, await snapshotLevels(obs, ['REC 1', 'REC 2'])), [])
})

test('a restore OBS did not take is reported, not passed', async () => {
  const obs = fakeObs({ 'REC 1': { mul: 0, db: -100, muted: false } })
  const before = await snapshotLevels(obs, ['REC 1'])
  const realCall = obs.call
  obs.call = async (name, args) => {
    if (name === 'SetInputVolume') {
      // Simulates a -100 dB write: not -inf, so the source still reaches Master.
      obs.state.get(args.inputName).mul = 1e-5
      obs.state.get(args.inputName).db = -100
      return {}
    }
    return realCall(name, args)
  }

  await restoreLevels(obs, before)
  const mismatches = levelMismatches(before, await snapshotLevels(obs, ['REC 1']))
  assert.strictEqual(mismatches.length, 1)
  assert.match(mismatches[0], /REC 1: fader -100 dB \/ mul 0\.00001, expected -100 dB \/ mul 0/)
})

test('one source that fails to restore does not skip the others', async () => {
  const obs = fakeObs({
    'REC 1': { mul: 0.316, db: -10, muted: false },
    'REC 2': { mul: 0, db: -100, muted: true }
  })
  const before = await snapshotLevels(obs, ['REC 1', 'REC 2'])
  const realCall = obs.call
  obs.call = async (name, args) => {
    if (name === 'SetInputVolume' && args.inputName === 'REC 1') throw new Error('OBS refused')
    return realCall(name, args)
  }

  const failures = await restoreLevels(obs, before)

  assert.strictEqual(failures.length, 1)
  assert.match(failures[0], /REC 1: OBS refused/)
  assert.strictEqual(obs.state.get('REC 2').mul, 0)
  assert.strictEqual(obs.state.get('REC 2').muted, true)
})

test('one scene item that fails to restore does not skip the others', async () => {
  const calls = []
  const obs = {
    async call(name, args) {
      calls.push({ name, ...args })
      if (name === 'SetSceneItemEnabled' && args.sceneItemId === 1) throw new Error('OBS refused')
      return {}
    }
  }
  const items = [
    { sceneItemId: 1, sceneItemEnabled: true },
    { sceneItemId: 2, sceneItemEnabled: false }
  ]

  const failures = await restoreSceneItems(obs, 'RTMP All', items)

  assert.strictEqual(failures.length, 1)
  assert.match(failures[0], /RTMP All item 1: OBS refused/)
  assert.deepStrictEqual(calls.at(-1), { name: 'SetSceneItemEnabled', sceneName: 'RTMP All', sceneItemId: 2, sceneItemEnabled: false })
})

test('meters read the post-fader peak, not the pre-fader inputPeak', async () => {
  const { EventEmitter } = require('node:events')
  const obs = new EventEmitter()
  setTimeout(() => obs.emit('InputVolumeMeters', {
    inputs: [
      { inputName: 'REC 2', inputLevelsMul: [[0, 0, 0.5], [0, 0, 0.5]] },
      { inputName: 'Master', inputLevelsMul: [[0, 0.002, 0.5], [0, 0.002, 0.5]] }
    ]
  }), 5)

  const peaks = await meterWindow(obs, 50)

  assert.strictEqual(peaks.get('REC 2'), 0)
  assert.strictEqual(peaks.get('Master'), 0.002)
})

test('an empty HUB_CHECK_TARGET_DB is not set, and is never 0 dB', () => {
  assert.strictEqual(envNumber('', -12.5), -12.5)
  assert.strictEqual(envNumber(undefined, -12.5), -12.5)
  assert.strictEqual(envNumber('  ', -12.5), -12.5)
  assert.strictEqual(envNumber('nope', -12.5), -12.5)
  assert.strictEqual(envNumber('0', -12.5), 0)
  assert.strictEqual(envNumber('-20', -12.5), -20)
})

test('a -62 dBFS leak counts as a level, so the -inf step fails on it', () => {
  assert.strictEqual(isLevel(10 ** (-62 / 20)), true)
  assert.strictEqual(isLevel(10 ** (-69.9 / 20)), true)
  assert.strictEqual(isLevel(10 ** (-70.1 / 20)), false)
})

test('after a throw between the two transitions the scenes are swapped back and the RTMP All items restored', async () => {
  const client = stateClient({
    scenes: { program: 'Scene B', preview: 'Scene A' },
    items: [
      { sceneItemId: 10, sourceName: 'REC 1', sceneItemEnabled: true },
      { sceneItemId: 11, sourceName: 'REC 2', sceneItemEnabled: false }
    ],
    audio: {
      'REC 1': { volumeDb: -10, volumeMul: 10 ** (-10 / 20), muted: false },
      'REC 2': { volumeDb: -30, volumeMul: 10 ** (-30 / 20), muted: true }
    }
  })
  const levels = new Map([
    ['REC 1', { volumeMul: 10 ** (-10 / 20), volumeDb: -10, muted: false }],
    ['REC 2', { volumeMul: 10 ** (-30 / 20), volumeDb: -30, muted: true }]
  ])
  const sceneItems = [
    { sceneItemId: 10, sourceName: 'REC 1', sceneItemEnabled: false },
    { sceneItemId: 11, sourceName: 'REC 2', sceneItemEnabled: true }
  ]
  // What the check leaves behind when it throws after the first transition: the old program at -inf,
  // the new one at the target and unmuted.
  client.state.audio['REC 1'].volumeMul = 0
  client.state.audio['REC 1'].volumeDb = -100
  client.state.audio['REC 2'].volumeDb = -12.5
  client.state.audio['REC 2'].volumeMul = 10 ** (-12.5 / 20)
  client.state.audio['REC 2'].muted = false
  client.calls.length = 0

  const steps = await restoreState({
    scenes: { program: 'Scene A', preview: 'Scene B' },
    levels,
    media: null,
    sceneItems,
    client
  })

  assert.deepStrictEqual(steps.map((step) => step.ok), [true, true, true], JSON.stringify(steps))
  assert.deepStrictEqual(steps.map((step) => step.name), [
    'original program and preview scenes restored',
    'faders and OBS mute restored',
    'RTMP All scene items restored'
  ])
  assert.deepStrictEqual(client.state.scenes, { program: 'Scene A', preview: 'Scene B' })
  assert.deepStrictEqual(client.state.items.map(({ sceneItemId, sceneItemEnabled }) => ({ sceneItemId, sceneItemEnabled })), [
    { sceneItemId: 10, sceneItemEnabled: false },
    { sceneItemId: 11, sceneItemEnabled: true }
  ])
  assert.ok(Math.abs(client.state.audio['REC 1'].volumeDb - -10) < 0.05)
  assert.strictEqual(client.state.audio['REC 1'].muted, false)
  assert.ok(Math.abs(client.state.audio['REC 2'].volumeDb - -30) < 0.05)
  assert.strictEqual(client.state.audio['REC 2'].muted, true)
})

test('main() calls restoreState with its snapshots after a step throws, and exits 1', async () => {
  const obs = fakeObs({
    'REC 1': { mul: 0, db: -100, muted: false },
    'REC 2': { mul: 10 ** (-30 / 20), db: -30, muted: false }
  })
  const manager = {
    isConnected: true,
    programSceneName: 'Scene A',
    previewSceneName: 'Scene B',
    programSources: [{ sourceName: 'REC 1', dB: -100 }],
    previewSources: [{ sourceName: 'REC 2', dB: -30 }],
    transitionTargetDB: -12.5,
    transitionCrossfadeDurationSecs: 0.1,
    transitionVisualDelaySecs: 0,
    obs: {
      reidentify: async () => {},
      async call(name, args) {
        if (name === 'GetStudioModeEnabled') return { studioModeEnabled: true }
        if (name === 'GetMediaInputStatus') throw new Error('not a media input')
        if (name === 'SetInputVolume') throw new Error('boom')
        return obs.call(name, args)
      }
    }
  }
  const client = {
    async connect() {},
    async call(name) {
      if (name === 'GetSceneItemList') return { sceneItems: [{ sceneItemId: 10, sceneItemEnabled: true }] }
      return {}
    },
    async disconnect() {}
  }
  const restores = []
  const lines = []
  const log = console.log
  console.log = (line) => lines.push(line)
  let exitCode
  try {
    await main({
      env: { OBS_HUB_WS_ADDRESS: 'ws://stub:4455' },
      client,
      createManager: () => manager,
      restore: async (args) => { restores.push(args); return [{ name: 'faders and mutes restored', ok: true, detail: '' }] },
      exit: (code) => { exitCode = code }
    })
  } finally {
    console.log = log
  }
  for (let i = 0; i < 50 && exitCode === undefined; i++) await new Promise((r) => setTimeout(r, 10))
  assert.strictEqual(restores.length, 1)
  assert.strictEqual(restores[0].manager, manager)
  assert.deepStrictEqual([...restores[0].levels.keys()].sort(), ['REC 1', 'REC 2'])
  assert.strictEqual(restores[0].originals.programSource, 'REC 1')
  assert.deepStrictEqual(restores[0].sceneItems, [{ sceneItemId: 10, sceneItemEnabled: true }])
  assert.strictEqual(restores[0].client, client)
  assert.ok(lines.some((line) => /FAIL  check ran without an exception  — boom/.test(line)), lines.join('\n'))
  assert.ok(lines.some((line) => /PASS  faders and mutes restored/.test(line)))
  assert.strictEqual(exitCode, 1)
})

test('#17 main() refuses when program and preview are the same scene, before it writes anything', async () => {
  const managerCalls = []
  const manager = {
    isConnected: true,
    programSceneName: 'Scene A',
    previewSceneName: 'Scene A',
    programSources: [{ sourceName: 'REC 1', dB: -10 }],
    previewSources: [{ sourceName: 'REC 1', dB: -10 }],
    transitionTargetDB: -12.5,
    transitionCrossfadeDurationSecs: 0.1,
    transitionVisualDelaySecs: 0,
    obs: {
      reidentify: async () => {},
      async call(name, args) {
        managerCalls.push({ name, ...args })
        if (name === 'GetStudioModeEnabled') return { studioModeEnabled: true }
        throw new Error(`unexpected call ${name}`)
      }
    }
  }
  const client = {
    async connect() {},
    async call(name) {
      if (name === 'GetSceneItemList') return { sceneItems: [] }
      return {}
    },
    async disconnect() {}
  }
  const restores = []
  const lines = []
  const log = console.log
  console.log = (line) => lines.push(line)
  let exitCode
  try {
    await main({
      env: { OBS_HUB_WS_ADDRESS: 'ws://stub:4455' },
      client,
      createManager: () => manager,
      restore: async (args) => { restores.push(args); return [] },
      exit: (code) => { exitCode = code }
    })
  } finally {
    console.log = log
  }
  for (let i = 0; i < 50 && exitCode === undefined; i++) await new Promise((r) => setTimeout(r, 10))
  const refusal = lines.find((line) => /^FAIL  precondition/.test(line))
  assert.ok(refusal, lines.join('\n'))
  assert.match(refusal, /"Scene A"/)
  assert.match(refusal, /preview scene with a different media source/)
  assert.strictEqual(exitCode, 1)
  // No write to OBS: only reads, and nothing the check would restore was ever recorded.
  assert.deepStrictEqual(managerCalls.map((c) => c.name), ['GetStudioModeEnabled'])
  assert.strictEqual(restores.length, 1)
  assert.strictEqual(restores[0].originals, null)
  assert.strictEqual(restores[0].levels, null)
  assert.strictEqual(restores[0].media, null)
  assert.ok(!lines.some((line) => /^PASS  (full transition|outgoing)/.test(line)))
})

test('check 1 restores RTMP All items, faders and scenes at normal end', async () => {
  const client = checkClient()
  const initialItems = client.state.items.map((item) => ({ ...item }))
  const manager = checkManager(client)
  const { lines, exitCode } = await runMain({
    client,
    createManager: () => { mutateRtmpAllOnConnect(client); return manager },
    meterWindowMs: 30,
    settleWaitMs: 5,
    mediaRestoreWaitMs: 5
  })
  assert.strictEqual(exitCode, 0, lines.join('\n'))
  assert.ok(lines.some((line) => /^PASS  original program and preview scenes restored/.test(line)), lines.join('\n'))
  assert.ok(lines.some((line) => /^PASS  faders and OBS mute restored/.test(line)), lines.join('\n'))
  assert.ok(lines.some((line) => /^PASS  RTMP All scene items restored/.test(line)), lines.join('\n'))
  assert.ok(lines.some((line) => /^RESULT: PASS/.test(line)), lines.join('\n'))
  assert.deepStrictEqual(client.state.items, initialItems)
  assert.deepStrictEqual(client.state.scenes, { program: 'Scene A', preview: 'Scene B' })
  assert.ok(Math.abs(client.state.audio['REC 1'].volumeDb - -10) < 0.05)
  assert.strictEqual(client.state.audio['REC 1'].muted, false)
  assert.ok(Math.abs(client.state.audio['REC 2'].volumeDb - -30) < 0.05)
  assert.strictEqual(client.state.audio['REC 2'].muted, true)
  assert.strictEqual(manager.closed, true)
})

test('check 1 restores after a step fails', async () => {
  const client = checkClient()
  const initialItems = client.state.items.map((item) => ({ ...item }))
  const manager = checkManager(client, { failAt: 'GetInputList' })
  const { lines, exitCode } = await runMain({
    client,
    createManager: () => { mutateRtmpAllOnConnect(client); return manager },
    meterWindowMs: 30,
    settleWaitMs: 5,
    mediaRestoreWaitMs: 5
  })
  assert.strictEqual(exitCode, 1, lines.join('\n'))
  assert.ok(lines.some((line) => /^FAIL  check ran without an exception  — boom/.test(line)), lines.join('\n'))
  assert.ok(lines.some((line) => /^PASS  RTMP All scene items restored/.test(line)), lines.join('\n'))
  assert.deepStrictEqual(client.state.items, initialItems)
  assert.deepStrictEqual(client.state.scenes, { program: 'Scene A', preview: 'Scene B' })
  assert.ok(Math.abs(client.state.audio['REC 1'].volumeDb - -10) < 0.05)
  assert.ok(Math.abs(client.state.audio['REC 2'].volumeDb - -30) < 0.05)
  assert.strictEqual(client.state.audio['REC 2'].muted, true)
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  test(`check 1 stops and restores on ${sig}`, async () => {
    const client = checkClient()
    const initialItems = client.state.items.map((item) => ({ ...item }))
    let meterStarted
    const started = new Promise((resolve) => { meterStarted = resolve })
    const manager = checkManager(client, { onMeterWindow: meterStarted, meterEmit: false })
    const listenersBefore = process.listenerCount(sig)
    const run = runMain({
      client,
      createManager: () => { mutateRtmpAllOnConnect(client); return manager },
      meterWindowMs: 2000,
      settleWaitMs: 5,
      mediaRestoreWaitMs: 5
    })
    await started
    process.emit(sig)
    const { lines, exitCode } = await run
    assert.strictEqual(exitCode, 1, lines.join('\n'))
    assert.ok(lines.some((line) => line.includes(`${sig}: stopping and restoring OBS, please wait`)), lines.join('\n'))
    assert.ok(lines.some((line) => /^FAIL  check ran without an exception  — interrupted/.test(line)), lines.join('\n'))
    assert.ok(lines.some((line) => /^PASS  RTMP All scene items restored/.test(line)), lines.join('\n'))
    assert.deepStrictEqual(client.state.items, initialItems)
    assert.deepStrictEqual(client.state.scenes, { program: 'Scene A', preview: 'Scene B' })
    assert.strictEqual(process.listenerCount(sig), listenersBefore)
  })
}

test('check 1 reconnects once and restores after a lost connection', async () => {
  const client = checkClient()
  const initialItems = client.state.items.map((item) => ({ ...item }))
  let meterStarted
  const started = new Promise((resolve) => { meterStarted = resolve })
  const manager = checkManager(client, { onMeterWindow: meterStarted, meterEmit: false })
  const run = runMain({
    client,
    createManager: () => { mutateRtmpAllOnConnect(client); return manager },
    meterWindowMs: 2000,
    settleWaitMs: 5,
    mediaRestoreWaitMs: 5
  })
  await started
  client.emit('ConnectionClosed')
  const { lines, exitCode } = await run
  assert.strictEqual(exitCode, 1, lines.join('\n'))
  assert.strictEqual(client.connects, 2)
  assert.ok(lines.some((line) => /^FAIL  check ran without an exception  — connection lost/.test(line)), lines.join('\n'))
  assert.ok(lines.some((line) => /^PASS  RTMP All scene items restored/.test(line)), lines.join('\n'))
  assert.deepStrictEqual(client.state.items, initialItems)
  assert.deepStrictEqual(client.state.scenes, { program: 'Scene A', preview: 'Scene B' })
  assert.ok(Math.abs(client.state.audio['REC 1'].volumeDb - -10) < 0.05)
  assert.strictEqual(client.state.audio['REC 2'].muted, true)
})

test('check 1 fails and names RTMP All items the restore did not take', async () => {
  const client = checkClient({ ignoreSetSceneItem: 3 })
  const manager = checkManager(client)
  const { lines, exitCode } = await runMain({
    client,
    createManager: () => { mutateRtmpAllOnConnect(client); return manager },
    meterWindowMs: 30,
    settleWaitMs: 5,
    mediaRestoreWaitMs: 5
  })
  assert.strictEqual(exitCode, 1, lines.join('\n'))
  const failed = lines.find((line) => /^FAIL  RTMP All scene items restored/.test(line))
  assert.ok(failed, lines.join('\n'))
  assert.match(failed, /RTMP All item "REC 3" is enabled, expected disabled/)
  const left = lines.find((line) => /^FAIL  still changed in OBS/.test(line))
  assert.ok(left, lines.join('\n'))
  assert.match(left, /RTMP All item "REC 3"/)
  assert.strictEqual(client.state.items.find((item) => item.sceneItemId === 3).sceneItemEnabled, true)
})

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
  // The levels as the hub has them before the check touches anything.
  const obs = fakeObs({
    'REC 1': { mul: 10 ** (-10 / 20), db: -10, muted: false },
    'REC 2': { mul: 10 ** (-30 / 20), db: -30, muted: true }
  })
  const originals = {
    programScene: 'Scene A', previewScene: 'Scene B',
    programSource: 'REC 1', previewSource: 'REC 2'
  }
  const levels = await snapshotLevels(obs, ['REC 1', 'REC 2'])
  // Then what the check leaves behind when it throws after the first transition: the old program at
  // -inf, the new one at the target and unmuted.
  await obs.call('SetInputVolume', { inputName: 'REC 1', inputVolumeMul: 0 })
  await obs.call('SetInputVolume', { inputName: 'REC 2', inputVolumeDb: -12.5 })
  await obs.call('SetInputMute', { inputName: 'REC 2', inputMuted: false })
  obs.calls.length = 0
  const manager = {
    programSceneName: 'Scene B',
    previewSceneName: 'Scene A',
    programSources: [{ sourceName: 'REC 2' }],
    previewSources: [{ sourceName: 'REC 1' }],
    obs: {
      state: obs.state,
      async call(name, args) {
        obs.calls.push({ name, ...args })
        if (name !== 'TriggerStudioModeTransition') return obs.call(name, args)
        const programSceneName = this.manager.programSceneName
        this.manager.programSceneName = this.manager.previewSceneName
        this.manager.previewSceneName = programSceneName
        const programSources = this.manager.programSources
        this.manager.programSources = this.manager.previewSources
        this.manager.previewSources = programSources
        return {}
      }
    }
  }
  manager.obs.manager = manager

  const client = {
    calls: [],
    async call(name, args) {
      client.calls.push({ name, ...args })
      return {}
    }
  }
  const sceneItems = [
    { sceneItemId: 10, sceneItemEnabled: false },
    { sceneItemId: 11, sceneItemEnabled: true }
  ]

  const steps = await restoreState({ manager, originals, levels, media: null, sceneItems, client })

  assert.deepStrictEqual(steps.map((step) => step.ok), [true, true, true])
  assert.deepStrictEqual(steps.map((step) => step.name), [
    'original program and preview scenes restored',
    'faders and mutes restored',
    '"RTMP All" scene items restored'
  ])
  assert.strictEqual(manager.programSceneName, 'Scene A')
  assert.strictEqual(manager.previewSceneName, 'Scene B')
  assert.deepStrictEqual(client.calls, [
    { name: 'SetSceneItemEnabled', sceneName: 'RTMP All', sceneItemId: 10, sceneItemEnabled: false },
    { name: 'SetSceneItemEnabled', sceneName: 'RTMP All', sceneItemId: 11, sceneItemEnabled: true }
  ])
  assert.ok(Math.abs(manager.obs.state.get('REC 1').db - -10) < 0.05)
  assert.strictEqual(manager.obs.state.get('REC 1').muted, false)
  assert.ok(Math.abs(manager.obs.state.get('REC 2').db - -30) < 0.05)
  assert.strictEqual(manager.obs.state.get('REC 2').muted, true)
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

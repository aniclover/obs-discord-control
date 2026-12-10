// The restore path of hub-check.cjs, against a stub that keeps the level state in memory.
const test = require('node:test')
const assert = require('node:assert')
const { snapshotLevels, restoreLevels, levelMismatches } = require('./hub-check.cjs')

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

// #6: a second transition press during a running fade. #7: program nudges at the -inf floor.
const test = require('node:test')
const assert = require('node:assert')
const { ObsManager } = require('./obs.cjs')

function manager(program, preview, { latencyMs = 0 } = {}) {
  const m = new ObsManager({ get: () => undefined }, null)
  const calls = []
  m.obs.connect = async () => { throw new Error('no OBS in tests') }
  m.obs.call = async (name, args) => {
    calls.push({ name, ...args })
    if (latencyMs) await wait(latencyMs)
    if (m.rejectVolumeBelow !== undefined && name === 'SetInputVolume' && args.inputVolumeDb < m.rejectVolumeBelow) {
      throw new Error('obs-websocket: inputVolumeDb out of range')
    }
    // OBS takes the incoming scene and, as Studio Mode does, puts the old one in preview
    if (name === 'TriggerStudioModeTransition') [m.programSceneName, m.previewSceneName] = [m.previewSceneName, m.programSceneName]
    return pair(m, name)
  }
  m.isConnected = true
  m.programSceneName = 'Scene A'
  m.previewSceneName = 'Scene B'
  m.programSources = program ? [program] : []
  m.previewSources = preview ? [preview] : []
  m.transitionCrossfadeDurationSecs = 0.3
  m.transitionVisualDelaySecs = 0
  m.transitionTargetDB = -12.5
  return { m, calls }
}
// What a stubbed client answers to the scene-name reads: the pair the manager already has.
const pair = (m, name) => ({ GetCurrentProgramScene: { currentProgramSceneName: m.programSceneName },
  GetCurrentPreviewScene: { currentPreviewSceneName: m.previewSceneName },
  GetSceneList: { currentProgramSceneName: m.programSceneName, currentPreviewSceneName: m.previewSceneName } })[name]
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const writes = (calls, inputName) => calls.filter((c) => c.name === 'SetInputVolume' && c.inputName === inputName)
const dbBelow = (calls) => calls.filter((c) => c.name === 'SetInputVolume' && c.inputVolumeDb < -100)

test('#6 a second press 100 ms into a fade is ignored: one fade, no program write above its start', async () => {
  const { m, calls } = manager(
    { sourceName: 'REC 1', dB: -10, muted: false },
    { sourceName: 'REC 2', dB: -30, muted: false },
    { latencyMs: 5 }
  )
  const first = await m.transition()
  await wait(100)
  const second = await m.transition()
  await wait(900)
  assert.ok(!first || first.ignored !== true)
  assert.strictEqual(second.ignored, true)
  assert.match(second.notice, /transition is already running/)
  assert.strictEqual(calls.filter((c) => c.name === 'TriggerStudioModeTransition').length, 1)
  const program = writes(calls, 'REC 1')
  assert.ok(program.every((c) => c.inputVolumeMul === 0 || c.inputVolumeDb <= -10), 'a program write went above its start')
  const dbs = program.filter((c) => c.inputVolumeDb !== undefined).map((c) => c.inputVolumeDb)
  assert.deepStrictEqual(dbs, [...dbs].sort((a, b) => b - a), 'program writes are not monotonic: two fades ran')
})

test('#6 a press after the fade has finished starts a new transition', async () => {
  const { m, calls } = manager(
    { sourceName: 'REC 1', dB: -10, muted: false },
    { sourceName: 'REC 2', dB: -30, muted: false }
  )
  await m.transition()
  await wait(700)
  const again = await m.transition()
  await wait(700)
  assert.ok(!again || again.ignored !== true)
  assert.strictEqual(calls.filter((c) => c.name === 'TriggerStudioModeTransition').length, 2)
})

test('#6 a failing fade does not leave the transition lock on', async () => {
  const { m } = manager(
    { sourceName: 'REC 1', dB: -10, muted: false },
    { sourceName: 'REC 2', dB: -30, muted: false }
  )
  const real = m.obs.call
  m.obs.call = async () => { throw new Error('OBS went away') }
  await m.transition()
  await wait(700) // the guard holds until the fade has run its 0.3 s (#25)
  m.obs.call = real
  const again = await m.transition()
  assert.ok(!again || again.ignored !== true)
})

test('#7 softer on a program source at -inf writes nothing and says so', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -100, muted: false })
  const notice = await m.nudgeProgramSofter()
  assert.deepStrictEqual(calls, [])
  assert.match(notice, /already at -inf/)
  assert.strictEqual(m.programSources[0].dB, -100)
})

test('#7 louder on a program source at -inf is a valid write above the floor', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -100, muted: false })
  await m.nudgeProgramLouder()
  assert.deepStrictEqual(calls, [{ name: 'SetInputVolume', inputName: 'REC 1', inputVolumeDb: -99.5 }])
})

test('#7 softer from just above the floor lands on -inf, never below -100 dB', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -99.8, muted: false })
  await m.nudgeProgramSofter()
  assert.deepStrictEqual(dbBelow(calls), [])
  assert.deepStrictEqual(calls, [{ name: 'SetInputVolume', inputName: 'REC 1', inputVolumeMul: 0 }])
  assert.strictEqual(m.programSources[0].dB, -100)
})

test('#7 an ordinary program nudge is unchanged', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -20, muted: false })
  await m.nudgeProgramSofter()
  await m.nudgeProgramLouder()
  assert.deepStrictEqual(calls.map((c) => c.inputVolumeDb), [-20.5, -20])
  assert.strictEqual(m.programSources[0].dB, -20)
})

test('#7 a rejected program nudge is handled: a reply, and the stored level is not moved', async () => {
  const { m } = manager({ sourceName: 'REC 1', dB: -20, muted: false })
  m.rejectVolumeBelow = -50
  const notice = await m.nudgeProgramSofter()
  assert.strictEqual(notice, null)
  m.programSources[0].dB = -60
  m.rejectVolumeBelow = -10
  const rejected = await m.nudgeProgramSofter()
  assert.match(rejected, /OBS rejected the program volume change/)
  assert.strictEqual(m.programSources[0].dB, -60)
})

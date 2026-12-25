// #4: on OBS 33 the stream hears sources through monitoring, which follows the fader and ignores mute.
const test = require('node:test')
const assert = require('node:assert')
const { ObsManager } = require('./obs.cjs')

function manager(program, preview) {
  const m = new ObsManager({ get: () => undefined }, null)
  const calls = []
  m.obs.connect = async () => { throw new Error('no OBS in tests') }
  m.obs.call = async (name, args) => { calls.push({ name, ...args }); if (name === 'TriggerStudioModeTransition') m.programSceneName = m.previewSceneName // OBS takes the incoming scene
    return pair(m, name) }
  m.isConnected = true
  m.programSceneName = 'Scene A'
  m.previewSceneName = 'Scene B'
  m.programSources = program ? [program] : []
  m.previewSources = preview ? [preview] : []
  m.transitionCrossfadeDurationSecs = 0.2
  m.transitionVisualDelaySecs = 0
  return { m, calls }
}
// What a stubbed client answers to the scene-name reads: the pair the manager already has.
const pair = (m, name) => ({ GetCurrentProgramScene: { currentProgramSceneName: m.programSceneName },
  GetCurrentPreviewScene: { currentPreviewSceneName: m.previewSceneName },
  GetSceneList: { currentProgramSceneName: m.programSceneName, currentPreviewSceneName: m.previewSceneName } })[name]
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const volumes = (calls, inputName) => calls.filter((c) => c.name === 'SetInputVolume' && c.inputName === inputName)

test('after a crossfade the old program is at -inf, never muted or reset to 0 dB', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -10, muted: false }, { sourceName: 'REC 2', dB: -100, muted: false })
  m.transitionTargetDB = -12.5
  await m.transition()
  await wait(600)
  const old = volumes(calls, 'REC 1')
  assert.deepStrictEqual(old.at(-1), { name: 'SetInputVolume', inputName: 'REC 1', inputVolumeMul: 0 })
  assert.ok(old.slice(0, -1).every((c) => c.inputVolumeDb < -10 && c.inputVolumeDb >= -80))
  assert.deepStrictEqual(calls.filter((c) => c.name === 'SetInputMute'), [])
  assert.deepStrictEqual(calls.filter((c) => c.name === 'SetInputAudioMonitorType'), [])
})

test('a preview source at -inf fades up from -80 dB to the target', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -10, muted: false }, { sourceName: 'REC 2', dB: -100, muted: false })
  m.transitionTargetDB = -12.5
  await m.transition()
  await wait(600)
  const next = volumes(calls, 'REC 2').map((c) => c.inputVolumeDb)
  assert.strictEqual(next[0], -80)
  assert.strictEqual(next.at(-1), -12.5)
})

for (const programDB of [-79.8, -80, -80.4, -90, -100]) {
  test(`a program source at ${programDB} dB ends at -inf, since only -inf is silent`, async () => {
    const { m, calls } = manager({ sourceName: 'REC 1', dB: programDB, muted: false }, { sourceName: 'REC 2', dB: -100, muted: false })
    m.transitionTargetDB = -12.5
    await m.transition()
    await wait(600)
    assert.deepStrictEqual(volumes(calls, 'REC 1').at(-1), { name: 'SetInputVolume', inputName: 'REC 1', inputVolumeMul: 0 })
  })
}

test('a preview source at -inf is not lifted when the target is below the fade floor', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -10, muted: false }, { sourceName: 'REC 2', dB: -100, muted: false })
  m.transitionTargetDB = -85
  await m.transition()
  await wait(600)
  assert.deepStrictEqual(volumes(calls, 'REC 2'), [])
  assert.deepStrictEqual(volumes(calls, 'REC 1').at(-1), { name: 'SetInputVolume', inputName: 'REC 1', inputVolumeMul: 0 })
})

test('a preview source someone muted in OBS is unmuted, since mute hides its meter and silences nothing', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -10, muted: false }, { sourceName: 'REC 2', dB: -100, muted: true })
  await m.transition()
  await wait(600)
  assert.deepStrictEqual(calls.filter((c) => c.name === 'SetInputMute'), [{ name: 'SetInputMute', inputName: 'REC 2', inputMuted: false }])
})

test('setting or nudging the volume of a preview source at -inf changes the target only', async () => {
  const { m, calls } = manager(null, { sourceName: 'REC 2', dB: -100, muted: false })
  await m.setPreviewSourceVolume(-12.5)
  await m.nudgePreviewLouder()
  await m.nudgePreviewSofter()
  await m.nudgePreviewSofter()
  assert.strictEqual(m.transitionTargetDB, -13)
  assert.deepStrictEqual(calls, [])
})

test('an audible preview source still follows the volume setting down', async () => {
  const { m, calls } = manager(null, { sourceName: 'REC 2', dB: -20, muted: false })
  await m.setPreviewSourceVolume(-22.5)
  assert.deepStrictEqual(calls, [{ name: 'SetInputVolume', inputName: 'REC 2', inputVolumeDb: -22.5 }])
})

test('mute_preview sends the fader to -inf; unmute brings it to the target', async () => {
  const { m, calls } = manager(null, { sourceName: 'REC 2', dB: -20, muted: false })
  await m.mutePreviewSource()
  assert.deepStrictEqual(calls, [{ name: 'SetInputVolume', inputName: 'REC 2', inputVolumeMul: 0 }])
  m.previewSources[0].dB = -100
  m.transitionTargetDB = -12.5
  await m.unmutePreviewSource()
  assert.deepStrictEqual(calls.at(-1), { name: 'SetInputVolume', inputName: 'REC 2', inputVolumeDb: -12.5 })
})

test('a slow OBS never overlaps two fade ticks or takes a fader past the target', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -10, muted: false }, { sourceName: 'REC 2', dB: -100, muted: false })
  m.transitionCrossfadeDurationSecs = 0.5
  const inFlight = new Map()
  const maxInFlight = new Map()
  m.obs.call = async (name, args) => {
    calls.push({ name, ...args })
    if (name !== 'SetInputVolume') {
      // OBS takes the incoming scene and, as Studio Mode does, puts the old one in preview
      if (name === 'TriggerStudioModeTransition') [m.programSceneName, m.previewSceneName] = [m.previewSceneName, m.programSceneName]
      return pair(m, name)
    }
    const current = (inFlight.get(args.inputName) ?? 0) + 1
    inFlight.set(args.inputName, current)
    maxInFlight.set(args.inputName, Math.max(maxInFlight.get(args.inputName) ?? 0, current))
    // Slower than the 100 ms fade tick, so the next tick is overdue while a write is still in flight.
    await new Promise((resolve) => setTimeout(resolve, 140))
    inFlight.set(args.inputName, current - 1)
  }
  m.transitionTargetDB = -12.5
  await m.transition()
  await wait(1100)

  assert.strictEqual(maxInFlight.get('REC 2'), 1)
  assert.strictEqual(maxInFlight.get('REC 1'), 1)

  const preview = volumes(calls, 'REC 2').map((c) => c.inputVolumeDb)
  assert.ok(preview.length >= 3, `writes: ${preview.join(',')}`) // the lift, steps of the curve, the target
  assert.strictEqual(Math.max(...preview), -12.5)
  assert.strictEqual(preview.at(-1), -12.5)

  const program = volumes(calls, 'REC 1')
  assert.ok(program.every((c) => c.inputVolumeMul === 0 || c.inputVolumeDb >= -80))
})

for (const programDB of [-79, -100, -Infinity]) {
  test(`a program source at ${programDB} dB is never written above its starting level, even with a slow OBS`, async () => {
    // Preview louder than the target: no preview fade to wait for, only the program's writes.
    const { m, calls } = manager({ sourceName: 'REC 1', dB: programDB, muted: false }, { sourceName: 'REC 2', dB: -5, muted: false })
    m.obs.call = async (name, args) => {
      calls.push({ name, ...args })
      if (name === 'SetInputVolume') await new Promise((resolve) => setTimeout(resolve, 40))
      // OBS takes the incoming scene and, as Studio Mode does, puts the old one in preview
      if (name === 'TriggerStudioModeTransition') [m.programSceneName, m.previewSceneName] = [m.previewSceneName, m.programSceneName]
      return pair(m, name)
    }
    m.transitionTargetDB = -12.5
    await m.transition()
    await wait(600)

    const program = volumes(calls, 'REC 1')
    assert.ok(program.every((c) => c.inputVolumeMul === 0 || c.inputVolumeDb <= programDB), JSON.stringify(program))
    assert.deepStrictEqual(program.at(-1), { name: 'SetInputVolume', inputName: 'REC 1', inputVolumeMul: 0 })
    assert.strictEqual(program.filter((c) => c.inputVolumeMul === 0).length, 1)
    if (!Number.isFinite(programDB)) assert.ok(program.every((c) => c.inputVolumeMul === 0))
  })
}

test('a preview already louder than the target gets no fade writes', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -10, muted: false }, { sourceName: 'REC 2', dB: -5, muted: false })
  m.transitionTargetDB = -12.5
  await m.transition()
  await wait(600)

  assert.deepStrictEqual(volumes(calls, 'REC 2'), [])
  assert.deepStrictEqual(volumes(calls, 'REC 1').at(-1), { name: 'SetInputVolume', inputName: 'REC 1', inputVolumeMul: 0 })
})

test('a target that is not on the 0.5 dB grid is the last write, never passed', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -10, muted: false }, { sourceName: 'REC 2', dB: -100, muted: false })
  m.transitionTargetDB = -12.3
  await m.transition()
  await wait(600)

  const preview = volumes(calls, 'REC 2').map((c) => c.inputVolumeDb)
  assert.ok(preview.every((v) => v <= -12.3), `writes: ${preview.join(',')}`)
  assert.strictEqual(preview.at(-1), -12.3)
})

test('fade writes are paced one per tick at the crossfade duration', async () => {
  const { m, calls } = manager({ sourceName: 'REC 1', dB: -10, muted: false }, { sourceName: 'REC 2', dB: -100, muted: false })
  m.transitionCrossfadeDurationSecs = 0.5
  const stamps = []
  m.obs.call = async (name, args) => {
    calls.push({ name, ...args })
    if (name === 'SetInputVolume' && args.inputName === 'REC 2') stamps.push(Date.now())
    // OBS takes the incoming scene and, as Studio Mode does, puts the old one in preview
    if (name === 'TriggerStudioModeTransition') [m.programSceneName, m.previewSceneName] = [m.previewSceneName, m.programSceneName]
    return pair(m, name)
  }
  m.transitionTargetDB = -12.5
  await m.transition()
  await wait(900)

  // The lift and one write per 100 ms; a busy host drops ticks, so it may be fewer.
  assert.ok(stamps.length >= 3 && stamps.length <= 6, `writes: ${stamps.length}`)
  // The last one goes out at the end of the fade, which may come sooner than a tick.
  const gaps = stamps.slice(1, -1).map((stamp, i) => stamp - stamps[i])
  assert.ok(gaps.every((gap) => gap >= 80), `gaps: ${gaps.join(',')}`)
})

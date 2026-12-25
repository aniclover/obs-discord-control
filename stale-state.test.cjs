// The second review's reproductions of state read before a wait and used after it (#62), each asserting the fixed
// behaviour.
const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')

const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC, INPUT } = require('./fake-obs.cjs')

const SILENT_DB = -100

function makeManager(fake, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-state-'))
  const conf = {
    blur_state_file: path.join(dir, 'blur.json'),
    mute_state_file: path.join(dir, 'mute.json'),
    ...extra,
  }
  const m = new ObsManager({ get: (k) => conf[k] }, () => {}, {
    client: fake,
    autoConnect: false,
    rtmpRetryMs: 100,
    requestTimeoutMs: 500,
  })
  // Each test closes its managers itself.
  return { m, dir }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

test('old scene put back while the trigger is in flight: the source on air is not faded to -inf', async () => {
  const fake = new FakeObs()
  fake.inputs['RTMP 1'] = INPUT(-10)
  fake.inputs['RTMP 2'] = INPUT(SILENT_DB)
  const { m } = makeManager(fake)
  await m.connectNow()
  m.transitionCrossfadeDurationSecs = 0.25
  m.transitionVisualDelaySecs = 0.05
  m.transitionTargetDB = -10

  const origCall = fake.call.bind(fake)
  let putBackAt = null
  let minRtmp1After = 0
  fake.call = async (req, data) => {
    if (req === 'TriggerStudioModeTransition') {
      // OBS switches to Scene B, then operator immediately puts Scene A back BEFORE the response reaches the bot.
      fake.program = 'Scene B'
      fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
      await wait(10)
      putBackAt = fake.inputs['RTMP 1'].volumeDb
      fake.program = 'Scene A'
      fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene A' })
      await wait(100)
      return {}
    }
    const res = await origCall(req, data)
    if (req === 'SetInputVolume' && data.inputName === 'RTMP 1') {
      const db = data.inputVolumeMul === 0 ? SILENT_DB : data.inputVolumeDb
      if (putBackAt !== null && db < minRtmp1After) minRtmp1After = db
    }
    return res
  }

  const res = await m.transition()
  assert.equal(res.ignored, false)
  await res.failure
  m.close()

  // From the moment the old scene is back nothing takes its source further down.
  assert.ok(minRtmp1After >= putBackAt, `on-air RTMP 1 went from ${putBackAt} down to ${minRtmp1After}`)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -10)
})

test('third scene during the visual delay: it is not left silent until the delay is over, and nothing is triggered', async () => {
  const fake = new FakeObs()
  fake.scenes['Scene C'] = [SRC('REC 1')]
  fake.scenes['Scene C'][0].sceneItemId = 1
  fake.inputs['RTMP 1'] = INPUT(-10)
  fake.inputs['RTMP 2'] = INPUT(SILENT_DB)
  fake.inputs['REC 1'] = INPUT(SILENT_DB)
  const { m } = makeManager(fake)
  await m.connectNow()
  m.transitionCrossfadeDurationSecs = 0.3
  m.transitionVisualDelaySecs = 0.2
  m.transitionTargetDB = -10

  const res = await m.transition()
  assert.equal(res.ignored, false)

  // At t=20ms (early in visualDelayMs), operator cuts directly to Scene C in OBS.
  await wait(20)
  fake.program = 'Scene C'
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene C' })

  // Still inside visualDelayMs. The incoming source ends where a stopped Transition leaves it (#30): at the target.
  await wait(140)
  assert.equal(fake.inputs['REC 1'].volumeDb, -10)
  assert.match(await res.failure, /^Transition stopped: the program scene changed before the switch/)
  assert.equal(fake.log.some(([r]) => r === 'TriggerStudioModeTransition'), false)
  m.close()
})

test('passes asked for during a brief refusal do not use up the tries', async () => {
  const fake = new FakeObs()
  fake.inputs['RTMP 1'] = INPUT(-10)
  fake.inputs['RTMP 2'] = INPUT(SILENT_DB)
  const { m } = makeManager(fake)
  await m.connectNow()
  m.transitionTargetDB = -12.5

  // Fail SetInputVolume on RTMP 2 for the first 120ms (simulating a brief OBS refusal),
  // then succeed. With 3 retries 100ms apart, a single serialized pass would succeed on retry #2.
  let setCalls = 0
  let failWindow = true
  setTimeout(() => { failWindow = false }, 120)
  fake.failIf = (req, data) => {
    if (req === 'SetInputVolume' && data.inputName === 'RTMP 2' && failWindow) {
      setCalls++
      return true
    }
    return false
  }
  fake.delayMs = 5

  // Cut to Scene B; once Scene B is read (~25ms), #runScenePass starts.
  // Concurrent SceneTransitionEnded events trigger overlapping #runScenePass() calls with the same pass.changes!
  fake.program = 'Scene B'
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
  await wait(35)
  fake.emit('SceneTransitionEnded', {})
  fake.emit('SceneTransitionEnded', {})
  fake.emit('SceneTransitionEnded', {})

  await wait(450)
  m.close()

  assert.ok(setCalls < 4, `saw ${setCalls} refused tries`)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -12.5)
})

test('a level heard of while a silence is in flight: a second Program source gets it back', async () => {
  const fake = new FakeObs()
  fake.scenes['Scene B'] = [SRC('RTMP 2'), SRC('REC 1')]
  fake.scenes['Scene B'][0].sceneItemId = 1
  fake.scenes['Scene B'][1].sceneItemId = 2
  fake.inputs['RTMP 1'] = INPUT(-10)
  fake.inputs['RTMP 2'] = INPUT(-12)
  fake.inputs['REC 1'] = INPUT(-6)
  const { m } = makeManager(fake)
  await m.connectNow()

  const origCall = fake.call.bind(fake)
  let intercepted = false
  fake.call = async (req, data) => {
    if (req === 'SetInputVolume' && data.inputName === 'REC 1' && data.inputVolumeMul === 0 && !intercepted) {
      intercepted = true
      // While the silence write to REC 1 is in flight:
      // 1. A delayed InputVolumeChanged (> -100 dB) arrives for REC 1 -> deletes #lowering('REC 1')!
      fake.emit('InputVolumeChanged', { inputName: 'REC 1', inputVolumeDb: -5.5 })
      // 2. Program switches to Scene B (where REC 1 is the second source)
      fake.program = 'Scene B'
      fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
      // 3. The in-flight silence write lands in OBS!
      await wait(15)
      return origCall(req, data)
    }
    return origCall(req, data)
  }

  // Preview change to a different scene triggers a scene pass that lowers REC 1
  fake.scenes['Scene C'] = [SRC('RTMP 2')]
  fake.scenes['Scene C'][0].sceneItemId = 1
  fake.preview = 'Scene C'
  fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene C' })

  await wait(250)
  m.close()

  assert.equal(fake.inputs['REC 1'].volumeDb, -5.5)
})

test('preview unmute queued behind a silence does not lower a source that came on air meanwhile', async () => {
  const fake2 = new FakeObs()
  fake2.inputs['RTMP 1'] = INPUT(-10)
  fake2.inputs['RTMP 2'] = INPUT(SILENT_DB)
  const { m: m2 } = makeManager(fake2)
  await m2.connectNow()
  m2.transitionTargetDB = -25

  const orig2 = fake2.call.bind(fake2)
  let releaseSilence
  let heldOnce = false
  fake2.call = async (req, data) => {
    if (req === 'SetInputVolume' && data.inputName === 'RTMP 2' && data.inputVolumeMul === 0 && !heldOnce) {
      heldOnce = true
      await new Promise((r) => { releaseSilence = r })
    }
    return orig2(req, data)
  }

  // Start a silence on RTMP 2 (holds the #writes queue for RTMP 2)
  const muteP = m2.mutePreviewSource()
  await wait(10)
  // Now call unmutePreviewSource() -> queues #setLevel('RTMP 2', -25) behind muteP with NO `still` guard!
  const unmuteP = m2.unmutePreviewSource()
  await wait(10)
  m2.transitionTargetDB = -20 // what the cut brings it up to, to tell the two writes apart
  // Cut to Scene B (RTMP 2 is now ON AIR!) and operator raises RTMP 2 to -6 dB
  fake2.program = 'Scene B'
  fake2.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
  await orig2('SetInputVolume', { inputName: 'RTMP 2', inputVolumeDb: -6 })
  const from = fake2.log.length
  releaseSilence()
  await Promise.all([muteP, unmuteP])
  await wait(50)
  m2.close()

  const unmuted = fake2.log.slice(from).filter(([r, d]) => r === 'SetInputVolume' && d.inputVolumeDb === -25)
  assert.deepEqual(unmuted, [])
  assert.ok(fake2.inputs['RTMP 2'].volumeDb > SILENT_DB, 'RTMP 2 is left silent on air')
})

test('a refused preview nudge leaves the level the bot holds where OBS has it', async () => {
  const fake = new FakeObs()
  fake.inputs['RTMP 1'] = INPUT(-10)
  fake.inputs['RTMP 2'] = INPUT(-12)
  const { m } = makeManager(fake)
  await m.connectNow()

  fake.failIf = (req, data) => req === 'SetInputVolume' && data.inputName === 'RTMP 2'
  const res = await m.nudgePreviewSofter()
  assert.equal(res.failed, 'refused')
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -12)
  assert.equal(m.previewSources[0].dB, -12)
  m.close()
})

// ---- A pass not yet done, a book kept before its guard, a floor not asked for again ----

/** "Scene A" (RTMP 1 at -6 dB) on program under the stream mute, then a cut in OBS to "Scene B" with `refuse` on. */
async function mutedCut(refuse) {
  const fake = new FakeObs()
  fake.inputs['RTMP 1'] = INPUT(-6)
  fake.inputs['RTMP 2'] = INPUT(SILENT_DB)
  const { m } = makeManager(fake)
  await m.connectNow()
  m.transitionTargetDB = -12.5
  await m.setMute(true, 'manual')
  const raised = []
  const call = fake.call.bind(fake)
  fake.call = (req, data) => {
    if (req === 'SetInputVolume' && data.inputName === 'RTMP 1' && data.inputVolumeMul !== 0) raised.push(data.inputVolumeDb)
    return call(req, data)
  }
  fake.failIf = refuse
  fake.program = 'Scene B'
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene B' })
  return { m, fake, raised }
}
const once = (request) => {
  let failed = false
  return (req) => req === request && !failed && (failed = true)
}
const cursor = 'GetCurrentSceneTransitionCursor'

test('stream mute stays on while a failed pass waits, and the old source is never raised', async () => {
  const { m, fake, raised } = await mutedCut(once(cursor))
  await wait(60)
  assert.equal(m.muteOn, true)
  await wait(400)
  assert.equal(m.muteOn, false)
  assert.deepEqual(raised, [])
  assert.deepEqual([fake.inputs['RTMP 1'].volumeDb, fake.inputs['RTMP 2'].volumeDb], [SILENT_DB, -12.5])
  m.close()
})

test('a pass that has given up does not keep the stream mute on, and raises nothing outside Program', async () => {
  const { m, fake, raised } = await mutedCut((req) => req === cursor)
  await wait(900)
  assert.equal(m.muteOn, false)
  assert.deepEqual(raised, [])
  assert.equal(fake.inputs['RTMP 1'].volumeDb, SILENT_DB)
  assert.match(m.faderNotice, /Could not check the faders/)
  m.close()
})

test('mute off pressed while a failed pass waits raises nothing outside Program', async () => {
  const { m, fake, raised } = await mutedCut(once(cursor))
  await wait(60)
  await m.setMute(false, 'manual')
  await wait(400)
  assert.deepEqual(raised, [])
  assert.equal(fake.inputs['RTMP 1'].volumeDb, SILENT_DB)
  m.close()
})

test('mute off pressed while Program is not read goes as before, and the status box names the source', async () => {
  const { m, fake } = await mutedCut((req, data) => req === cursor || (req === 'GetSceneItemList' && data.sceneName === 'Scene B'))
  await wait(60)
  await m.setMute(false, 'manual')
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -6)
  assert.match(m.faderNotice, /before the program scene was read\. Check the level of RTMP 1/)
  m.close()
})

test('a level write that its guard stops leaves a running undo alone', async () => {
  const fake = new FakeObs()
  fake.scenes['Scene C'] = [{ ...SRC('REC 1'), sceneItemId: 1 }]
  fake.inputs['RTMP 1'] = INPUT(-10)
  fake.inputs['RTMP 2'] = INPUT(-12)
  fake.inputs['REC 1'] = INPUT(-6)
  const { m } = makeManager(fake)
  await m.connectNow()
  const call = fake.call.bind(fake)
  let releaseSilence, releaseRead, holdRead = false
  fake.call = async (req, data) => {
    if (req === 'SetInputVolume' && data.inputName === 'REC 1' && data.inputVolumeMul === 0 && !releaseSilence) {
      await new Promise((r) => { releaseSilence = r })
    }
    if (req === 'GetSceneItemList' && data.sceneName === 'Scene C' && holdRead) {
      holdRead = false
      await new Promise((r) => { releaseRead = r })
    }
    return call(req, data)
  }
  fake.preview = 'Scene C'
  fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene C' })
  await wait(30)
  m.transitionTargetDB = -30
  fake.program = 'Scene C'
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene C' })
  await wait(30)
  const nudge = m.nudgeProgramLouder()
  holdRead = true
  fake.emit('SceneItemCreated', { sceneName: 'Scene C' })
  await wait(10)
  releaseSilence()
  await wait(30)
  releaseRead()
  assert.match(await nudge, /nothing was written/)
  await wait(100)
  assert.equal(fake.inputs['REC 1'].volumeDb, -6)
  m.close()
})

for (const [button, press] of [['louder', 'nudgePreviewLouder'], ['softer', 'nudgePreviewSofter']]) {
  test(`preview ${button}, queued behind a lowering, leaves a source silenced meanwhile at -inf`, async () => {
    const fake = new FakeObs()
    fake.scenes['Scene C'] = [{ ...SRC('RTMP 2'), sceneItemId: 1 }]
    fake.inputs['RTMP 1'] = INPUT(-10)
    fake.inputs['RTMP 2'] = INPUT(-12)
    const { m } = makeManager(fake)
    await m.connectNow()
    const call = fake.call.bind(fake)
    let releaseRead, reads = 0
    fake.call = async (req, data) => {
      // The third read of the fader is the lowering's own, inside its queued job.
      if (req === 'GetInputVolume' && data.inputName === 'RTMP 2' && ++reads === 3) await new Promise((r) => { releaseRead = r })
      return call(req, data)
    }
    fake.preview = 'Scene C'
    fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene C' })
    await wait(30)
    const nudge = m[press]()
    await wait(10)
    releaseRead()
    const result = await nudge
    await wait(50)
    assert.deepEqual([result.moved, result.stays], [false, undefined])
    assert.equal(fake.inputs['RTMP 2'].volumeDb, SILENT_DB)
    m.close()
  })
}

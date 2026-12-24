// hub-check-cover.cjs against the fake OBS client.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { FakeObsServer } = require('./test/fakes/obs-server.cjs')
const { runCheck } = require('./hub-check-cover.cjs')
const { FakeObs, encodePng } = require('./fake-obs.cjs')
const {
  spawnCheck, assertSweep, assertSigintWhileUnanswered, assertFrozenConnect, assertFrozenConnectSigint,
  assertFrozenReconnect, assertLateCreate, assertLateTransition
} = require('./test/hub-check-helpers.cjs')

// What OBS announces after a Studio Mode transition. ended: 'late' | 'never' | a delay in ms.
function hub(ended = 0) {
  const fake = new FakeObs()
  fake.filters = {}
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => {
    const out = await call(req, data)
    if (req === 'TriggerStudioModeTransition') {
      setImmediate(() => {
        // Another client changes the RTMP All items during the run.
        const programSources = new Set((fake.scenes[fake.program] || [])
          .filter((i) => i.inputKind === 'ffmpeg_source').map((i) => i.sourceName))
        for (const item of fake.scenes['RTMP All']) item.sceneItemEnabled = programSources.has(item.sourceName)
        fake.emit('SceneTransitionStarted', {})
        fake.emit('CurrentProgramSceneChanged', { sceneName: fake.program })
      })
      if (ended !== 'never') setTimeout(() => fake.emit('SceneTransitionEnded', {}), ended === 'late' ? 400 : ended)
    }
    return out
  }
  return fake
}

async function run(fake, options = {}) {
  const lines = []
  const result = await runCheck(fake, {
    env: { HUB_CHECK_POLL_SECS: '0.05', HUB_CHECK_NO_MUTE_WAIT_MS: '100' },
    log: (l) => lines.push(l),
    ...options,
  })
  return { result, lines }
}
const INITIAL_FADERS = { 'RTMP 1': [-6, false], 'RTMP 2': [-12, false], 'REC 1': [-20, false] }
const untouched = (f) => {
  assert.ok(Object.values(f.filters).every((v) => Object.keys(v).length === 0), JSON.stringify(f.filters))
  assert.ok(f.scenes['RTMP All'].every((i) => i.sceneItemEnabled), 'RTMP All items restored')
  for (const [name, [volumeDb, muted]] of Object.entries(INITIAL_FADERS)) {
    assert.equal(f.inputs[name].volumeDb, volumeDb, `${name} fader restored`)
    assert.equal(f.inputs[name].muted, muted, `${name} OBS mute restored`)
  }
  assert.equal(f.program, 'Scene A')
  assert.equal(f.preview, 'Scene B')
}

test('a good hub passes every step and nothing is left behind', async () => {
  const fake = hub()
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  assert.equal(lines.at(-1), 'RESULT: PASS (28/28 steps)')
  assert.match(line(lines, 'RTMP All scene items restored'), /^PASS /)
  untouched(fake)
})

const rtmpStates = (f) => Object.fromEntries(f.scenes['RTMP All'].map((i) => [i.sourceName, i.sceneItemEnabled]))

test('a run restores the enabled state of every RTMP All item and reads it back', async () => {
  const fake = hub()
  const before = rtmpStates(fake)
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  assert.deepEqual(rtmpStates(fake), before)
  assert.match(line(lines, 'RTMP All scene items restored'), /^PASS /)
})

test('a failed step still restores the RTMP All item enabled states', async () => {
  const fake = hub()
  fake.scenes['RTMP All'].find((i) => i.sourceName === 'RTMP 2').sceneItemEnabled = false
  const before = rtmpStates(fake)
  const call = fake.call.bind(fake)
  let transitions = 0
  fake.call = async (req, data) => {
    if (req === 'TriggerStudioModeTransition' && ++transitions === 2) {
      throw Object.assign(new Error('500 synthetic'), { code: 500 })
    }
    return call(req, data)
  }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false, lines.join('\n'))
  assert.deepEqual(rtmpStates(fake), before)
})

test('a restore OBS did not take for an RTMP All item is reported as FAIL', async () => {
  const fake = hub()
  let restoring = false
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => {
    if (req === 'RemoveSourceFilter') restoring = true
    if (restoring && req === 'SetSceneItemEnabled') return {} // swallowed
    return call(req, data)
  }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.match(line(lines, 'RTMP All scene items restored'), /^FAIL /)
  assert.match(line(lines, 'still changed in OBS'), /RTMP All item/)
})

test('still changed in OBS names each RTMP All item once', async () => {
  const fake = hub()
  let restoring = false
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => {
    if (req === 'RemoveSourceFilter') restoring = true
    if (restoring && req === 'SetSceneItemEnabled') throw Object.assign(new Error('500 synthetic'), { code: 500 })
    return call(req, data)
  }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  const changed = line(lines, 'still changed in OBS')
  for (const name of ['RTMP 2', 'REC 1']) {
    assert.equal((changed.match(new RegExp(`RTMP All item "${name}"`, 'g')) ?? []).length, 1, changed)
  }
})

test('an item without a bounding box fails the cover check before changing filters', async () => {
  const fake = hub()
  const item = fake.scenes['Scene B'][0]
  item.sceneItemTransform = { ...item.sceneItemTransform, boundsType: 'OBS_BOUNDS_NONE' }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.match(line(lines, 'scene items of RTMP All sources have the right box'), /^FAIL .*Scene B \/ RTMP 2/)
  assert.equal(fake.count('CreateSourceFilter'), 0)
  untouched(fake)
})

test('bounds ruling in the cover check: RTMP All at scale 0 passes, a visible item there fails naming it', async () => {
  const good = hub()
  const ok = await run(good)
  assert.equal(ok.result.passed, true, ok.lines.join('\n'))
  for (const [name, transform] of [
    ['scale above 0', { boundsType: 'OBS_BOUNDS_NONE', scaleX: 1, scaleY: 1 }],
    ['a bounding box with a size', { boundsType: 'OBS_BOUNDS_STRETCH', boundsWidth: 1920, boundsHeight: 1080, scaleX: 0, scaleY: 0 }],
    ['missing scale', { boundsType: 'OBS_BOUNDS_NONE', scaleX: undefined, scaleY: undefined }],
    ['missing bounds type', { boundsType: undefined, scaleX: 0, scaleY: 0 }],
    ['missing box size', { boundsType: 'OBS_BOUNDS_STRETCH', boundsWidth: undefined, boundsHeight: undefined, scaleX: 0, scaleY: 0 }],
  ]) {
    const fake = hub()
    fake.scenes['RTMP All'][0].sceneItemTransform = { ...fake.scenes['RTMP All'][0].sceneItemTransform, ...transform }
    const { result, lines } = await run(fake)
    assert.equal(result.passed, false, `${name}: ${lines.join('\n')}`)
    assert.match(line(lines, 'scene items of RTMP All sources have the right box'), /^FAIL .*RTMP All \/ RTMP 1/, name)
    assert.equal(fake.count('CreateSourceFilter'), 0, name)
  }
})

test('a thumbnail on an empty frame fails the cover check and is still restored', async () => {
  const fake = hub()
  const W = 480, H = 270
  const sharp = encodePng(W, H, (x, y) => ((x + y) % 2 ? 255 : 0))
  const thumbnail = encodePng(W, H, (x, y) => x < 96 && y < 54 ? Math.round(x * 255 / 95) : 255)
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => {
    if (req !== 'GetSourceScreenshot') return call(req, data)
    const blurred = (fake.scenes[data.sourceName] || []).some((i) => fake.filters[i.sourceName]?.Blur)
    return { imageData: 'data:image/png;base64,' + (blurred ? thumbnail : sharp).toString('base64') }
  }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.match(line(lines, 'program picture still fills the frame'), /^FAIL /)
  untouched(fake)
})

test('refuses while streaming or recording, and changes nothing', async () => {
  for (const key of ['streaming', 'recording']) {
    const fake = hub()
    fake[key] = true
    const { result, lines } = await run(fake)
    assert.equal(result.passed, false)
    assert.match(lines[0], /^FAIL  not streaming or recording/)
    assert.equal(lines.at(-1), 'RESULT: FAIL (0/1 steps)')
    assert.equal(fake.count('CreateSourceFilter'), 0)
    assert.equal(fake.count('SetSourceFilterEnabled'), 0)
    assert.equal(fake.count('SetCurrentProgramScene'), 0)
  }
})

const line = (lines, text) => lines.find((l) => l.includes(text)) ?? `no line "${text}" in:\n${lines.join('\n')}`

test('scenes are switched with the Studio Mode transition, not by setting the program', async () => {
  const fake = hub()
  await run(fake)
  assert.equal(fake.count('TriggerStudioModeTransition'), 2)
  assert.equal(fake.count('SetCurrentProgramScene'), 0, 'the second transition already ends on the starting scene')
})

test('a transition-ended event that comes late still passes', async () => {
  const fake = hub('late')
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  untouched(fake)
})

test('without a transition-ended event both scene steps fail and say so, and the run cannot pass', async () => {
  const fake = hub('never')
  const { result, lines } = await run(fake, { deadlineMs: 700 })
  assert.equal(result.passed, false)
  for (const step of ['blur follows the program', '/obs blur state:off holds across a scene change']) {
    assert.match(line(lines, step), /^FAIL .*no SceneTransitionEnded from OBS/)
  }
  assert.match(line(lines, 'cover: false switches blur off'), /^FAIL /)
  assert.match(lines.at(-1), /^RESULT: FAIL/)
  untouched(fake)
})

test('a program scene that does not change fails the scene steps', async () => {
  const fake = hub()
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => req === 'TriggerStudioModeTransition' ? {} : call(req, data)
  const { lines } = await run(fake, { deadlineMs: 700 })
  assert.match(line(lines, 'blur follows the program'), /^FAIL /)
  untouched(fake)
})

test('Studio Mode off fails before anything is changed', async () => {
  const fake = hub()
  fake.studioMode = false
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.match(line(lines, 'recorded scenes'), /^FAIL .*Studio Mode/)
  assert.equal(fake.count('CreateSourceFilter'), 0)
})

test('a transition that fails still has everything restored', async () => {
  const fake = hub()
  let failed = false
  fake.failIf = (req) => req === 'TriggerStudioModeTransition' && !failed && (failed = true)
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.match(line(lines, 'check ran without an exception'), /^FAIL /)
  untouched(fake)
})

test('an interruption in the middle of a scene step: detached first, then scenes, then filters', async () => {
  const fake = hub('never')
  const interrupt = new AbortController()
  const call = fake.call.bind(fake)
  let at = null, listenersAtRestore = null
  fake.call = async (req, data) => {
    if (req === 'SetCurrentProgramScene') listenersAtRestore = fake.listenerCount('SceneTransitionEnded') + fake.listenerCount('CurrentProgramSceneChanged')
    const out = await call(req, data)
    if (req === 'TriggerStudioModeTransition') { at = fake.log.length; setTimeout(() => interrupt.abort(), 50) }
    return out
  }
  const t0 = Date.now()
  const { result, lines } = await run(fake, { signal: interrupt.signal })
  assert.ok(Date.now() - t0 < 10000, 'did not sit out the 15 s wait')
  assert.equal(result.passed, false)
  assert.match(line(lines, 'check ran without an exception'), /interrupted/)
  untouched(fake)
  assert.equal(listenersAtRestore, 0)
  const writes = fake.log.slice(at).map(([r]) => r).filter((r) => !r.startsWith('Get'))
  const restoreAt = writes.indexOf('SetCurrentProgramScene')
  assert.ok(restoreAt >= 0, writes.join())
  const restoreWrites = writes.slice(restoreAt)
  assert.equal(restoreWrites[0], 'SetCurrentProgramScene', writes.join())
  assert.ok(restoreWrites.slice(1).every((r) =>
    r === 'SetCurrentPreviewScene' || r === 'RemoveSourceFilter' || r === 'SetSceneItemEnabled' ||
    r === 'SetInputVolume' || r === 'SetInputMute'), writes.join())
})

test('the manager reconnect timer does not fire while a slow restore runs after a drop', { timeout: 60000 }, async () => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-cover.cjs')],
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '3', HUB_CHECK_REQUEST_TIMEOUT_MS: '10000', HUB_CHECK_NO_MUTE_WAIT_MS: '100' } })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  const call = server.obs.call.bind(server.obs)
  let blurOn = false, dropped = false, delayed = false
  server.obs.call = async (req, data) => {
    if (blurOn && !dropped && req === 'GetInputMute' && data.inputName === 'REC 1') {
      dropped = true
      setTimeout(() => server.dropClients(), 50)
    }
    if (dropped && server.identifyCount >= 2 && !delayed) {
      delayed = true
      await new Promise((resolve) => setTimeout(resolve, 5500))
    }
    const result = await call(req, data)
    if (req === 'SetSourceFilterEnabled' && data.filterName === 'Blur' && data.filterEnabled === true) blurOn = true
    return result
  }
  try {
    const code = await new Promise((resolve) => child.on('close', resolve))
    assert.equal(code, 1, out)
    assert.ok(!/Error connecting to OBS/.test(out), out)
    assert.match(out, /RESULT: FAIL/)
    untouched(server.obs)
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
})

test('a dropped connection while twoPolls waits longer than the reconnect interval restores OBS and exits 1', { timeout: 60000 }, async () => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-cover.cjs')],
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '3', HUB_CHECK_NO_MUTE_WAIT_MS: '100' } })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  const call = server.obs.call.bind(server.obs)
  let blurOn = false, dropped = false
  server.obs.call = async (req, data) => {
    const result = await call(req, data)
    if (req === 'SetSourceFilterEnabled' && data.filterName === 'Blur' && data.filterEnabled === true) blurOn = true
    // The last OBS request before the first twoPolls; the drop lands while it waits for two 3 s polls.
    if (blurOn && !dropped && req === 'GetInputMute' && data.inputName === 'REC 1') {
      dropped = true
      setTimeout(() => server.dropClients(), 50)
    }
    return result
  }
  try {
    const code = await new Promise((resolve) => child.on('close', resolve))
    assert.equal(code, 1, out)
    assert.ok(!/Error connecting to OBS/.test(out), out)
    assert.match(out, /RESULT: FAIL/)
    untouched(server.obs)
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  test(`${sig} in the middle of a scene step restores the RTMP All item enabled states`, { timeout: 60000 }, async () => {
    const server = new FakeObsServer()
    server.obs.filters = {}
    const items = server.obs.scenes['RTMP All']
    const states = () => Object.fromEntries(items.map((i) => [i.sourceName, i.sceneItemEnabled]))
    items.find((i) => i.sourceName === 'RTMP 2').sceneItemEnabled = false
    const before = states()
    await server.start()
    const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-cover.cjs')],
      { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '0.05', HUB_CHECK_NO_MUTE_WAIT_MS: '100' } })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    const call = server.obs.call.bind(server.obs)
    let killed = false
    server.obs.call = async (req, data) => {
      const result = await call(req, data)
      if (req === 'TriggerStudioModeTransition') {
        // Another client changes the RTMP All items during the run.
        const programSources = new Set((server.obs.scenes[server.obs.program] || [])
          .filter((i) => i.inputKind === 'ffmpeg_source').map((i) => i.sourceName))
        for (const item of server.obs.scenes['RTMP All']) item.sceneItemEnabled = programSources.has(item.sourceName)
        server.emitEvent('SceneTransitionStarted', {})
        server.emitEvent('CurrentProgramSceneChanged', { sceneName: server.obs.program })
        // no SceneTransitionEnded: the check is waiting when signalled
        if (!killed) {
          killed = true
          setTimeout(() => child.kill(sig), 100)
        }
      }
      return result
    }
    try {
      const code = await new Promise((resolve) => child.on('close', resolve))
      assert.equal(code, 1, out)
      assert.match(out, /RESULT: FAIL/)
      assert.deepEqual(states(), before)
    } finally {
      child.kill('SIGKILL')
      await server.stop()
    }
  })
}

test('a lost connection after the RTMP All items changed restores them and exits 1', { timeout: 60000 }, async () => {
  const { code, out, server } = await spawnCheck('hub-check-cover.cjs', async ({ server, call }) => {
    let dropped = false
    server.obs.call = async (req, data) => {
      const result = await call(req, data)
      if (!dropped && req === 'TriggerStudioModeTransition') {
        dropped = true
        setTimeout(() => server.dropClients(), 100)
      }
      return result
    }
  }, { HUB_CHECK_POLL_SECS: '0.05', HUB_CHECK_NO_MUTE_WAIT_MS: '100' })
  assert.equal(code, 1, out)
  assert.match(out, /RESULT: FAIL/)
  assert.ok(server.obs.scenes['RTMP All'].every((i) => i.sceneItemEnabled), 'RTMP All items restored')
})

test('a connection lost during the RTMP All item restore reconnects once and restores them', { timeout: 60000 }, async () => {
  const { code, out, server } = await spawnCheck('hub-check-cover.cjs', async ({ server, call }) => {
    let dropped = false
    server.obs.call = async (req, data) => {
      const result = await call(req, data)
      if (!dropped && req === 'SetSceneItemEnabled') {
        dropped = true
        setImmediate(() => server.dropClients())
      }
      return result
    }
  }, { HUB_CHECK_POLL_SECS: '0.05', HUB_CHECK_NO_MUTE_WAIT_MS: '100' })
  assert.equal(code, 0, out)
  assert.match(out, /RESULT: PASS/)
  assert.ok(server.obs.scenes['RTMP All'].every((i) => i.sceneItemEnabled), 'RTMP All items restored')
  assert.ok(server.identifyCount >= 2, `identifyCount ${server.identifyCount}`)
})


test('a fader that moves and comes back during the no-mute wait fails the step', async () => {
  const fake = hub()
  const lines = []
  const result = await runCheck(fake, {
    env: { HUB_CHECK_POLL_SECS: '0.05', HUB_CHECK_NO_MUTE_WAIT_MS: '500' },
    log: (l) => {
      lines.push(l)
      if (/program scene and audio unchanged by the cover/.test(l)) {
        setTimeout(() => { fake.inputs['RTMP 1'].volumeDb = -20 }, 80)
        setTimeout(() => { fake.inputs['RTMP 1'].volumeDb = -6 }, 220)
      }
    },
  })
  assert.equal(result.passed, false, lines.join('\n'))
  assert.match(line(lines, 'does not mute or move a fader'), /^FAIL /)
})

test('SIGINT during the no-mute wait stops it and restores OBS at once', { timeout: 60000 }, async () => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-cover.cjs')],
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '0.05' } })
  let out = ''
  let sentAt = 0
  child.stdout.on('data', (d) => {
    out += d
    if (!sentAt && /program scene and audio unchanged by the cover/.test(out)) {
      sentAt = Date.now()
      setTimeout(() => child.kill('SIGINT'), 100)
    }
  })
  try {
    const code = await new Promise((resolve) => child.on('close', resolve))
    const after = Date.now() - sentAt
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.ok(sentAt > 0, out)
    assert.ok(after < 5000, `restore took ${after} ms after SIGINT`)
    untouched(server.obs)
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
})

test('a lost connection while cover is on restores every fader and exits 1', { timeout: 60000 }, async () => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-cover.cjs')],
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '0.05', HUB_CHECK_NO_MUTE_WAIT_MS: '100' } })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  const call = server.obs.call.bind(server.obs)
  let blurOn = false, dropped = false
  server.obs.call = async (req, data) => {
    const result = await call(req, data)
    if (req === 'SetSourceFilterEnabled' && data.filterName === 'Blur' && data.filterEnabled === true) blurOn = true
    if (blurOn && !dropped && req === 'GetInputVolume' && data.inputName === 'REC 1') {
      dropped = true
      setImmediate(() => server.dropClients())
    }
    return result
  }
  try {
    const code = await new Promise((resolve) => child.on('close', resolve))
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    untouched(server.obs)
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
})

test('a lost connection reconnects once, restores OBS and exits 1', { timeout: 60000 }, async () => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-cover.cjs')],
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '0.05', HUB_CHECK_NO_MUTE_WAIT_MS: '100' } })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  const call = server.obs.call.bind(server.obs)
  let dropped = false
  server.obs.call = async (req, data) => {
    const result = await call(req, data)
    if (!dropped && req === 'SetSourceFilterEnabled' && data.filterName === 'Blur' && data.filterEnabled === true) {
      dropped = true
      setImmediate(() => server.dropClients())
    }
    return result
  }
  try {
    const code = await new Promise((resolve) => child.on('close', resolve))
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.match(out, /FAIL  check ran without an exception  — connection lost/)
    assert.ok(!/interrupted/.test(out), out)
    untouched(server.obs)
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
})

// The real script over a real obs-websocket connection, signalled while it waits in a scene step.
for (const sig of ['SIGINT', 'SIGTERM']) {
  test(`${sig} in the middle of a scene step restores OBS and exits 1`, { timeout: 60000 }, async () => {
    const server = new FakeObsServer()
    server.obs.filters = {}
    await server.start()
    const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-cover.cjs')],
      { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '0.05', HUB_CHECK_NO_MUTE_WAIT_MS: '100' } })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    const call = server.obs.call.bind(server.obs)
    server.obs.call = async (req, data) => {
      const result = await call(req, data)
      if (req === 'TriggerStudioModeTransition') {
        // The signal lands while the check waits for the end event; OBS ends the transition after it.
        setTimeout(() => child.kill(sig), 100)
        setTimeout(() => server.emitEvent('SceneTransitionEnded', {}), 300)
      }
      return result
    }
    try {
      const code = await new Promise((resolve) => child.on('close', resolve))
      assert.equal(code, 1, out)
      assert.match(out, /RESULT: FAIL/)
      untouched(server.obs)
    } finally {
      child.kill('SIGKILL')
      await server.stop()
    }
  })
}

test('a fake OBS that stops answering at any request ends the check, restores or lists what is left, never PASS', { timeout: 120000 }, () => assertSweep('hub-check-cover.cjs'))

test('SIGINT while a request is unanswered ends the check and restores OBS', { timeout: 60000 }, () => assertSigintWhileUnanswered('hub-check-cover.cjs', 'GetSourceFilterList'))

test('a frozen fake that never answers the handshake ends connect and reconnect within the limit', { timeout: 60000 }, async () => {
  await assertFrozenConnect('hub-check-cover.cjs')
  await assertFrozenReconnect('hub-check-cover.cjs')
})

test('SIGINT ends a frozen initial connect', { timeout: 60000 }, () => assertFrozenConnectSigint('hub-check-cover.cjs'))

test('a create that takes effect after the limit is named may still take effect', { timeout: 60000 }, () => assertLateCreate('hub-check-cover.cjs'))

test('a transition that takes effect after the limit is named may still take effect', { timeout: 60000 }, () => assertLateTransition('hub-check-cover.cjs'))

// #57: a Stinger ends seconds after the program has changed. The times here are scaled down.
test('a transition that ends well after the blur has been read still passes', async () => {
  const fake = hub(1500)
  const { result, lines } = await run(fake, { deadlineMs: 5000 })
  assert.equal(result.passed, true, lines.join('\n'))
  untouched(fake)
})

test('a bot that switches the blur on at the end of the transition fails that scene step', async () => {
  const fake = hub(50)
  let ends = 0
  // The second transition is the one the blur must stay off across.
  fake.on('SceneTransitionEnded', () => {
    if (++ends === 2) setTimeout(() => { fake.filters['RTMP 1'].Blur = true }, 300)
  })
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false, lines.join('\n'))
  assert.match(line(lines, '/obs blur state:off holds across a scene change'), /^FAIL .*blur \[\] -> \[RTMP 1\]/)
  untouched(fake)
})

test('a blur that comes on for a moment around the end of the transition fails that scene step', async () => {
  for (const [on, off] of [[200, 600], [0, 1500]]) {
    const fake = hub(50)
    let ends = 0
    fake.on('SceneTransitionEnded', () => {
      if (++ends !== 2) return
      setTimeout(() => { fake.filters['RTMP 1'].Blur = true }, on)
      setTimeout(() => { if ('Blur' in fake.filters['RTMP 1']) fake.filters['RTMP 1'].Blur = false }, off)
    })
    const { result, lines } = await run(fake)
    assert.equal(result.passed, false, lines.join('\n'))
    assert.match(line(lines, '/obs blur state:off holds across a scene change'), /^FAIL /)
    untouched(fake)
  }
})

test('an interruption in the second after the transition ends it at once and restores', async () => {
  const fake = hub(50)
  const stop = new AbortController()
  let ends = 0, stoppedAt = 0, firstWriteMs = null
  fake.on('SceneTransitionEnded', () => { if (++ends === 2) setTimeout(() => { stoppedAt = Date.now(); stop.abort() }, 300) })
  const call = fake.call
  fake.call = (request, data) => {
    if (stoppedAt && firstWriteMs === null && !request.startsWith('Get')) firstWriteMs = Date.now() - stoppedAt
    return call(request, data)
  }
  const { result, lines } = await run(fake, { signal: stop.signal })
  assert.equal(result.passed, false, lines.join('\n'))
  assert.match(line(lines, 'check ran without an exception'), /interrupted/)
  assert.ok(firstWriteMs !== null && firstWriteMs < 400, `the restore began ${firstWriteMs} ms after the interruption`)
  untouched(fake)
})

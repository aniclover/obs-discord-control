// hub-check-cover.cjs against the fake OBS client.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { FakeObsServer } = require('./test/fakes/obs-server.cjs')
const { runCheck } = require('./hub-check-cover.cjs')
const { FakeObs, encodePng } = require('./fake-obs.cjs')

// What OBS announces after a Studio Mode transition. ended: 'late' | 'never' | a delay in ms.
function hub(ended = 0) {
  const fake = new FakeObs()
  fake.filters = {}
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => {
    const out = await call(req, data)
    if (req === 'TriggerStudioModeTransition') {
      setImmediate(() => fake.emit('SceneTransitionStarted', {}))
      setImmediate(() => fake.emit('CurrentProgramSceneChanged', { sceneName: fake.program }))
      if (ended !== 'never') setTimeout(() => fake.emit('SceneTransitionEnded', {}), ended === 'late' ? 400 : ended)
    }
    return out
  }
  return fake
}

async function run(fake, options = {}) {
  const lines = []
  const result = await runCheck(fake, { env: { HUB_CHECK_POLL_SECS: '0.05' }, log: (l) => lines.push(l), ...options })
  return { result, lines }
}
const untouched = (f) => {
  assert.ok(Object.values(f.filters).every((v) => Object.keys(v).length === 0), JSON.stringify(f.filters))
  assert.equal(f.program, 'Scene A')
  assert.equal(f.preview, 'Scene B')
}

test('a good hub passes every step and nothing is left behind', async () => {
  const fake = hub()
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  assert.equal(lines.at(-1), 'RESULT: PASS (19/19 steps)')
  untouched(fake)
})

test('an item without a bounding box fails the cover check before changing filters', async () => {
  const fake = hub()
  const item = fake.scenes['Scene B'][0]
  item.sceneItemTransform = { ...item.sceneItemTransform, boundsType: 'OBS_BOUNDS_NONE' }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.match(line(lines, 'every RTMP All scene item has a bounding box'), /^FAIL .*Scene B \/ RTMP 2/)
  assert.equal(fake.count('CreateSourceFilter'), 0)
  untouched(fake)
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

test('without a transition-ended event both scene steps fail and say so; blur-off cannot pass on blur already off', async () => {
  const fake = hub('never')
  const { result, lines } = await run(fake, { deadlineMs: 700 })
  assert.equal(result.passed, false)
  for (const step of ['blur follows the program', 'a manual off is released']) {
    assert.match(line(lines, step), /^FAIL .*no SceneTransitionEnded from OBS/)
  }
  assert.match(line(lines, 'cover: false switches blur off'), /^FAIL .*blur before \[\]/)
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
  assert.equal(writes[0], 'SetCurrentProgramScene', writes.join())
  assert.ok(writes.slice(1).every((r) => r === 'RemoveSourceFilter'), writes.join())
})

test('the manager reconnect timer does not fire while a slow restore runs after a drop', { timeout: 60000 }, async () => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-cover.cjs')],
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '3', HUB_CHECK_REQUEST_TIMEOUT_MS: '10000' } })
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
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '3' } })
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

test('a lost connection reconnects once, restores OBS and exits 1', { timeout: 60000 }, async () => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-cover.cjs')],
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '0.05' } })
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
      { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '0.05' } })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    const call = server.obs.call.bind(server.obs)
    server.obs.call = async (req, data) => {
      const result = await call(req, data)
      if (req === 'TriggerStudioModeTransition') setTimeout(() => child.kill(sig), 100) // no ended event: it is waiting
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

const REQUEST_TYPES = ['GetStreamStatus', 'GetRecordStatus', 'GetCurrentProgramScene', 'GetCurrentPreviewScene',
  'GetSceneItemList', 'GetSourceFilterList', 'GetSceneList', 'GetSourceScreenshot', 'GetVideoSettings', 'GetGroupList',
  'CreateSourceFilter', 'SetSourceFilterEnabled', 'SetCurrentPreviewScene', 'TriggerStudioModeTransition',
  'GetInputVolume', 'GetInputMute', 'GetInputSettings', 'GetMediaInputStatus', 'RemoveSourceFilter']

const pool = async (items, limit, fn) => {
  const results = []
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i])
    }
  }))
  return results
}

const spawnCover = async (setup, env = {}) => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-cover.cjs')],
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '0.05', ...env } })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  const call = server.obs.call.bind(server.obs)
  await setup({ server, child, call })
  try {
    const code = await new Promise((resolve) => child.on('close', resolve))
    return { code, out, server }
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
}
const isUntouched = (f) =>
  Object.values(f.filters).every((v) => Object.keys(v).length === 0) && f.program === 'Scene A' && f.preview === 'Scene B'

test('a fake OBS that stops answering at any request ends the check, restores or lists what is left, never PASS', { timeout: 120000 }, async () => {
  const results = await pool(REQUEST_TYPES, 4, async (type) => {
    const { code, out, server } = await spawnCover(async ({ server, call }) => {
      let stopped = false
      server.obs.call = async (req, data) => {
        if (!stopped && req === type) stopped = true
        if (stopped) return new Promise(() => {})
        return call(req, data)
      }
    }, { HUB_CHECK_REQUEST_TIMEOUT_MS: '150' })
    return { type, code, out, server }
  })
  for (const { type, code, out, server } of results) {
    assert.equal(code, 1, `${type}: ${out}`)
    assert.match(out, /RESULT: FAIL/, `${type}: ${out}`)
    assert.ok(!/RESULT: PASS/.test(out), `${type}: ${out}`)
    assert.ok(isUntouched(server.obs) || /FAIL  still changed in OBS/.test(out), `${type}: ${out}`)
  }
})

test('SIGINT while a request is unanswered ends the check and restores OBS', { timeout: 60000 }, async () => {
  let killedAt = null
  const { code, out, server } = await spawnCover(async ({ server, child, call }) => {
    let hung = false
    server.obs.call = async (req, data) => {
      if (!hung && req === 'GetSourceFilterList') {
        hung = true
        setTimeout(() => { killedAt = Date.now(); child.kill('SIGINT') }, 50)
        return new Promise(() => {})
      }
      return call(req, data)
    }
  }, { HUB_CHECK_REQUEST_TIMEOUT_MS: '150' })
  const elapsed = Date.now() - killedAt
  assert.equal(code, 1, out)
  assert.match(out, /RESULT: FAIL/)
  assert.ok(!/RESULT: PASS/.test(out), out)
  assert.ok(elapsed < 3000, `took ${elapsed} ms`)
  untouched(server.obs)
})

// Shared harness for the hub-check blur and cover tests: spawns a real script against the fake OBS server.
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { FakeObsServer } = require('./fakes/obs-server.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const REQUEST_TYPES = ['GetStreamStatus', 'GetRecordStatus', 'GetCurrentProgramScene', 'GetCurrentPreviewScene',
  'GetSceneItemList', 'GetSourceFilterList', 'GetSceneList', 'GetSourceScreenshot', 'GetVideoSettings', 'GetGroupList',
  'CreateSourceFilter', 'SetSourceFilterEnabled', 'SetSceneItemEnabled', 'SetCurrentPreviewScene',
  'TriggerStudioModeTransition', 'GetInputVolume', 'GetInputMute', 'GetInputSettings', 'GetMediaInputStatus',
  'RemoveSourceFilter']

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

const isUntouched = (f) =>
  Object.values(f.filters).every((v) => Object.keys(v).length === 0) &&
  (f.scenes['RTMP All'] ?? []).every((i) => i.sceneItemEnabled === true) &&
  f.program === 'Scene A' && f.preview === 'Scene B'

function launch(script, server, env) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', script)], {
    env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url, HUB_CHECK_POLL_SECS: '0.05', HUB_CHECK_NO_MUTE_WAIT_MS: '100', ...env }
  })
  const out = { text: '' }
  child.stdout.on('data', (d) => { out.text += d })
  return { child, out }
}

const waitClose = (child, ms = 30000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('child did not exit')) }, ms)
  child.on('close', (code) => { clearTimeout(timer); resolve(code) })
})

const spawnCheck = async (script, setup, env = {}, waitMs = 30000) => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const rawCall = server.obs.call.bind(server.obs)
  server.obs.call = async (req, data) => {
    const result = await rawCall(req, data)
    if (req === 'TriggerStudioModeTransition') {
      // Another client changes the RTMP All items during the run.
      for (const item of server.obs.scenes['RTMP All'] ?? []) item.sceneItemEnabled = false
      setImmediate(() => server.emitEvent('SceneTransitionEnded', {}))
    }
    return result
  }
  const call = server.obs.call.bind(server.obs)
  const { child, out } = launch(script, server, env)
  await setup({ server, child, call })
  try {
    const code = await waitClose(child, waitMs)
    return { code, out: out.text, server }
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
}

async function assertSweep(script) {
  const healthy = await spawnCheck(script, async () => {})
  assert.equal(healthy.code, 0, healthy.out)
  assert.match(healthy.out, /RESULT: PASS/)
  const results = await pool(REQUEST_TYPES, 4, async (type) => {
    const { code, out, server } = await spawnCheck(script, async ({ server, call }) => {
      let stopped = false
      server.obs.call = async (req, data) => {
        if (!stopped && req === type) stopped = true
        if (stopped) return new Promise(() => {})
        return call(req, data)
      }
    }, { HUB_CHECK_REQUEST_TIMEOUT_MS: '150' }, 60000)
    return { type, code, out, server }
  })
  for (const { type, code, out, server } of results) {
    assert.equal(code, 1, `${type}: ${out}`)
    assert.match(out, /RESULT: FAIL/, `${type}: ${out}`)
    assert.ok(!/RESULT: PASS/.test(out), `${type}: ${out}`)
    assert.ok(isUntouched(server.obs) || /FAIL  still changed in OBS/.test(out), `${type}: ${out}`)
  }
}

async function assertSigintWhileUnanswered(script, target) {
  let killedAt = null
  const { code, out, server } = await spawnCheck(script, async ({ server, child, call }) => {
    let hung = false
    server.obs.call = async (req, data) => {
      if (!hung && req === target) {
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
  assert.ok(isUntouched(server.obs), out)
}

async function assertFrozenConnect(script) {
  const server = new FakeObsServer()
  server.frozen = true
  await server.start()
  const { child, out } = launch(script, server, { HUB_CHECK_REQUEST_TIMEOUT_MS: '150' })
  try {
    const code = await waitClose(child, 5000)
    assert.equal(code, 1, out.text)
    assert.match(out.text, /FAIL  connected over obs-websocket/)
    assert.match(out.text, /RESULT: FAIL/)
    assert.ok(!/RESULT: PASS/.test(out.text))
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
}

async function assertFrozenConnectSigint(script) {
  const server = new FakeObsServer()
  server.frozen = true
  await server.start()
  const { child, out } = launch(script, server, { HUB_CHECK_REQUEST_TIMEOUT_MS: '10000' })
  try {
    for (let i = 0; i < 50 && server.clientCount === 0; i++) await sleep(20)
    assert.ok(server.clientCount > 0, 'the check connected')
    const killedAt = Date.now()
    child.kill('SIGINT')
    const code = await waitClose(child, 3000)
    assert.equal(code, 1, out.text)
    assert.match(out.text, /RESULT: FAIL/)
    assert.ok(Date.now() - killedAt < 2500, `took ${Date.now() - killedAt} ms`)
    assert.ok(!/RESULT: PASS/.test(out.text))
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
}

async function assertFrozenReconnect(script) {
  const t0 = Date.now()
  const { code, out, server } = await spawnCheck(script, async ({ server, call }) => {
    let frozen = false
    server.obs.call = async (req, data) => {
      if (!frozen && req === 'SetSourceFilterEnabled') {
        frozen = true
        server.frozen = true
        return new Promise(() => {})
      }
      return call(req, data)
    }
  }, { HUB_CHECK_REQUEST_TIMEOUT_MS: '150' })
  assert.equal(code, 1, out)
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`)
  assert.match(out, /RESULT: FAIL/)
  assert.ok(!/RESULT: PASS/.test(out), out)
  assert.match(out, /FAIL  still changed in OBS/)
  assert.match(out, /source "RTMP 1" filter "Blur"/)
  assert.ok(!/PASS .*restored/.test(out), out)
  assert.ok(!isUntouched(server.obs))
}

async function assertLateCreate(script) {
  let landed
  const late = new Promise((resolve) => { landed = resolve })
  const { code, out, server } = await spawnCheck(script, async ({ server, call }) => {
    let delayed = false
    server.obs.call = async (req, data) => {
      if (!delayed && req === 'CreateSourceFilter' && data.sourceName === 'RTMP 1' && data.filterName === 'Blur') {
        delayed = true
        await sleep(1000)
        const result = await call(req, data)
        landed()
        return result
      }
      return call(req, data)
    }
  }, { HUB_CHECK_REQUEST_TIMEOUT_MS: '150' })
  await late
  assert.equal(code, 1, out)
  assert.match(out, /RESULT: FAIL/)
  assert.ok(!/RESULT: PASS/.test(out), out)
  assert.match(out, /FAIL  CreateSourceFilter "Blur" on "RTMP 1"  — may still take effect: check it/)
  assert.ok(!/PASS .*restored/.test(out), out)
  assert.ok(server.requestsOf('RemoveSourceFilter', (d) => d.sourceName === 'RTMP 1' && d.filterName === 'Blur').length > 0, out)
  assert.equal(server.obs.filters['RTMP 1']?.Blur, true, 'the late create landed')
}

async function assertLateTransition(script) {
  let landed
  const late = new Promise((resolve) => { landed = resolve })
  const { code, out, server } = await spawnCheck(script, async ({ server, call }) => {
    let delayed = false
    server.obs.call = async (req, data) => {
      if (!delayed && req === 'TriggerStudioModeTransition') {
        delayed = true
        await sleep(1000)
        const result = await call(req, data)
        landed()
        return result
      }
      return call(req, data)
    }
  }, { HUB_CHECK_REQUEST_TIMEOUT_MS: '150' })
  await late
  assert.equal(code, 1, out)
  assert.match(out, /RESULT: FAIL/)
  assert.ok(!/RESULT: PASS/.test(out), out)
  assert.match(out, /FAIL  TriggerStudioModeTransition  — may still take effect: check it/)
  assert.ok(!/PASS .*restored/.test(out), out)
  assert.equal(server.obs.program, 'Scene A', 'the late transition was put back')
  assert.equal(server.obs.preview, 'Scene B')
}

module.exports = {
  spawnCheck, assertSweep, assertSigintWhileUnanswered, assertFrozenConnect, assertFrozenConnectSigint,
  assertFrozenReconnect, assertLateCreate, assertLateTransition, isUntouched
}

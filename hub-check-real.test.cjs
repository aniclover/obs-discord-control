// Check 1 with the real ObsManager and a real obs-websocket client over the fake OBS server: exit paths.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { FakeObsServer } = require('./test/fakes/obs-server.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const ROOT = __dirname
const CHILD = `
const { main } = require(${JSON.stringify(path.join(ROOT, 'hub-check.cjs'))})
const { ObsManager } = require(${JSON.stringify(path.join(ROOT, 'obs.cjs'))})
main({
  meterWindowMs: 40,
  settleWaitMs: 10,
  mediaRestoreWaitMs: 30,
  createManager: (nconf) => {
    const manager = new ObsManager(nconf, null)
    manager.transitionCrossfadeDurationSecs = Number(process.env.CHECK_XF ?? 0.05)
    manager.transitionVisualDelaySecs = Number(process.env.CHECK_VD ?? 0)
    return manager
  }
})
`

async function startFake({ transitionMs = 0 } = {}) {
  const server = new FakeObsServer()
  const obs = server.obs
  obs.inputs.Master = {
    volumeDb: 0, muted: false, mediaState: 'OBS_MEDIA_STATE_NONE', settings: {}, transform: {}
  }
  obs.scenes['RTMP All'].find((item) => item.sourceName === 'RTMP 2').sceneItemEnabled = false
  obs.filters = { 'RTMP 1': { Blur: true }, 'RTMP 2': { Blur: false }, 'REC 1': { Blur: false } }
  obs.inputs['RTMP 2'].muted = true
  let activeUntil = 0
  const base = obs.call.bind(obs)
  obs.call = async (req, data) => {
    if (req === 'TriggerStudioModeTransition') {
      if (Date.now() < activeUntil) return {}
      const oldProgram = obs.program
      obs.program = obs.preview
      obs.emit('obsEvent', 'CurrentProgramSceneChanged', { sceneName: obs.program })
      activeUntil = Date.now() + transitionMs
      const end = () => {
        obs.preview = oldProgram
        obs.emit('obsEvent', 'CurrentPreviewSceneChanged', { sceneName: oldProgram })
        obs.emit('obsEvent', 'SceneTransitionEnded', { transitionName: 'Fade' })
      }
      if (transitionMs) setTimeout(end, transitionMs)
      else setImmediate(end)
      return {}
    }
    return base(req, data)
  }
  const meters = setInterval(() => {
    const level = (name) => {
      const input = obs.inputs[name]
      const audible = input.mediaState.endsWith('PLAYING') && !input.muted && input.volumeDb > -100
      return audible ? 10 ** (input.volumeDb / 20) * 0.5 : 0
    }
    const inputs = ['RTMP 1', 'RTMP 2', 'REC 1'].map((name) => [name, level(name)])
    inputs.push(['Master', Math.max(...inputs.map(([, value]) => value))])
    server.emitEvent('InputVolumeMeters', {
      inputs: inputs.map(([inputName, value]) => ({ inputName, inputLevelsMul: [[value, value, value]] }))
    })
  }, 20)
  await server.start()
  const snapshot = () => ({
    program: obs.program,
    preview: obs.preview,
    items: Object.fromEntries(obs.scenes['RTMP All'].map((item) => [item.sourceName, item.sceneItemEnabled])),
    faders: Object.fromEntries(Object.entries(obs.inputs).map(([name, input]) => [name, Number(input.volumeDb.toFixed(1))])),
    mutes: Object.fromEntries(Object.entries(obs.inputs).map(([name, input]) => [name, input.muted])),
    media: Object.fromEntries(Object.entries(obs.inputs).map(([name, input]) => [name, input.mediaState])),
    filters: JSON.parse(JSON.stringify(obs.filters))
  })
  return {
    server, obs, snapshot,
    stop() { clearInterval(meters) }
  }
}

function runChild(server, { cwd, env = {}, setup } = {}) {
  const child = spawn(process.execPath, ['-e', CHILD], {
    cwd,
    env: {
      PATH: process.env.PATH,
      OBS_HUB_WS_ADDRESS: server.url,
      HUB_CHECK_REQUEST_TIMEOUT_MS: '1500',
      ...env
    }
  })
  let out = ''
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { out += chunk })
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('child did not exit: ' + out))
    }, 20000)
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }) })
  })
  setup?.(child, server)
  return done
}

async function withRun(options, fn) {
  const fake = await startFake(options)
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-check-real-'))
  try {
    return await fn({ ...fake, cwd })
  } finally {
    fake.stop()
    await fake.server.stop()
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

test('a real manager restores everything after SIGINT during a 600 ms transition', { timeout: 30000 }, async () => {
  await withRun({ transitionMs: 600 }, async ({ server, snapshot, cwd }) => {
    const before = snapshot()
    const { code, out } = await runChild(server, {
      cwd,
      env: { CHECK_XF: '0.05', CHECK_VD: '0' },
      setup(child, srv) {
        let killed = false
        const call = srv.obs.call.bind(srv.obs)
        srv.obs.call = async (req, data) => {
          if (!killed && req === 'TriggerStudioModeTransition') {
            killed = true
            setTimeout(() => child.kill('SIGINT'), 80)
          }
          return call(req, data)
        }
      }
    })
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.match(out, /PASS  program and preview scenes restored/)
    assert.deepEqual(snapshot(), before)
  })
})

test('a real manager restores when SIGINT lands while GetStudioModeEnabled is unanswered', { timeout: 30000 }, async () => {
  await withRun({}, async ({ server, snapshot, cwd }) => {
    const before = snapshot()
    const { code, out } = await runChild(server, {
      cwd,
      setup(child, srv) {
        let hung = false
        const call = srv.obs.call.bind(srv.obs)
        srv.obs.call = async (req, data) => {
          if (!hung && req === 'GetStudioModeEnabled') {
            hung = true
            setTimeout(() => child.kill('SIGINT'), 30)
            return new Promise(() => {})
          }
          return call(req, data)
        }
      }
    })
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.deepEqual(snapshot(), before)
  })
})

test('a real manager restores when Reidentify is unanswered and SIGINT arrives', { timeout: 30000 }, async () => {
  await withRun({}, async ({ server, snapshot, cwd }) => {
    const before = snapshot()
    let killed = false
    server.noReidentify = true
    server.onReid = () => {
      if (!killed) { killed = true; setTimeout(() => server.child?.kill('SIGINT'), 30) }
    }
    const { code, out } = await runChild(server, {
      cwd,
      setup(child) { server.child = child }
    })
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.deepEqual(snapshot(), before)
  })
})

test('a real manager restores when SIGINT lands while GetInputList is unanswered', { timeout: 30000 }, async () => {
  await withRun({}, async ({ server, snapshot, cwd }) => {
    const before = snapshot()
    const { code, out } = await runChild(server, {
      cwd,
      setup(child, srv) {
        let hung = false
        const call = srv.obs.call.bind(srv.obs)
        srv.obs.call = async (req, data) => {
          if (!hung && req === 'GetInputList') {
            hung = true
            setTimeout(() => child.kill('SIGINT'), 30)
            return new Promise(() => {})
          }
          return call(req, data)
        }
      }
    })
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.deepEqual(snapshot(), before)
  })
})

test('a real manager waits for an in-flight transition trigger before restoring', { timeout: 30000 }, async () => {
  await withRun({}, async ({ server, snapshot, cwd }) => {
    const before = snapshot()
    const { code, out } = await runChild(server, {
      cwd,
      env: { CHECK_XF: '0.05', CHECK_VD: '0' },
      setup(child, srv) {
        let delayed = false
        const call = srv.obs.call.bind(srv.obs)
        srv.obs.call = async (req, data) => {
          if (!delayed && req === 'TriggerStudioModeTransition') {
            delayed = true
            setTimeout(() => child.kill('SIGINT'), 30)
            await sleep(300)
          }
          return call(req, data)
        }
      }
    })
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.deepEqual(snapshot(), before)
  })
})

test('a real manager waits for an in-flight fade write before restoring', { timeout: 30000 }, async () => {
  await withRun({}, async ({ server, snapshot, cwd }) => {
    const before = snapshot()
    const { code, out } = await runChild(server, {
      cwd,
      env: { CHECK_XF: '0.5', CHECK_VD: '0.2' },
      setup(child, srv) {
        let delayed = false
        let writes = 0
        const call = srv.obs.call.bind(srv.obs)
        srv.obs.call = async (req, data) => {
          if (!delayed && req === 'SetInputVolume' && ++writes === 15) {
            delayed = true
            setTimeout(() => child.kill('SIGINT'), 30)
            await sleep(300)
          }
          return call(req, data)
        }
      }
    })
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.deepEqual(snapshot(), before)
  })
})

test('a real manager leaves the bot state files alone and restores the Blur filter on a full run', { timeout: 30000 }, async () => {
  await withRun({}, async ({ server, snapshot, cwd }) => {
    const before = snapshot()
    const blurState = '{"on":true,"scene":"Scene A","source":"manual"}'
    const muteState = '{"on":true,"scene":"Scene A","source":"manual"}'
    fs.writeFileSync(path.join(cwd, 'blur-state.json'), blurState)
    fs.writeFileSync(path.join(cwd, 'mute-state.json'), muteState)
    const { code, out } = await runChild(server, { cwd, env: { CHECK_XF: '0.5', CHECK_VD: '0.2' } })
    assert.equal(code, 0, out)
    assert.match(out, /RESULT: PASS/)
    assert.deepEqual(snapshot(), before)
    assert.equal(fs.readFileSync(path.join(cwd, 'blur-state.json'), 'utf8'), blurState)
    assert.equal(fs.readFileSync(path.join(cwd, 'mute-state.json'), 'utf8'), muteState)
    assert.deepEqual(fs.readdirSync(cwd).sort(), ['blur-state.json', 'mute-state.json'])
  })
})

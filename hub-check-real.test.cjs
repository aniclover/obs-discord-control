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
  createManager: (nconf, options) => {
    const manager = new ObsManager(nconf, null, options)
    manager.transitionCrossfadeDurationSecs = Number(process.env.CHECK_XF ?? 0.05)
    manager.transitionVisualDelaySecs = Number(process.env.CHECK_VD ?? 0)
    return manager
  }
})
`

async function startFake({ transitionMs = 0, cursorAlwaysOne = false, inputPeak = 0.5, unlistSilent = false } = {}) {
  const server = new FakeObsServer()
  const obs = server.obs
  obs.inputs.Master = {
    volumeDb: 0, muted: false, mediaState: 'OBS_MEDIA_STATE_NONE', settings: {}, transform: {}
  }
  obs.scenes['RTMP All'].find((item) => item.sourceName === 'RTMP 2').sceneItemEnabled = false
  obs.filters = { 'RTMP 1': { Blur: true }, 'RTMP 2': { Blur: false }, 'REC 1': { Blur: false } }
  obs.inputs['RTMP 2'].muted = true
  obs.out = obs.program
  let active = false
  let swap = null
  // OBS Studio Mode: the requested program is reported at once, a second transition is ignored while one
  // runs, and when the transition ends the preview becomes the scene that was in program before it.
  const setProgram = (sceneName) => {
    const last = obs.program
    obs.program = sceneName
    if (last !== obs.preview) swap = last
    if (active) return {}
    active = true
    obs.emit('obsEvent', 'SceneTransitionStarted', { transitionName: 'Fade' })
    const end = () => {
      if (swap) {
        obs.preview = swap
        obs.emit('obsEvent', 'CurrentPreviewSceneChanged', { sceneName: swap })
      }
      swap = null
      active = false
      obs.out = sceneName
      obs.emit('obsEvent', 'SceneTransitionEnded', { transitionName: 'Fade' })
      obs.emit('obsEvent', 'CurrentProgramSceneChanged', { sceneName: obs.program })
    }
    setTimeout(end, transitionMs || 16)
    return {}
  }
  const base = obs.call.bind(obs)
  obs.call = async (req, data) => {
    if (req === 'TriggerStudioModeTransition') return setProgram(obs.preview)
    if (req === 'SetCurrentProgramScene') return setProgram(data.sceneName)
    if (req === 'GetCurrentSceneTransitionCursor') {
      return { transitionCursor: cursorAlwaysOne || !active ? 1 : 0.5 }
    }
    return base(req, data)
  }
  const meters = setInterval(() => {
    const level = (name) => {
      const input = obs.inputs[name]
      const audible = input.mediaState.endsWith('PLAYING') && !input.muted && input.volumeDb > -100
      return audible ? 10 ** (input.volumeDb / 20) * 0.5 : 0
    }
    // Index 2, before the fader: whatever plays has it, at any fader level.
    const before = (name) => obs.inputs[name].mediaState.endsWith('PLAYING') ? inputPeak : 0
    const inputs = ['RTMP 1', 'RTMP 2', 'REC 1'].map((name) => [name, level(name), before(name)])
      .filter(([name]) => !(unlistSilent && obs.inputs[name].volumeDb <= -100))
    const master = Math.max(0, ...inputs.map(([, value]) => value))
    inputs.push(['Master', master, master])
    server.emitEvent('InputVolumeMeters', {
      inputs: inputs.map(([inputName, value, pre]) => ({ inputName, inputLevelsMul: [[value, value, pre]] }))
    })
  }, 20)
  await server.start()
  const snapshot = () => ({
    out: obs.out,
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
    async waitForIdle() {
      const limit = Math.ceil(transitionMs / 20) + 100
      for (let i = 0; i < limit && active; i++) await sleep(20)
      await sleep(30)
    },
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
    }, 60000)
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
  await withRun({ transitionMs: 600 }, async ({ server, snapshot, cwd, waitForIdle }) => {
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
    await waitForIdle()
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

test('a real manager restores after a connection drop inside a 600 ms transition', { timeout: 30000 }, async () => {
  await withRun({ transitionMs: 600 }, async ({ server, snapshot, cwd, waitForIdle }) => {
    const before = snapshot()
    const { code, out } = await runChild(server, {
      cwd,
      env: { CHECK_XF: '0.05', CHECK_VD: '0' },
      setup(child, srv) {
        let dropped = false
        const call = srv.obs.call.bind(srv.obs)
        srv.obs.call = async (req, data) => {
          const result = await call(req, data)
          if (!dropped && req === 'TriggerStudioModeTransition') {
            dropped = true
            setTimeout(() => srv.dropClients(), 100)
          }
          return result
        }
      }
    })
    await waitForIdle()
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.match(out, /PASS  program and preview scenes restored/)
    assert.deepEqual(snapshot(), before)
  })
})

test('a real manager restores after a connection drop inside a 600 ms override transition', { timeout: 30000 }, async () => {
  await withRun({ transitionMs: 600, cursorAlwaysOne: true }, async ({ server, snapshot, cwd, waitForIdle }) => {
    const before = snapshot()
    const { code, out } = await runChild(server, {
      cwd,
      env: { CHECK_XF: '0.05', CHECK_VD: '0' },
      setup(child, srv) {
        let dropped = false
        const call = srv.obs.call.bind(srv.obs)
        srv.obs.call = async (req, data) => {
          const result = await call(req, data)
          if (!dropped && req === 'TriggerStudioModeTransition') {
            dropped = true
            setTimeout(() => srv.dropClients(), 100)
          }
          return result
        }
      }
    })
    await waitForIdle()
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.match(out, /PASS  program and preview scenes restored/)
    assert.deepEqual(snapshot(), before)
  })
})

test('a real manager waits out a long override transition after SIGINT', { timeout: 60000 }, async () => {
  await withRun({ transitionMs: 9500, cursorAlwaysOne: true }, async ({ server, snapshot, cwd, waitForIdle }) => {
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
    await waitForIdle()
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.match(out, /PASS  program and preview scenes restored/)
    assert.deepEqual(snapshot(), before)
  })
})

test('a real manager restores after a drop during a transition that ends before the reconnect', { timeout: 60000 }, async () => {
  await withRun({ transitionMs: 600 }, async ({ server, snapshot, cwd, waitForIdle }) => {
    const before = snapshot()
    const { code, out } = await runChild(server, {
      cwd,
      env: { CHECK_XF: '0.05', CHECK_VD: '0' },
      setup(child, srv) {
        let dropped = false
        const call = srv.obs.call.bind(srv.obs)
        srv.obs.call = async (req, data) => {
          const result = await call(req, data)
          if (!dropped && req === 'TriggerStudioModeTransition') {
            dropped = true
            setTimeout(() => { srv.helloDelayMs = 800; srv.dropClients() }, 100)
          }
          return result
        }
      }
    })
    await waitForIdle()
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.match(out, /PASS  program and preview scenes restored/)
    assert.deepEqual(snapshot(), before)
  })
})

test('a real manager restores after a drop during its own scene transition without a false FAIL', { timeout: 60000 }, async () => {
  await withRun({ transitionMs: 600 }, async ({ server, snapshot, cwd, waitForIdle }) => {
    const before = snapshot()
    const { code, out } = await runChild(server, {
      cwd,
      env: { CHECK_XF: '0.05', CHECK_VD: '0' },
      setup(child, srv) {
        let dropped = false
        const call = srv.obs.call.bind(srv.obs)
        srv.obs.call = async (req, data) => {
          const result = await call(req, data)
          if (!dropped && req === 'SetCurrentProgramScene') {
            dropped = true
            setTimeout(() => { srv.helloDelayMs = 800; srv.dropClients() }, 100)
          }
          return result
        }
      }
    })
    await waitForIdle()
    assert.equal(code, 0, out)
    assert.match(out, /RESULT: PASS/)
    assert.match(out, /PASS  program and preview scenes restored/)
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
    let delayedApplied
    const applied = new Promise((resolve) => { delayedApplied = resolve })
    let appliedNow = false
    const { code, out } = await runChild(server, {
      cwd,
      env: { CHECK_XF: '0.5', CHECK_VD: '0.2' },
      setup(child, srv) {
        let delayed = false
        let writes = 0
        const call = srv.obs.call.bind(srv.obs)
        srv.obs.call = async (req, data) => {
          if (!delayed && req === 'SetInputVolume' && data.inputVolumeDb < -20 && ++writes === 1) {
            delayed = true
            setTimeout(() => child.kill('SIGINT'), 30)
            await sleep(300)
            const result = await call(req, data)
            appliedNow = true
            delayedApplied()
            return result
          }
          return call(req, data)
        }
      }
    })
    await Promise.race([applied, sleep(2000)])
    assert.equal(appliedNow, true, 'the delayed fade write was not reached')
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

const STEP = 'preview source at -inf reports an input peak before the fader'

for (const [name, options, local, passes, line] of [
  ['a live source', {}, false, true, `PASS  ${STEP} \\(live source\\)`],
  ['a recording', {}, true, true, `PASS  ${STEP} \\(recording\\)`],
  ['a source with no input peak', { inputPeak: 0 }, false, false, `FAIL  ${STEP} \\(live source\\).*input peak -inf dBFS`],
  ['a source OBS does not list', { unlistSilent: true }, false, false, `FAIL  ${STEP} \\(live source\\).*OBS sends no level for this source`],
]) {
  test(`#60 the hub check reads the input peak of ${name} at -inf`, { timeout: 60000 }, async () => {
    await withRun(options, async ({ server, cwd, snapshot }) => {
      server.obs.inputs['RTMP 1'].settings.is_local_file = local
      const before = snapshot()
      const { code, out } = await runChild(server, { cwd, env: { CHECK_XF: '0.5', CHECK_VD: '0.2' } })
      assert.match(out, new RegExp(line))
      assert.equal(code, passes ? 0 : 1, out)
      assert.deepEqual(snapshot(), before)
    })
  })
}

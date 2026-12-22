// hub-check-cover.cjs against the fake OBS client.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { FakeObsServer } = require('./test/fakes/obs-server.cjs')
const { runCheck } = require('./hub-check-cover.cjs')
const { FakeObs } = require('./fake-obs.cjs')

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

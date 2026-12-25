// #61: "RTMP All" ends with exactly the media sources of program and preview switched on.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const PROGRAM_A_PREVIEW_B = { 'RTMP 1': true, 'RTMP 2': true, 'REC 1': false }

/** A connected manager over the fake OBS: "Scene A" (RTMP 1) on program, "Scene B" (RTMP 2) in preview. */
async function studio(t, { requestTimeoutMs, rtmpRetryMs = 20, setup } = {}) {
  const logs = []
  t.mock.method(console, 'log', (line) => { logs.push(String(line)) })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtmp-all-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json') }
  const fake = new FakeObs()
  fake.scenes['Scene C'] = [SRC('REC 1')]
  const call = fake.call.bind(fake)
  // hook(req, data, call) may hold, fail or follow a request
  let hook = null
  fake.call = (req, data = {}) => hook ? hook(req, data, call) : call(req, data)
  const m = new ObsManager({ get: (key) => conf[key] }, null,
    { client: fake, autoConnect: false, requestTimeoutMs, rtmpRetryMs, reconnectIntervalMs: 3600_000 })
  t.after(() => {
    m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const item = (name) => fake.scenes['RTMP All'].find((i) => i.sourceName === name)
  const states = () => Object.fromEntries(fake.scenes['RTMP All'].map((i) => [i.sourceName, i.sceneItemEnabled]))
  /** Until no request has been made for a while. */
  const idle = async () => {
    let count = -1
    while (count !== fake.log.length) {
      count = fake.log.length
      await sleep(80)
    }
  }
  const show = (side, sceneName) => {
    fake[side] = sceneName
    fake.emit(side === 'program' ? 'CurrentProgramSceneChanged' : 'CurrentPreviewSceneChanged', { sceneName })
  }
  const writes = (from = 0) => fake.log.slice(from).filter(([r]) => r === 'SetSceneItemEnabled').map(([, d]) => d)
  const isWrite = (req, data, name) => req === 'SetSceneItemEnabled' && data.sceneItemId === item(name).sceneItemId
  setup?.(fake)
  await m.connectNow()
  await idle()
  assert.deepEqual(states(), PROGRAM_A_PREVIEW_B)
  return { m, fake, logs, item, states, idle, show, writes, isWrite, setHook: (h) => { hook = h } }
}

const items = (s, name) => s.fake.scenes['RTMP All'].filter((i) => i.sourceName === name)
const on = (s, name) => items(s, name).map((i) => i.sceneItemEnabled)

test('#61 an item added after connect is switched on when its source enters, and off when it leaves', async (t) => {
  const s = await studio(t)
  s.fake.inputs.Late = { ...s.fake.inputs['REC 1'] }
  s.fake.scenes['RTMP All'].push({ ...SRC('Late'), sceneItemId: 40, sceneItemEnabled: false })
  s.fake.scenes.Late = [SRC('Late')]
  s.show('preview', 'Late')
  await s.idle()
  assert.deepEqual(on(s, 'Late'), [true])
  s.show('preview', 'Scene B')
  await s.idle()
  assert.deepEqual(on(s, 'Late'), [false])
})

test('#61 an item removed and added again with a new id is switched with its source', async (t) => {
  const s = await studio(t)
  const [item] = items(s, 'REC 1')
  item.sceneItemId = 41
  item.sceneItemEnabled = true
  s.show('preview', 'Scene B')
  await s.idle()
  assert.deepEqual(on(s, 'REC 1'), [false])
  s.show('preview', 'Scene C')
  await s.idle()
  assert.deepEqual(on(s, 'REC 1'), [true])
})

test('#61 every item of a source is switched, not only the last', async (t) => {
  const s = await studio(t, { setup: (fake) => fake.scenes['RTMP All'].push({ ...SRC('REC 1'), sceneItemId: 42 }) })
  assert.deepEqual(on(s, 'REC 1'), [false, false])
  s.show('preview', 'Scene C')
  await s.idle()
  assert.deepEqual(on(s, 'REC 1'), [true, true])
  s.show('preview', 'Scene B')
  await s.idle()
  assert.deepEqual(on(s, 'REC 1'), [false, false])
})

test('#61 a scene change reads the item list once and no level of an "RTMP All" source', async (t) => {
  const s = await studio(t)
  const from = s.fake.log.length
  s.show('preview', 'Scene C')
  await s.idle()
  const since = s.fake.log.slice(from)
  assert.equal(since.filter(([r, d]) => r === 'GetSceneItemList' && d.sceneName === 'RTMP All').length, 1)
  assert.deepEqual(since.filter(([r]) => r === 'GetInputVolume').map(([, d]) => d.inputName), ['REC 1'])
})

test('#61 when the item list cannot be read, nothing is switched', async (t) => {
  const s = await studio(t)
  s.setHook((req, data, call) => req === 'GetSceneItemList' && data.sceneName === 'RTMP All'
    ? Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 })) : call(req, data))
  const from = s.fake.log.length
  s.show('preview', 'Scene C')
  await s.idle()
  assert.deepEqual(s.writes(from), [])
})

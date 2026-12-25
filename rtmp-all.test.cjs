// #61: "RTMP All" ends with exactly the media sources of program and preview switched on.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')
const { CommandManager } = require('./commands.cjs')
const { FakeChannel } = require('./test/fakes/discord.cjs')
const { waitFor } = require('./test/helpers.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const PROGRAM_A_PREVIEW_B = { 'RTMP 1': true, 'RTMP 2': true, 'REC 1': false }

/** A connected manager over the fake OBS: "Scene A" (RTMP 1) on program, "Scene B" (RTMP 2) in preview. */
async function studio(t, { requestTimeoutMs, rtmpRetryMs = 20, setup, connected = PROGRAM_A_PREVIEW_B } = {}) {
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
  assert.deepEqual(states(), connected)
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

test('#61 one scene change reads the item list at the start and reads it back once; then nothing', async (t) => {
  const s = await studio(t)
  const from = s.fake.log.length
  s.show('preview', 'Scene C')
  await s.idle()
  const since = s.fake.log.slice(from)
  // The fader pass of #62, the sync and its read-back.
  assert.equal(since.filter(([r, d]) => r === 'GetSceneItemList' && d.sceneName === 'RTMP All').length, 3)
  assert.equal(s.writes(from).length, 3, 'one per item')
  const count = s.fake.log.length
  await sleep(500)
  assert.equal(s.fake.log.length, count)
})

test('#61 when the item list cannot be read, nothing is switched, and it is tried four times in all', async (t) => {
  const s = await studio(t)
  let reads = 0
  s.setHook((req, data, call) => req === 'GetSceneItemList' && data.sceneName === 'RTMP All'
    ? (reads++, Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 }))) : call(req, data))
  const from = s.fake.log.length
  s.show('preview', 'Scene C')
  await s.idle()
  assert.deepEqual(s.writes(from), [])
  assert.equal(reads, 8, 'the fader pass of #62 and the sync, four times each')
  assert.ok(s.logs.some((l) => /RTMP All: gave up/.test(l)), s.logs.join('\n'))
})

test('#61 a reconnect switches no program item off, not even for a moment', async (t) => {
  const s = await studio(t)
  s.fake.emit('ConnectionClosed')
  const from = s.fake.log.length
  await s.m.connectNow()
  await s.idle()
  const program = s.item('RTMP 1').sceneItemId
  assert.deepEqual(s.writes(from).filter((w) => w.sceneItemId === program && !w.sceneItemEnabled), [])
  assert.deepEqual(s.states(), PROGRAM_A_PREVIEW_B)
})

/** Holds every "RTMP All" write until release(order) lets them through, one by one. */
function holdWrites(s) {
  const held = []
  s.setHook((req, data, call) => req !== 'SetSceneItemEnabled' ? call(req, data)
    : new Promise((resolve, reject) => held.push(() => call(req, data).then(resolve, reject))))
  return async (order) => {
    while (held.length > 0) {
      await (order === 'oldest first' ? held.shift() : held.pop())()
      await sleep(10)
    }
  }
}

for (const order of ['oldest first', 'newest first']) {
  test(`#61 two overlapping runs with delayed answers, ${order}, end with the right items on`, async (t) => {
    const s = await studio(t)
    const release = holdWrites(s)
    s.show('preview', 'Scene C')
    await s.idle()
    s.show('preview', 'Scene B')
    await s.idle()
    s.show('preview', 'Scene C')
    await s.idle()
    await release(order)
    await s.idle()
    await release(order)
    assert.deepEqual(s.states(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': true })
  })
}

test('#61 a run that is overtaken never switches off the source that has come on program', async (t) => {
  const s = await studio(t)
  s.item('REC 1').sceneItemEnabled = true // by hand, so a run from the old lists would write it off
  const release = holdWrites(s)
  s.show('preview', 'Scene B')
  await s.idle()
  const from = s.fake.log.length
  s.show('program', 'Scene C')
  await s.idle()
  await release('oldest first')
  await s.idle()
  await release('oldest first')
  const off = s.writes(from).filter((w) => !w.sceneItemEnabled).map((w) => w.sceneItemId)
  assert.ok(!off.includes(s.item('REC 1').sceneItemId), 'REC 1 was not switched off')
  assert.deepEqual(s.states(), { 'RTMP 1': false, 'RTMP 2': true, 'REC 1': true })
})

for (const [how, answer] of [
  ['a refused', () => Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 }))],
  ['a timed-out', () => new Promise(() => {})],
]) {
  test(`#61 ${how} request for one item: the others are set, and the item is right after the retry`, async (t) => {
    const s = await studio(t, { requestTimeoutMs: 50, rtmpRetryMs: 500 })
    let failed = false
    s.setHook((req, data, call) => {
      if (failed || !s.isWrite(req, data, 'RTMP 1')) return call(req, data)
      failed = true
      return answer()
    })
    s.item('RTMP 1').sceneItemEnabled = false
    s.show('preview', 'Scene C')
    await sleep(250) // the retry is still to come
    assert.deepEqual(s.states(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': true })
    await sleep(600)
    assert.deepEqual(s.states(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': true })
  })
}

test('#61 an item that keeps failing is tried four times in all, then logged with its name', async (t) => {
  const s = await studio(t)
  s.setHook((req, data, call) => s.isWrite(req, data, 'REC 1')
    ? (s.fake.log.push([req, data]), Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 })))
    : call(req, data))
  const from = s.fake.log.length
  s.show('preview', 'Scene C')
  await s.idle()
  assert.equal(s.writes(from).filter((w) => w.sceneItemId === s.item('REC 1').sceneItemId).length, 4)
  assert.ok(s.logs.some((l) => /RTMP All: gave up.*REC 1/.test(l)), s.logs.join('\n'))
})

test('#61 a scene change while one side is being read ends right', async (t) => {
  const s = await studio(t)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  s.setHook(async (req, data, call) => {
    if (req === 'GetSceneItemList' && data.sceneName === 'Scene B') await gate
    return call(req, data)
  })
  s.show('preview', 'Scene B')
  s.show('program', 'Scene C')
  await s.idle()
  release()
  await s.idle()
  assert.deepEqual(s.states(), { 'RTMP 1': false, 'RTMP 2': true, 'REC 1': true })
})

test('#61 while one side cannot be read, the other side is switched on and nothing is switched off', async (t) => {
  const s = await studio(t)
  s.setHook((req, data, call) => req === 'GetSceneItemList' && data.sceneName === 'Scene B'
    ? Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 })) : call(req, data))
  s.show('preview', 'Scene B')
  await s.idle()
  s.show('program', 'Scene C')
  await s.idle()
  assert.deepEqual(s.states(), { 'RTMP 1': true, 'RTMP 2': true, 'REC 1': true })
})

test('#61 a lost connection during a run starts nothing on the old connection; the next one ends right', async (t) => {
  const s = await studio(t)
  const release = holdWrites(s)
  s.show('preview', 'Scene C')
  await s.idle()
  s.fake.emit('ConnectionClosed')
  const from = s.fake.log.length
  s.setHook(null)
  await release('oldest first') // the answers of the old connection arrive now
  await sleep(100)
  assert.equal(s.writes(from).length, 1, 'only the request that was already out')
  await s.m.connectNow()
  await s.idle()
  assert.deepEqual(s.states(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': true })
})

for (const [how, stop] of [
  ['close()', (s) => s.m.close()],
  ['a lost connection', (s) => s.fake.emit('ConnectionClosed')],
]) {
  test(`#61 ${how} cancels a pending retry, so a later restore stays`, async (t) => {
    const s = await studio(t, { rtmpRetryMs: 200 })
    let tries = 0
    s.setHook((req, data, call) => {
      if (!s.isWrite(req, data, 'REC 1')) return call(req, data)
      tries++
      return Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 }))
    })
    s.show('preview', 'Scene C')
    await sleep(80)
    assert.equal(tries, 1)
    stop(s)
    const from = s.fake.log.length
    s.item('RTMP 2').sceneItemEnabled = true // a restore
    await sleep(600)
    assert.equal(s.writes(from).length, 0)
    assert.equal(tries, 1)
    assert.equal(s.item('RTMP 2').sceneItemEnabled, true)
  })
}

test('#61 close() during a run sends no further request', async (t) => {
  const s = await studio(t)
  const release = holdWrites(s)
  s.show('preview', 'Scene C')
  await s.idle()
  s.m.close()
  const from = s.fake.log.length
  await release('oldest first')
  await sleep(100)
  assert.equal(s.writes(from).length, 1, 'only the request that was already out')
})

test('#61 an item switched on by hand outside program and preview is off after the next scene change', async (t) => {
  const s = await studio(t)
  s.item('REC 1').sceneItemEnabled = true
  s.show('preview', 'Scene B')
  await s.idle()
  assert.deepEqual(s.states(), PROGRAM_A_PREVIEW_B)
})

test('#61 an item switched on during the run is found by the read-back', async (t) => {
  const s = await studio(t)
  let done = false
  s.setHook(async (req, data, call) => {
    const answer = await call(req, data)
    if (!done && s.isWrite(req, data, 'REC 1')) {
      done = true
      s.item('REC 1').sceneItemEnabled = true // another client, right after the bot's write
    }
    return answer
  })
  s.show('preview', 'Scene B')
  await s.idle()
  assert.deepEqual(s.states(), PROGRAM_A_PREVIEW_B)
})

test('#61 a renamed source in program keeps its item on', async (t) => {
  const s = await studio(t)
  for (const scene of ['RTMP All', 'Scene A']) s.fake.scenes[scene].find((i) => i.sourceName === 'RTMP 1').sourceName = 'Camera'
  s.fake.inputs.Camera = s.fake.inputs['RTMP 1']
  delete s.fake.inputs['RTMP 1']
  s.fake.emit('InputNameChanged', { oldInputName: 'RTMP 1', inputName: 'Camera' })
  s.show('preview', 'Scene C')
  await s.idle()
  assert.deepEqual(s.states(), { Camera: true, 'RTMP 2': false, 'REC 1': true })
})

const refused = () => Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 }))

test('#61 with Studio Mode off there is no preview: only the program items are on', async (t) => {
  const s = await studio(t, {
    setup: (fake) => { fake.studioMode = false },
    connected: { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false },
  })
  s.show('program', 'Scene C')
  await s.idle()
  assert.deepEqual(s.states(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': true })
  // Studio Mode comes on: the preview counts from its first scene event
  s.fake.studioMode = true
  s.show('preview', 'Scene B')
  await s.idle()
  assert.deepEqual(s.states(), { 'RTMP 1': false, 'RTMP 2': true, 'REC 1': true })
})

for (const [side, scene, states] of [
  ['program', 'Scene C', { 'RTMP 1': false, 'RTMP 2': true, 'REC 1': true }],
  ['preview', 'Scene C', { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': true }],
]) {
  test(`#61 a ${side} scene whose read failed is read again, and its item comes on`, async (t) => {
    const s = await studio(t)
    let failures = 0
    s.setHook((req, data, call) => req === 'GetInputVolume' && data.inputName === 'REC 1' && failures++ < 2 ? refused() : call(req, data))
    s.show(side, scene)
    await s.idle()
    assert.deepEqual(s.states(), states)
  })
}

test('#61 a program scene that cannot be read is read four times in all, then logged', async (t) => {
  const s = await studio(t)
  let reads = 0
  s.setHook((req, data, call) => req === 'GetSceneItemList' && data.sceneName === 'Scene C' ? (reads++, refused()) : call(req, data))
  s.show('program', 'Scene C')
  await s.idle()
  assert.equal(reads, 4)
  assert.ok(s.logs.some((l) => /The program scene is not read: gave up/.test(l)), s.logs.join('\n'))
})

test('#61 a read that ends with its connection is not tried again', async (t) => {
  const s = await studio(t)
  s.setHook((req, data, call) => req === 'GetSceneItemList' && data.sceneName === 'Scene C' ? new Promise(() => {}) : call(req, data))
  s.show('program', 'Scene C')
  await sleep(20)
  s.fake.emit('ConnectionClosed')
  const from = s.fake.log.length
  await sleep(200)
  assert.deepEqual(s.fake.log.slice(from), [])
})

test('#61 "RTMP All" is managed when its scene collection is loaded after connect', async (t) => {
  const s = await studio(t)
  const all = s.fake.scenes['RTMP All']
  delete s.fake.scenes['RTMP All']
  let reads = 0
  s.setHook((req, data, call) => req === 'GetSceneItemList' && !s.fake.scenes[data.sceneName]
    ? (reads++, Promise.reject(Object.assign(new Error('600 no such scene'), { code: 600 }))) : call(req, data))
  s.fake.emit('ConnectionClosed')
  await s.m.connectNow()
  await s.idle()
  const before = reads
  await sleep(200)
  assert.equal(reads, before, 'a collection without the scene is no failure to try again')
  for (const item of all) item.sceneItemEnabled = false
  s.fake.scenes['RTMP All'] = all
  s.show('program', 'Scene C')
  await s.idle()
  assert.deepEqual(s.states(), { 'RTMP 1': false, 'RTMP 2': true, 'REC 1': true })
})

test('#61 a preview read again by the mute during a run does not leave an item on', async (t) => {
  const s = await studio(t)
  await s.m.setMute(true)
  await s.idle()
  s.item('REC 1').sceneItemEnabled = true
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let gone = false
  s.setHook(async (req, data, call) => {
    if (req === 'SetSceneItemEnabled') await gate
    if (gone && req === 'GetSceneItemList' && data.sceneName === 'Scene B') {
      release() // the run goes on while the preview is not read
      await sleep(60)
    }
    return call(req, data)
  })
  s.show('preview', 'Scene B')
  await sleep(40)
  gone = true
  delete s.fake.inputs['RTMP 2']
  s.fake.scenes['Scene B'] = []
  s.fake.emit('InputVolumeChanged', { inputName: 'RTMP 1', inputVolumeDb: -7 }) // the mute looks at its faders
  await s.idle()
  assert.equal(s.item('REC 1').sceneItemEnabled, false)
})

test('#61 a program source renamed during a run keeps its item on', async (t) => {
  const s = await studio(t)
  let renamed = false
  s.setHook((req, data, call) => {
    if (!renamed && req === 'GetSceneItemList' && data.sceneName === 'RTMP All') {
      renamed = true
      for (const scene of ['RTMP All', 'Scene A']) s.fake.scenes[scene].find((i) => i.sourceName === 'RTMP 1').sourceName = 'Camera'
      s.fake.inputs.Camera = s.fake.inputs['RTMP 1']
      delete s.fake.inputs['RTMP 1']
      setTimeout(() => s.fake.emit('InputNameChanged', { oldInputName: 'RTMP 1', inputName: 'Camera' }), 20)
    }
    return call(req, data)
  })
  s.show('preview', 'Scene B')
  await s.idle()
  assert.deepEqual(s.states(), { Camera: true, 'RTMP 2': true, 'REC 1': false })
})

// Point 4 of #61: what happens today, not a ruling.
test('#61 today: a hidden media item in preview keeps its source on in "RTMP All" and takes Preview dB', async (t) => {
  const s = await studio(t)
  s.fake.scenes.Hidden = [{ ...SRC('REC 1'), sceneItemEnabled: false }, { ...SRC('RTMP 2'), sceneItemId: 2 }]
  s.show('preview', 'Hidden')
  await s.idle()
  assert.deepEqual(s.states(), { 'RTMP 1': true, 'RTMP 2': true, 'REC 1': true })
  assert.equal(s.m.previewSources[0].sourceName, 'REC 1')
  // Somebody has brought it up: the fader pass of #62 had set it to -inf.
  s.fake.inputs['REC 1'].volumeDb = -20
  s.fake.emit('InputVolumeChanged', { inputName: 'REC 1', inputVolumeDb: -20 })
  const from = s.fake.log.length
  await s.m.setPreviewSourceVolume(-22.5)
  assert.deepEqual(s.fake.log.slice(from).filter(([r]) => r === 'SetInputVolume').map(([, d]) => d),
    [{ inputName: 'REC 1', inputVolumeDb: -22.5 }])
})

test('#61 a program item that cannot be switched on is named in the status box until a sync succeeds', async (t) => {
  const s = await studio(t)
  const commands = new CommandManager({ get: () => undefined }, s.m, { streamListMsg: '-' }, { statusIntervalMs: 20 })
  t.after(() => commands.close())
  const channel = new FakeChannel()
  commands.ready(channel)
  const box = () => channel.lastMessage?.of('edit').at(-1)?.args[0].embeds[0].data.fields
    .find((f) => f.name === 'OBS Hub').value ?? ''
  await waitFor(() => box(), { message: 'the status box' })
  const line = /`REC 1` is in Program but could not be switched on in "RTMP All": switch it on by hand in OBS/

  // REC 1 cannot be switched on, RTMP 2 cannot be switched off
  s.setHook((req, data, call) => s.isWrite(req, data, 'REC 1') || (s.isWrite(req, data, 'RTMP 2') && !data.sceneItemEnabled)
    ? Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 })) : call(req, data))
  s.show('program', 'Scene C')
  s.show('preview', 'Scene A')
  await waitFor(() => line.test(box()), { message: 'the line' })
  assert.doesNotMatch(box(), /RTMP 2.*switched/, 'a failed switch off stays in the log')

  s.setHook(null)
  s.show('preview', 'Scene B')
  await waitFor(() => !/could not be switched on/.test(box()), { message: 'the line is gone' })
  assert.equal(s.states()['REC 1'], true)
})

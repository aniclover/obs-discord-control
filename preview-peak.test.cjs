// #60: the status box shows the preview source's peak before the fader, and what it is at the transition target.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventSubscription } = require('obs-websocket-js')
const { ObsManager } = require('./obs.cjs')
const { CommandManager } = require('./commands.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')
const { FakeObsServer } = require('./test/fakes/obs-server.cjs')
const { FakeChannel, selectInteraction, slashInteraction, buttonInteraction } = require('./test/fakes/discord.cjs')
const { waitFor } = require('./test/helpers.cjs')

const mul = (dB) => 10 ** (dB / 20)
/** One InputVolumeMeters event: per source the input peak of each channel, in dB. null is silence. */
const meters = (peaks) => ({
  inputs: Object.entries(peaks).map(([inputName, channels]) => ({
    inputName,
    // [magnitude, peak, inputPeak]: at a fader of -inf the first two are 0
    inputLevelsMul: [channels].flat().map((dB) => [0, 0, dB === null ? 0 : mul(dB)])
  }))
})

async function studio(t) {
  t.mock.method(console, 'log', () => {})
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-peak-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json') }
  const get = { get: (key) => conf[key] }
  const fake = new FakeObs()
  fake.inputs['RTMP 2'].volumeDb = -100
  fake.inputs['REC 1'].volumeDb = -100
  fake.scenes['Scene C'] = [SRC('REC 1')]
  let commands = null
  let updates = 0
  const m = new ObsManager(get, () => { updates++; commands?.priorityUpdate() }, { client: fake, autoConnect: false })
  m.isConnected = true
  commands = new CommandManager(get, m, { streamListMsg: '-' }, { statusIntervalMs: 3600_000 })
  t.after(() => {
    commands.close()
    m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const show = async (sceneName) => {
    fake.preview = sceneName
    fake.emit('CurrentPreviewSceneChanged', { sceneName })
    await waitFor(() => m.previewSceneName === sceneName && m.previewSources.length > 0, { message: 'preview' })
    await new Promise((r) => setTimeout(r, 10))
  }
  await show('Scene B')
  m.transitionTargetDB = -12.5
  const channel = new FakeChannel()
  commands.ready(channel)
  await waitFor(() => channel.lastMessage?.of('edit').length >= 1, { message: 'status box' })
  // From here the clock moves only by tick().
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })

  const shown = () => {
    const { embeds } = channel.lastMessage.of('edit').at(-1).args[0]
    return embeds[0].data.fields.find((f) => f.name === 'OBS Hub').value.split('\n').find((l) => l.startsWith('Preview peak:'))
  }
  /** The line at the next status refresh. */
  const line = async () => {
    commands.priorityUpdate()
    await new Promise((r) => setImmediate(r))
    return shown()
  }
  const hear = (peaks) => fake.emit('InputVolumeMeters', meters(peaks))
  return { m, fake, commands, channel, show, shown, line, hear, tick: (ms) => t.mock.timers.tick(ms), updates: () => updates }
}

const level = (peak, target, sum) => `Preview peak: ${peak} dB, at the target of ${target} dB: ${sum} dB`
const NO_SOUND = 'Preview peak: no sound yet (is it playing?)'
const NO_LEVEL = 'Preview peak: OBS sends no level for this source'
const WAITING = 'Preview peak: waiting for the level from OBS'

test('#60 a source at -inf shows its input peak, and the sum with the target', async (t) => {
  const s = await studio(t)
  s.hear({ 'RTMP 2': -7.5, 'RTMP 1': -1 })
  assert.equal(await s.line(), level('-7.5', '-12.5', '-20.0'))
})

test('#60 the highest peak of all channels over the last 10 seconds is held', async (t) => {
  const s = await studio(t)
  s.hear({ 'RTMP 2': [-30, -6] })
  s.tick(5000)
  s.hear({ 'RTMP 2': [-9, -40] })
  assert.equal(await s.line(), level('-6.0', '-12.5', '-18.5'))
  s.tick(4000)
  s.hear({ 'RTMP 2': -20 })
  assert.equal(await s.line(), level('-6.0', '-12.5', '-18.5'))
  s.tick(3000) // the -6 is 12 s old, the -9 is 7 s old
  s.hear({ 'RTMP 2': -20 })
  assert.equal(await s.line(), level('-9.0', '-12.5', '-21.5'))
})

test('#60 the number changes at once when the target changes', async (t) => {
  const s = await studio(t)
  s.hear({ 'RTMP 2': -7.5 })
  s.commands.interact(selectInteraction('selectPreviewDB', ['-20']))
  await waitFor(() => s.shown() === level('-7.5', '-20.0', '-27.5'), { message: 'after a pick' })
  s.commands.interact(buttonInteraction('prevLouder'))
  await waitFor(() => s.shown() === level('-7.5', '-19.5', '-27.0'), { message: 'after a nudge' })
  s.commands.interact(slashInteraction('target_volume', { db: -10 }))
  await waitFor(() => s.shown() === level('-7.5', '-10.0', '-17.5'), { message: 'after /obs target_volume' })
})

test('#60 another source in preview starts again', async (t) => {
  const s = await studio(t)
  s.hear({ 'RTMP 2': -3 })
  await s.show('Scene C')
  s.m.transitionTargetDB = -12.5
  assert.equal(await s.line(), WAITING)
  s.hear({ 'RTMP 2': -3, 'REC 1': -15 })
  assert.equal(await s.line(), level('-15.0', '-12.5', '-27.5'))
  await s.show('Scene B')
  s.m.transitionTargetDB = -12.5
  s.hear({ 'RTMP 2': -25 })
  assert.equal(await s.line(), level('-25.0', '-12.5', '-37.5'), 'the -3 of before is gone')
})

test('#60 no events, silence and no source each have their own text', async (t) => {
  const s = await studio(t)
  assert.equal(await s.line(), WAITING)
  s.tick(2000)
  assert.equal(await s.line(), NO_LEVEL)
  s.hear({ 'RTMP 1': -5 })
  assert.equal(await s.line(), NO_LEVEL, 'events that do not list the source')
  s.hear({ 'RTMP 2': null })
  assert.equal(await s.line(), NO_SOUND)
  s.hear({ 'RTMP 2': [] }) // listed before its first audio: no channels yet
  assert.equal(await s.line(), NO_SOUND)
  s.fake.scenes.Empty = []
  s.fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Empty' })
  await waitFor(() => s.m.previewSceneName === 'Empty')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(await s.line(), 'Preview peak: no preview source')
  s.m.isConnected = false
  assert.equal(await s.line(), 'Preview peak: OBS is not connected')
})

test('#60 a source OBS stops listing keeps its peak for 10 seconds, then has no level', async (t) => {
  const s = await studio(t)
  s.hear({ 'RTMP 2': -7.5 })
  s.tick(5000)
  assert.equal(await s.line(), level('-7.5', '-12.5', '-20.0'))
  s.tick(6000)
  assert.equal(await s.line(), NO_LEVEL)
})

test('#60 meter events cause no status box update and no OBS request', async (t) => {
  const s = await studio(t)
  await new Promise((r) => setTimeout(r, 1200))
  const count = () => ({
    priority: s.updates(), edits: s.channel.lastMessage.of('edit').length,
    sends: s.channel.of('send').length, requests: s.fake.log.length
  })
  const before = count()
  for (let i = 0; i < 500; i++) {
    s.tick(50)
    s.hear({ 'RTMP 2': -40 + (i % 30), 'RTMP 1': -5, 'REC 1': null })
  }
  await new Promise((r) => setTimeout(r, 1200)) // a delayed update would have run by now
  assert.deepEqual(count(), before)
})

test('#60 the meter subscription is asked for on every connect, and a reconnect starts again', async (t) => {
  t.mock.method(console, 'log', () => {})
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-peak-'))
  const server = new FakeObsServer()
  server.obs.inputs['RTMP 2'].volumeDb = -100
  await server.start()
  const conf = { obs_hub_ws_address: server.url, obs_hub_ws_password: '', blur_state_file: path.join(dir, 'blur.json') }
  const m = new ObsManager({ get: (key) => conf[key] }, null, { reconnectIntervalMs: 50 })
  t.after(async () => {
    m.close()
    await server.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const connected = () => waitFor(() => m.isConnected && m.previewSources.length > 0, { message: 'connected' })
  const heard = async (dB) => {
    server.emitEvent('InputVolumeMeters', meters({ 'RTMP 2': dB }))
    await waitFor(() => m.previewPeak.dB !== undefined && Math.abs(m.previewPeak.dB - dB) < 0.01, { message: `a peak of ${dB}` })
  }
  await connected()
  await heard(-7.5)
  server.dropClients()
  await waitFor(() => !m.isConnected, { message: 'disconnected' })
  assert.deepEqual(m.previewPeak, { state: 'disconnected' })
  await waitFor(() => server.identifyCount === 2)
  await connected()
  assert.equal(m.previewPeak.state, 'waiting', 'the peak of the last connection is gone')
  await heard(-20)
  const wanted = EventSubscription.All | EventSubscription.InputVolumeMeters
  assert.deepEqual(server.identifySubscriptions, [wanted, wanted])
})

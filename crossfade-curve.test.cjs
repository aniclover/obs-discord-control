// #67: the crossfade is a straight line in amplitude. Over the fade time T the outgoing fader is at its level
// + 20·log10(1 − t/T), the incoming one at the target + 20·log10(t/T). Mocked clock: t = 0 is the press.
const test = require('node:test')
const assert = require('node:assert/strict')
const { ObsManager } = require('./obs.cjs')
const { FakeObs } = require('./fake-obs.cjs')

const FADE_MS = 10000

// Program RTMP 1, preview RTMP 2. OBS takes a volume write at once and answers it after `answerMs`.
async function studio(t, { program = -6, preview = -100, target = -6, answerMs = 0, lose = () => false } = {}) {
  t.mock.method(console, 'log', () => {})
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const fake = new FakeObs()
  fake.inputs['RTMP 1'].volumeDb = program
  fake.inputs['RTMP 2'].volumeDb = preview
  const m = new ObsManager({ get: () => undefined }, null, { client: fake, autoConnect: false, now: () => Date.now() })
  m.isConnected = true
  const writes = [] // {name, dB, at}: dB -100 is -inf
  const inFlight = {}
  const call = fake.call.bind(fake)
  let pressedAt = null
  fake.call = async (req, data = {}) => {
    if (req !== 'SetInputVolume') return call(req, data)
    const name = data.inputName
    const write = { name, dB: data.inputVolumeMul === 0 ? -100 : data.inputVolumeDb, at: Date.now() - pressedAt }
    writes.push(write)
    assert.ok(!inFlight[name], `two writes of ${name} out at once`)
    if (lose(write)) return new Promise(() => {})
    inFlight[name] = true
    const reply = await call(req, data)
    if (answerMs) await new Promise((resolve) => setTimeout(resolve, answerMs))
    inFlight[name] = false
    return reply
  }
  fake.on('obsEvent', (type, data) => { if (type === 'InputVolumeChanged') fake.emit(type, data) })
  const s = {
    m, fake, writes,
    level: (name) => fake.inputs[name].volumeDb,
    of: (name) => writes.filter((w) => w.name === name),
    now: () => Date.now() - pressedAt,
    advance: async (ms, each) => {
      for (let i = 0; i < ms; i += 10) {
        await new Promise(setImmediate)
        t.mock.timers.tick(10)
        await new Promise(setImmediate)
        each?.()
      }
    },
    until: (ms, each) => s.advance(ms - s.now(), each),
    press: async () => {
      pressedAt = Date.now()
      const { failure } = await m.transition()
      s.ended = null
      failure.then((notice) => { s.ended = { at: s.now(), notice } })
      await s.advance(0)
      await new Promise(setImmediate)
    },
  }
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene A' })
  fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene B' })
  pressedAt = Date.now()
  await s.advance(50)
  m.transitionTargetDB = target // the preview event has just set its own
  return s
}

const curveOut = (level, at) => Math.max(level + 20 * Math.log10(1 - Math.min(at / FADE_MS, 1)), -80)
const curveIn = (target, at) => Math.max(target + 20 * Math.log10(Math.min(at / FADE_MS, 1)), -80)
const close = (actual, expected, within, what) =>
  assert.ok(Math.abs(actual - expected) <= within, `${what}: ${actual.toFixed(3)}, curve ${expected.toFixed(3)}`)

// With 130 ms answers a write goes out every 130 ms and the fader holds it until the next one. The curve's
// steepest checkpoint moves 3.5 dB/s, so answers up to about 140 ms stay within 0.5 dB.
for (const [speed, answerMs] of [['quick', 0], ['slow', 130]]) {
  test(`#67 both faders are on the curve at 0, 2.5, 5, 7.5 and 10 s, ${speed} answers`, async (t) => {
    const s = await studio(t, { program: -6, target: -12, answerMs })
    await s.press()
    assert.equal(s.level('RTMP 1'), -6, 'outgoing at 0 s')
    assert.equal(s.level('RTMP 2'), -80, 'incoming at 0 s')
    for (const at of [2500, 5000, 7500]) {
      await s.until(answerMs + at) // T counts from the answer to the lift, where both fades start
      close(s.level('RTMP 1'), curveOut(-6, at), 0.5, `outgoing at ${at} ms`)
      close(s.level('RTMP 2'), curveIn(-12, at), 0.5, `incoming at ${at} ms`)
    }
    await s.until(FADE_MS + 5 * answerMs)
    assert.equal(s.level('RTMP 2'), -12, 'incoming exactly on the target')
    assert.equal(s.level('RTMP 1'), -100, 'outgoing at -inf')
    assert.deepEqual(s.of('RTMP 1').slice(-2).map((w) => w.dB), [-80, -100])
    assert.equal(s.of('RTMP 2').at(-1).dB, -12)
    assert.ok(s.ended, 'the transition has ended')
    assert.equal(s.ended.notice, null)
  })

  test(`#67 two equal sources never sum to more than 1 dB under their level, ${speed} answers`, async (t) => {
    const s = await studio(t, { program: -6, target: -6, answerMs })
    await s.press()
    const gain = (dB) => (dB <= -100 ? 0 : 10 ** (dB / 20))
    let lowest = Infinity
    await s.until(FADE_MS, () => {
      lowest = Math.min(lowest, 20 * Math.log10(gain(s.level('RTMP 1')) + gain(s.level('RTMP 2'))))
    })
    assert.ok(lowest >= -7, `the sum fell to ${lowest.toFixed(2)} dB`)
  })
}

test('#67 the first write after the floor is the curve 100 ms in, 40 dB under the target', async (t) => {
  const s = await studio(t, { program: -6, target: -6 })
  await s.press()
  await s.until(150)
  const [lift, first] = s.of('RTMP 2')
  assert.equal(lift.dB, -80)
  assert.equal(first.at, 100)
  close(first.dB, -46, 0.01, 'first write')
  close(s.level('RTMP 1'), -6.09, 0.01, 'outgoing beside it')
})

test('#67 1 s answers: every write is on the curve when it is sent, and the fade is not stretched', async (t) => {
  const s = await studio(t, { program: -6, target: -12, answerMs: 1000 })
  await s.press()
  await s.until(14000)
  // The fades start once the lift is answered.
  for (const w of s.of('RTMP 1').filter((w) => w.dB > -100)) close(w.dB, curveOut(-6, w.at - 1000), 0.01, `outgoing sent at ${w.at}`)
  for (const w of s.of('RTMP 2').slice(1)) close(w.dB, curveIn(-12, w.at - 1000), 0.01, `incoming sent at ${w.at}`)
  assert.equal(s.level('RTMP 2'), -12)
  assert.equal(s.level('RTMP 1'), -100)
  // T, the lift's second, the last step's and the -inf write's.
  assert.ok(s.ended.at <= FADE_MS + 4000, `ended at ${s.ended.at} ms`)
})

for (const [side, name, final] of [['outgoing', 'RTMP 1', -100], ['incoming', 'RTMP 2', -12]]) {
  test(`#67 an ${side} write that is never answered does not stretch the fade, and the final writes go out`, async (t) => {
    let lost = false
    const s = await studio(t, { program: -6, target: -12,
      lose: (w) => !lost && w.name === name && w.at >= 3000 && (lost = true) })
    await s.press()
    await s.until(21000)
    assert.equal(s.of(name).at(-1).dB, final)
    assert.equal(s.level('RTMP 1'), -100)
    assert.equal(s.level('RTMP 2'), -12)
    assert.ok(s.ended && s.ended.at <= FADE_MS + 5000, `ended at ${s.ended?.at} ms`)
  })
}

test('#67 a transition stopped at 3 s puts the levels back', async (t) => {
  const s = await studio(t, { program: -6, target: -12 })
  s.m.transitionVisualDelaySecs = 3
  await s.press()
  await s.until(2000)
  s.fake.preview = 'Scene A'
  s.fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene A' })
  await s.until(2900)
  close(s.level('RTMP 1'), curveOut(-6, 2900), 0.2, 'outgoing before the stop')
  await s.until(5000)
  assert.match(s.ended.notice, /back to what they were/)
  assert.equal(s.level('RTMP 1'), -6)
  assert.equal(s.level('RTMP 2'), -100)
})

test('#67 a press under mute stays silent and ends at the right levels', async (t) => {
  const s = await studio(t, { program: -6, target: -12 })
  s.fake.studioTransition = { ms: 300 }
  await s.m.setMute(true)
  const from = s.writes.length
  await s.press()
  await s.until(11000)
  assert.ok(s.writes.slice(from).every((w) => w.dB === -100), 'nothing above -inf')
  await s.m.setMute(false)
  assert.equal(s.level('RTMP 1'), -100)
  assert.equal(s.level('RTMP 2'), -12)
})

test('#67 mute off in mid-fade: the faders are on the curve', async (t) => {
  const s = await studio(t, { program: -6, target: -12 })
  await s.m.setMute(true)
  await s.press()
  await s.until(4000)
  await s.m.setMute(false)
  await s.until(5000)
  close(s.level('RTMP 1'), curveOut(-6, 5000), 0.2, 'outgoing')
  close(s.level('RTMP 2'), curveIn(-12, 5000), 0.2, 'incoming')
})

test('#67 an incoming source above its curve waits for it and never goes down', async (t) => {
  const s = await studio(t, { preview: -20, target: 0 })
  await s.press()
  await s.until(990) // the curve passes -20 dB at T/10
  assert.deepEqual(s.of('RTMP 2'), [])
  await s.until(5000)
  close(s.level('RTMP 2'), curveIn(0, 5000), 0.1, 'incoming')
  await s.until(11000)
  const sent = s.of('RTMP 2').map((w) => w.dB)
  assert.ok(sent.every((dB, i) => dB > (sent[i - 1] ?? -20)), 'only up')
  assert.equal(sent.at(-1), 0)
})

test('#67 an incoming source at the target is left alone', async (t) => {
  const s = await studio(t, { preview: -6, target: -6 })
  await s.press()
  await s.until(11000)
  assert.deepEqual(s.of('RTMP 2'), [])
  assert.equal(s.level('RTMP 1'), -100)
})

test('#67 an outgoing source already low only goes down, to -80 and then -inf', async (t) => {
  const s = await studio(t, { program: -70 })
  await s.press()
  await s.until(5000)
  close(s.level('RTMP 1'), curveOut(-70, 5000), 0.1, 'outgoing')
  await s.until(11000)
  const sent = s.of('RTMP 1')
  assert.ok(sent.every((w, i) => w.dB < (sent[i - 1]?.dB ?? -70)), 'only down')
  assert.deepEqual(sent.slice(-2).map((w) => w.dB), [-80, -100])
  assert.ok(sent.at(-2).at < 7000, 'at the floor when the curve gets there, with nothing more until the end')
  assert.ok(sent.at(-1).at >= FADE_MS)
})

test('#67 a wall-clock step mid-fade does not hang or jump the fade', async (t) => {
  t.mock.method(console, 'log', () => {})
  const fake = new FakeObs()
  fake.inputs['RTMP 1'].volumeDb = -6
  fake.inputs['RTMP 2'].volumeDb = -100
  const m = new ObsManager({ get: () => undefined }, null, { client: fake, autoConnect: false, fadeTickMs: 25 })
  m.isConnected = true
  m.transitionCrossfadeDurationSecs = 0.25
  m.transitionVisualDelaySecs = 0.1
  fake.on('obsEvent', (type, data) => { if (type === 'InputVolumeChanged') fake.emit(type, data) })
  fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene A' })
  fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene B' })
  await new Promise((r) => setTimeout(r, 30))
  m.transitionTargetDB = -6

  let offset = 0
  const realDateNow = Date.now
  t.mock.method(Date, 'now', () => realDateNow() + offset)

  const t0 = performance.now()
  const { failure } = await m.transition()
  await new Promise((r) => setTimeout(r, 60))
  // Step wall clock backwards by 1 hour: the fade must not hang.
  offset = -3_600_000
  await new Promise((r) => setTimeout(r, 60))
  // Step wall clock forwards by 1 hour: the fade must not jump straight to the end.
  offset = 3_600_000
  assert.ok(fake.inputs['RTMP 1'].volumeDb > -80, 'outgoing still mid-fade after forward wall-clock step')
  const notice = await failure
  const took = performance.now() - t0
  assert.equal(notice, null)
  assert.equal(fake.inputs['RTMP 1'].volumeDb, -100)
  assert.equal(fake.inputs['RTMP 2'].volumeDb, -6)
  assert.ok(took >= 220 && took < 1500, `fade finished in ${Math.round(took)} ms`)
})

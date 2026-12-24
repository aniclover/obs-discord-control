// hub-check-blur.cjs against the fake OBS client.
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { FakeObsServer } = require('./test/fakes/obs-server.cjs')
const { runCheck, sharpness, decodePng, studioTransition } = require('./hub-check-blur.cjs')
const { FakeObs, SRC, encodePng, encodeRgbaPng, SHARP_PNG, SOFT_PNG } = require('./fake-obs.cjs')
const {
  spawnCheck, assertSweep, assertSigintWhileUnanswered, assertFrozenConnect, assertFrozenConnectSigint,
  assertFrozenReconnect, assertLateCreate, assertLateTransition
} = require('./test/hub-check-helpers.cjs')

async function run(fake, env = {}) {
  const lines = []
  const result = await runCheck(fake, { env, log: (l) => lines.push(l) })
  return { result, lines }
}
const fresh = () => {
  const f = new FakeObs()
  f.filters = {}
  const call = f.call.bind(f)
  f.call = async (req, data) => {
    const out = await call(req, data)
    if (req === 'TriggerStudioModeTransition') {
      setImmediate(() => {
        f.emit('CurrentProgramSceneChanged', { sceneName: f.program })
        f.emit('SceneTransitionEnded', {})
      })
    }
    return out
  }
  return f
}
const rtmpStates = (f) => Object.fromEntries(f.scenes['RTMP All'].map((i) => [i.sourceName, i.sceneItemEnabled]))
// Another client changes the RTMP All items during the run.
const changingRtmp = (f) => {
  const call = f.call.bind(f)
  f.call = async (req, data) => {
    const out = await call(req, data)
    if (req === 'TriggerStudioModeTransition') {
      for (const item of f.scenes['RTMP All']) item.sceneItemEnabled = !item.sceneItemEnabled
    }
    return out
  }
  return f
}
const noFilters = (f) => Object.values(f.filters).every((v) => Object.keys(v).length === 0)
const noBoundsItem = (overrides = {}) => {
  const base = SRC('RTMP 2')
  return { ...base, sceneItemTransform: { ...base.sceneItemTransform, boundsType: 'OBS_BOUNDS_NONE', ...overrides } }
}
const W = 480, H = 270
const sharpFull = encodePng(W, H, (x, y) => ((x + y) % 2 ? 255 : 0))
const ramp = (x) => Math.round(x * 255 / (W - 1))
const thumbnail = (x, y) => x < 96 && y < 54 ? Math.round(x * 255 / 95) : null
const thumbOn = (surround) => encodePng(W, H, (x, y) => {
  const v = thumbnail(x, y)
  return v === null ? surround(x, y) : v
})
const checker = (x, y) => ((x + y) % 2 ? 255 : 0)
const thumbWhite = thumbOn(() => 255)
const thumbTransparent = encodeRgbaPng(W, H, (x, y) => {
  const v = thumbnail(x, y)
  return v === null ? [checker(x, y), checker(x, y), checker(x, y), 0] : [v, v, v, 255]
})
const thumbStripTicker = encodePng(W, H, (x, y) => {
  const v = thumbnail(x, y)
  if (v !== null) return v
  if (y < 20 || y >= 250) return checker(x, y)
  return 0
})
const thumbOverlays = encodePng(W, H, (x, y) => {
  const v = thumbnail(x, y)
  if (v !== null) return v
  if ((x >= W - 60 && y < 40) || (x < 60 && y >= H - 40)) return checker(x, y)
  return 0
})
const clip = (x, y) => y >= 35 && y < 235
const sharp239 = encodePng(W, H, (x, y) => clip(x, y) ? checker(x, y) : 0)
const soft239 = encodePng(W, H, (x, y) => clip(x, y) ? ramp(x) : 0)
const lit = (x, y) => x >= 140 && x < 340 && y >= 75 && y < 195
const sharpDark = encodePng(W, H, (x, y) => lit(x, y) ? checker(x, y) : 10)
const softDark = encodePng(W, H, (x, y) => lit(x, y) ? 10 + Math.round((x - 140) * 245 / 199) : 10)

test('sharpness: a checkerboard is sharper than a ramp; PNG filters decode', () => {
  assert.ok(sharpness(SHARP_PNG) > 100)
  assert.ok(sharpness(SOFT_PNG) < 10)
  assert.equal(decodePng(SHARP_PNG).width, 32)
})

test('a good hub passes, every step has a PASS line, and nothing is left behind', async () => {
  const fake = changingRtmp(fresh())
  fake.scenes['RTMP All'].find((i) => i.sourceName === 'REC 1').sceneItemEnabled = false
  const before = rtmpStates(fake)
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  assert.match(lines.at(-1), /^RESULT: PASS \((\d+)\/\1 steps\)$/)
  assert.ok(lines.slice(0, -1).every((l) => l.startsWith('PASS') || l.startsWith('NOTE')))
  assert.ok(lines.some((l) => l.startsWith('PASS  program picture still fills the frame')))
  assert.ok(lines.some((l) => l.startsWith('NOTE') && /Program pane/.test(l) && /not measured/.test(l)))
  assert.ok(noFilters(fake), 'created filters removed')
  assert.deepEqual(rtmpStates(fake), before, 'RTMP All items restored')
  assert.equal(fake.program, 'Scene A')
  assert.equal(fake.preview, 'Scene B')
})

test('a failed step still restores the RTMP All item enabled states', async () => {
  const fake = changingRtmp(fresh())
  fake.scenes['RTMP All'].find((i) => i.sourceName === 'RTMP 2').sceneItemEnabled = false
  const before = rtmpStates(fake)
  const call = fake.call.bind(fake)
  let changed = false
  fake.call = async (req, data) => {
    if (req === 'TriggerStudioModeTransition') changed = true
    if (changed && req === 'GetSourceScreenshot') throw Object.assign(new Error('500 synthetic'), { code: 500 })
    return call(req, data)
  }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false, lines.join('\n'))
  assert.deepEqual(rtmpStates(fake), before)
})

const pictureCases = [
  ['thumbnail, white surround', sharpFull, thumbWhite, false],
  ['thumbnail, transparent surround', sharpFull, thumbTransparent, false],
  ['thumbnail, black surround, strip on top and ticker below', sharpFull, thumbStripTicker, false],
  ['thumbnail, black surround, overlays in two opposite corners', sharpFull, thumbOverlays, false],
  ['full frame, 2.39:1 clip with black bars', sharp239, soft239, true],
  ['full frame, dark clip with a 200x120 lit area', sharpDark, softDark, true],
]
for (const [name, offPng, onPng, want] of pictureCases) {
  test(`picture verdict: ${name}`, async () => {
    const fake = fresh()
    const call = fake.call.bind(fake)
    fake.call = async (req, data) => {
      if (req !== 'GetSourceScreenshot') return call(req, data)
      const blurred = (fake.scenes[data.sourceName] || []).some((i) => fake.filters[i.sourceName]?.Blur)
      return { imageData: 'data:image/png;base64,' + (blurred ? onPng : offPng).toString('base64') }
    }
    const { result, lines } = await run(fake)
    assert.equal(result.passed, want, lines.join('\n'))
    if (!want) {
      assert.ok(lines.some((l) => l.startsWith('FAIL  program picture still fills the frame')), lines.join('\n'))
    }
    assert.ok(noFilters(fake))
  })
}

test('an item without a bounding box in any scene fails, naming scene and item, before changing filters', async () => {
  const fake = fresh()
  fake.scenes['Scene B'][0].sceneItemTransform = { boundsType: 'OBS_BOUNDS_NONE' }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.match(lines.find((l) => l.startsWith('FAIL  scene items of RTMP All sources have the right box')) ?? '',
    /Scene B.*RTMP 2/)
  assert.equal(fake.count('CreateSourceFilter'), 0)
  assert.ok(!lines.some((l) => /Program pane/.test(l)))
})

test('an item without bounds inside a group fails, naming group and item', async () => {
  const fake = fresh()
  fake.groups = { 'Group 1': [noBoundsItem()] }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.match(lines.find((l) => l.startsWith('FAIL  scene items of RTMP All sources have the right box')) ?? '',
    /Group 1.*RTMP 2/)
  assert.equal(fake.count('CreateSourceFilter'), 0)
})

test('bounds ruling: on-canvas fails, scale 0 fails, disabled and off-canvas are not checked, cropped warns', async () => {
  const cases = [
    {
      name: 'enabled on canvas', overrides: {}, passed: false, fail: /Scene B \/ RTMP 2/,
    },
    {
      name: 'enabled scale 0 off canvas', overrides: { scaleX: 0, scaleY: 0, positionX: -5000, positionY: -5000 },
      passed: false, fail: /Scene B \/ RTMP 2.*scale 0/,
    },
    {
      name: 'enabled with a proper box', overrides: { boundsType: 'OBS_BOUNDS_STRETCH', boundsWidth: 1920, boundsHeight: 1080 },
      passed: true,
    },
    {
      name: 'unreadable transform', overrides: null, passed: false, fail: /Scene B \/ RTMP 2.*unreadable transform/,
    },
    {
      name: 'unreadable bounds type', overrides: { boundsType: undefined }, passed: false,
      fail: /Scene B \/ RTMP 2.*unreadable bounds type/,
    },
    {
      name: 'disabled', overrides: {}, enabled: false, passed: true,
      note: /NOTE  not checked: Scene B \/ RTMP 2 \(disabled\)/,
    },
    {
      name: 'wholly outside canvas', overrides: { positionX: -2000 }, passed: true,
      note: /NOTE  not checked: Scene B \/ RTMP 2 \(outside the canvas\)/,
    },
    {
      name: 'idle source, anchor at x=2500 left-aligned', passed: true,
      overrides: { alignment: 5, positionX: 2500, positionY: 100, sourceWidth: 0, sourceHeight: 0, width: 0, height: 0 },
      note: /NOTE  not checked: Scene B \/ RTMP 2 \(outside the canvas, no picture size yet\)/,
    },
    {
      name: 'idle source, anchor at x=-1920 left-aligned', passed: true,
      overrides: { alignment: 5, positionX: -1920, positionY: 100, sourceWidth: 0, sourceHeight: 0, width: 0, height: 0 },
      note: /NOTE  not checked: Scene B \/ RTMP 2 \(outside the canvas, no picture size yet\)/,
    },
    {
      name: 'idle source, anchor inside canvas', passed: false,
      overrides: { alignment: 5, positionX: 100, positionY: 100, sourceWidth: 0, sourceHeight: 0, width: 0, height: 0 },
      fail: /Scene B \/ RTMP 2/,
    },
    {
      name: 'rotated 180 at the right edge is treated as on the canvas', passed: false,
      overrides: { alignment: 5, positionX: 1920, positionY: 1080, rotation: 180 },
      fail: /Scene B \/ RTMP 2/,
    },
    {
      name: 'cropped', overrides: { cropLeft: 10 }, passed: true,
      note: /NOTE  look at this one: Scene B \/ RTMP 2 \(cropped\)/,
    },
  ]
  for (const c of cases) {
    const fake = fresh()
    if (c.overrides === null) {
      fake.scenes['Scene B'] = [{ ...noBoundsItem(), sceneItemTransform: undefined }]
    } else {
      fake.scenes['Scene B'] = [noBoundsItem(c.overrides)]
    }
    if (c.enabled === false) fake.scenes['Scene B'][0].sceneItemEnabled = false
    const { result, lines } = await run(fake)
    assert.equal(result.passed, c.passed, `${c.name}: ${lines.join('\n')}`)
    if (c.fail) {
      assert.match(lines.find((l) => l.startsWith('FAIL  scene items of RTMP All sources have the right box')) ?? '',
        c.fail, c.name)
    }
    if (c.note) assert.ok(lines.some((l) => c.note.test(l)), `${c.name}: ${lines.join('\n')}`)
  }
})

test('bounds ruling: RTMP All items stay at scale 0 and pass; a visible item there fails, naming it', async () => {
  const good = fresh()
  assert.equal(good.scenes['RTMP All'][0].sceneItemTransform.boundsType, 'OBS_BOUNDS_NONE')
  assert.equal(good.scenes['RTMP All'][0].sceneItemTransform.scaleX, 0)
  const ok = await run(good)
  assert.equal(ok.result.passed, true, ok.lines.join('\n'))

  const cases = [
    ['scale above 0', { boundsType: 'OBS_BOUNDS_NONE', scaleX: 1, scaleY: 1 }],
    ['a bounding box with a size', { boundsType: 'OBS_BOUNDS_STRETCH', boundsWidth: 1920, boundsHeight: 1080, scaleX: 0, scaleY: 0 }],
    ['missing scale', { boundsType: 'OBS_BOUNDS_NONE', scaleX: undefined, scaleY: undefined }],
    ['missing bounds type', { boundsType: undefined, scaleX: 0, scaleY: 0 }],
    ['missing box size', { boundsType: 'OBS_BOUNDS_STRETCH', boundsWidth: undefined, boundsHeight: undefined, scaleX: 0, scaleY: 0 }],
  ]
  for (const [name, transform] of cases) {
    const fake = fresh()
    fake.scenes['RTMP All'][0].sceneItemTransform = { ...fake.scenes['RTMP All'][0].sceneItemTransform, ...transform }
    const { result, lines } = await run(fake)
    assert.equal(result.passed, false, `${name}: ${lines.join('\n')}`)
    assert.match(lines.find((l) => l.startsWith('FAIL  scene items of RTMP All sources have the right box')) ?? '',
      /RTMP All \/ RTMP 1/, name)
    assert.equal(fake.count('CreateSourceFilter'), 0, name)
  }
})

test('a flipped item crossing the canvas edge is checked, not skipped', async () => {
  const fake = fresh()
  fake.scenes['Scene B'] = [noBoundsItem({ alignment: 5, positionX: 2020, positionY: 0, scaleX: -1, width: -1920 })]
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false, lines.join('\n'))
  assert.match(lines.find((l) => l.startsWith('FAIL  scene items of RTMP All sources have the right box')) ?? '',
    /Scene B \/ RTMP 2/)
  assert.ok(!lines.some((l) => /not checked.*Scene B \/ RTMP 2/.test(l)), lines.join('\n'))
})

test('no enabled filter after Blur fails, naming the source, and leaves pre-existing filters alone', async () => {
  const fake = fresh()
  fake.filters = { 'RTMP 1': { Blur: false }, 'RTMP 2': { Blur: false }, 'REC 1': { Blur: false } }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.match(lines.find((l) => l.startsWith('FAIL  an enabled filter follows Blur')) ?? '', /RTMP 1/)
  assert.deepEqual(fake.filters, { 'RTMP 1': { Blur: false }, 'RTMP 2': { Blur: false }, 'REC 1': { Blur: false } })
  assert.equal(fake.count('CreateSourceFilter'), 0)
})

test('enabled filters without video rendering after Blur do not count as the helper', async () => {
  for (const kind of ['limiter_filter', 'vst_filter', 'async_delay_filter']) {
    const fake = fresh()
    const sources = ['RTMP 1', 'RTMP 2', 'REC 1']
    fake.filters = Object.fromEntries(sources.map((s) => [s, { Blur: false, Passthrough: true }]))
    fake.filterKinds = Object.fromEntries(sources.map((s) => [s, { Blur: 'scale_filter', Passthrough: kind }]))
    const { result, lines } = await run(fake)
    assert.equal(result.passed, false, kind)
    assert.match(lines.find((l) => l.startsWith('FAIL  an enabled filter follows Blur')) ?? '', /RTMP 1/, kind)
    assert.equal(fake.count('CreateSourceFilter'), 0, kind)
  }
})

test('a disabled filter after Blur does not count; filters created elsewhere are still removed', async () => {
  const fake = fresh()
  fake.filters = { 'RTMP 1': { Blur: false, Color: false } }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.match(lines.find((l) => l.startsWith('FAIL  an enabled filter follows Blur')) ?? '', /RTMP 1/)
  assert.deepEqual(fake.filters['RTMP 1'], { Blur: false, Color: false })
  assert.deepEqual(fake.filters['RTMP 2'], {})
  assert.deepEqual(fake.filters['REC 1'], {})
})

test('a pre-existing helper is kept, Blur goes ahead of it, and only Blur is removed', async () => {
  const fake = fresh()
  const helper = 'Blur helper (keep on)'
  fake.filters = {
    'RTMP 1': { [helper]: true },
    'RTMP 2': { [helper]: true },
    'REC 1': { [helper]: true },
  }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  assert.deepEqual(fake.filters, {
    'RTMP 1': { [helper]: true },
    'RTMP 2': { [helper]: true },
    'REC 1': { [helper]: true },
  })
  assert.equal(fake.count('RemoveSourceFilter'), 3)
})

test('one Studio Mode transition to the program scene before the picture, preview restored', async () => {
  const fake = fresh()
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  assert.equal(fake.count('TriggerStudioModeTransition'), 1)
  assert.equal(fake.count('SetCurrentPreviewScene'), 2)
  assert.equal(fake.program, 'Scene A')
  assert.equal(fake.preview, 'Scene B')
})

test('a CreateSourceFilter that took effect then returned an error is still removed', async () => {
  for (let failAt = 1; failAt <= 6; failAt++) {
    const fake = fresh()
    let n = 0
    const call = fake.call.bind(fake)
    fake.call = async (req, data) => {
      const out = await call(req, data)
      if (req === 'CreateSourceFilter' && ++n === failAt) {
        throw Object.assign(new Error('500 response lost'), { code: 500 })
      }
      return out
    }
    const { result, lines } = await run(fake)
    assert.equal(result.passed, false, `failAt ${failAt}: ${lines.join('\n')}`)
    assert.ok(noFilters(fake), `failAt ${failAt}: ${JSON.stringify(fake.filters)}`)
    assert.ok(lines.some((l) => l.startsWith('PASS  filters created by the check removed')),
      `failAt ${failAt}: ${lines.join('\n')}`)
  }
})

test('restore tries each filter on its own and names what is left', async () => {
  const fake = fresh()
  fake.failIf = (req, d) => req === 'RemoveSourceFilter' && d.sourceName === 'RTMP 1' && d.filterName === 'Blur'
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.equal(fake.filters['RTMP 1']['Blur helper (keep on)'], undefined)
  const failed = lines.find((l) => l.startsWith('FAIL  filters restored on RTMP 1')) ?? ''
  assert.match(failed, /Blur/)
  assert.ok(!/helper/.test(failed), failed)
  assert.match(lines.find((l) => l.startsWith('FAIL  still changed in OBS')) ?? '', /RTMP 1.*Blur/)
})

test('restore retries a failed scene read and a failed preview restore', async () => {
  for (const which of ['GetCurrentProgramScene', 'SetCurrentPreviewScene']) {
    const fake = fresh()
    const call = fake.call.bind(fake)
    let armed = false, failed = false
    fake.call = async (req, data) => {
      if (req === 'RemoveSourceFilter') armed = true
      if (armed && req === which && !failed) {
        failed = true
        throw Object.assign(new Error('500 transient'), { code: 500 })
      }
      return call(req, data)
    }
    const { result, lines } = await run(fake)
    assert.equal(result.passed, true, `${which}: ${lines.join('\n')}`)
    assert.equal(fake.program, 'Scene A')
    assert.equal(fake.preview, 'Scene B')
  }
})

const spawnBlur = (setup, env = {}) => spawnCheck('hub-check-blur.cjs', setup, env)

for (const sig of ['SIGINT', 'SIGTERM']) {
  test(`${sig} while the transition request is unanswered restores OBS and exits 1`, { timeout: 60000 }, async () => {
    const { code, out, server } = await spawnBlur(async ({ server, child, call }) => {
      let interrupted = false
      server.obs.call = async (req, data) => {
        if (!interrupted && req === 'TriggerStudioModeTransition') {
          interrupted = true
          setTimeout(() => child.kill(sig), 50)
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
        return call(req, data)
      }
    })
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.ok(noFilters(server.obs), JSON.stringify(server.obs.filters))
    assert.equal(server.obs.program, 'Scene A')
    assert.equal(server.obs.preview, 'Scene B')
  })
}

test('a dropped connection while the transition request is unanswered reconnects, restores OBS and exits 1', { timeout: 60000 }, async () => {
  const { code, out, server } = await spawnBlur(async ({ server, call }) => {
    let dropped = false
    server.obs.call = async (req, data) => {
      if (!dropped && req === 'TriggerStudioModeTransition') {
        dropped = true
        setTimeout(() => server.dropClients(), 50)
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
      return call(req, data)
    }
  })
  assert.equal(code, 1, out)
  assert.match(out, /RESULT: FAIL/)
  assert.ok(noFilters(server.obs), JSON.stringify(server.obs.filters))
  assert.equal(server.obs.program, 'Scene A')
  assert.equal(server.obs.preview, 'Scene B')
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  test(`${sig} just after blur on restores OBS and exits 1`, { timeout: 60000 }, async () => {
    const server = new FakeObsServer()
    server.obs.filters = {}
    await server.start()
    const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-blur.cjs')],
      { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url } })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    const call = server.obs.call.bind(server.obs)
    let killed = false
    server.obs.call = async (req, data) => {
      const result = await call(req, data)
      if (req === 'TriggerStudioModeTransition') {
        setTimeout(() => server.emitEvent('SceneTransitionEnded', {}), 300)
      }
      if (!killed && req === 'SetSourceFilterEnabled' && data.filterName === 'Blur' && data.filterEnabled === true) {
        killed = true
        setTimeout(() => child.kill(sig), 50)
      }
      return result
    }
    try {
      const code = await new Promise((resolve) => child.on('close', resolve))
      assert.equal(code, 1, out)
      assert.match(out, /RESULT: FAIL/)
      assert.ok(noFilters(server.obs), JSON.stringify(server.obs.filters))
      assert.equal(server.obs.program, 'Scene A')
      assert.equal(server.obs.preview, 'Scene B')
    } finally {
      child.kill('SIGKILL')
      await server.stop()
    }
  })
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  test(`${sig} in the middle of the run restores the RTMP All item enabled states`, { timeout: 60000 }, async () => {
    const server = new FakeObsServer()
    server.obs.filters = {}
    const items = server.obs.scenes['RTMP All']
    items.find((i) => i.sourceName === 'REC 1').sceneItemEnabled = false
    const before = rtmpStates(server.obs)
    await server.start()
    const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-blur.cjs')],
      { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url } })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    const call = server.obs.call.bind(server.obs)
    let killed = false
    server.obs.call = async (req, data) => {
      const result = await call(req, data)
      if (req === 'TriggerStudioModeTransition') {
        setImmediate(() => server.emitEvent('SceneTransitionEnded', {}))
        if (!killed) {
          killed = true
          for (const item of items) item.sceneItemEnabled = !item.sceneItemEnabled
          setTimeout(() => child.kill(sig), 50)
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
      }
      return result
    }
    try {
      const code = await new Promise((resolve) => child.on('close', resolve))
      assert.equal(code, 1, out)
      assert.match(out, /RESULT: FAIL/)
      assert.deepEqual(rtmpStates(server.obs), before)
    } finally {
      child.kill('SIGKILL')
      await server.stop()
    }
  })
}

test('a lost connection after the RTMP All items changed restores them and exits 1', { timeout: 60000 }, async () => {
  const { code, out, server } = await spawnBlur(async ({ server, call }) => {
    let dropped = false
    server.obs.call = async (req, data) => {
      const result = await call(req, data)
      if (!dropped && req === 'TriggerStudioModeTransition') {
        dropped = true
        setImmediate(() => server.dropClients())
      }
      return result
    }
  })
  assert.equal(code, 1, out)
  assert.match(out, /RESULT: FAIL/)
  assert.ok(server.obs.scenes['RTMP All'].every((i) => i.sceneItemEnabled), 'RTMP All items restored')
  assert.ok(noFilters(server.obs), JSON.stringify(server.obs.filters))
})

test('a connection lost during the RTMP All item restore reconnects once and restores them', { timeout: 60000 }, async () => {
  const { code, out, server } = await spawnBlur(async ({ server, call }) => {
    let dropped = false
    server.obs.call = async (req, data) => {
      const result = await call(req, data)
      if (!dropped && req === 'SetSceneItemEnabled') {
        dropped = true
        setImmediate(() => server.dropClients())
      }
      return result
    }
  })
  assert.equal(code, 0, out)
  assert.match(out, /RESULT: PASS/)
  assert.ok(server.obs.scenes['RTMP All'].every((i) => i.sceneItemEnabled), 'RTMP All items restored')
  assert.ok(server.identifyCount >= 2, `identifyCount ${server.identifyCount}`)
})

test('a lost connection reconnects once, restores OBS and exits 1', { timeout: 60000 }, async () => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-blur.cjs')],
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url } })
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
    assert.ok(noFilters(server.obs), JSON.stringify(server.obs.filters))
    assert.equal(server.obs.program, 'Scene A')
    assert.equal(server.obs.preview, 'Scene B')
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
})

test('a connection lost during the restore reconnects once and reruns the restore', { timeout: 60000 }, async () => {
  const { code, out, server } = await spawnBlur(async ({ server, call }) => {
    let dropped = false
    server.obs.call = async (req, data) => {
      const result = await call(req, data)
      if (req === 'TriggerStudioModeTransition') {
        setImmediate(() => server.emitEvent('SceneTransitionEnded', {}))
      }
      if (!dropped && req === 'RemoveSourceFilter') {
        dropped = true
        server.dropClients()
      }
      return result
    }
  })
  assert.equal(code, 0, out)
  assert.match(out, /RESULT: PASS/)
  assert.ok(!/still changed in OBS/.test(out), out)
  assert.ok(noFilters(server.obs), JSON.stringify(server.obs.filters))
  assert.equal(server.obs.program, 'Scene A')
  assert.equal(server.obs.preview, 'Scene B')
  assert.ok(server.identifyCount >= 2, `identifyCount ${server.identifyCount}`)
})

test('a lost connection that cannot reconnect lists what is still changed and exits 1', { timeout: 60000 }, async () => {
  const server = new FakeObsServer()
  server.obs.filters = {}
  await server.start()
  const child = spawn(process.execPath, [path.join(__dirname, 'hub-check-blur.cjs')],
    { env: { PATH: process.env.PATH, OBS_HUB_WS_ADDRESS: server.url } })
  let out = ''
  child.stdout.on('data', (d) => { out += d })
  const call = server.obs.call.bind(server.obs)
  let dropped = false
  server.obs.call = async (req, data) => {
    const result = await call(req, data)
    if (!dropped && req === 'SetSourceFilterEnabled' && data.filterName === 'Blur' && data.filterEnabled === true) {
      dropped = true
      setImmediate(async () => {
        server.dropClients()
        await server.stop()
      })
    }
    return result
  }
  try {
    const code = await new Promise((resolve) => child.on('close', resolve))
    assert.equal(code, 1, out)
    assert.match(out, /RESULT: FAIL/)
    assert.match(out, /FAIL  still changed in OBS/)
    assert.match(out, /source "RTMP 1" filter "Blur"/)
    assert.match(out, /filter "Blur helper \(keep on\)"/)
    assert.match(out, /scene preview "Scene B"/)
  } finally {
    child.kill('SIGKILL')
    await server.stop()
  }
})

test('a fake OBS that stops answering at any request ends the check, restores or lists what is left, never PASS', { timeout: 120000 }, () => assertSweep('hub-check-blur.cjs'))

test('SIGINT while a request is unanswered ends the check and restores OBS', { timeout: 60000 }, () => assertSigintWhileUnanswered('hub-check-blur.cjs', 'GetSceneList'))

test('a frozen fake that never answers the handshake ends connect and reconnect within the limit', { timeout: 60000 }, async () => {
  await assertFrozenConnect('hub-check-blur.cjs')
  await assertFrozenReconnect('hub-check-blur.cjs')
})

test('SIGINT ends a frozen initial connect', { timeout: 60000 }, () => assertFrozenConnectSigint('hub-check-blur.cjs'))

test('a create that takes effect after the limit is named may still take effect', { timeout: 60000 }, () => assertLateCreate('hub-check-blur.cjs'))

test('a transition that takes effect after the limit is named may still take effect', { timeout: 60000 }, () => assertLateTransition('hub-check-blur.cjs'))

test('pre-existing filters are kept and put back to their recorded state', async () => {
  const fake = fresh() // each source already has a disabled Blur; RTMP 2 has it enabled
  const helper = 'Blur helper (keep on)'
  fake.filters = {
    'RTMP 1': { Blur: false, [helper]: true, Color: true },
    'RTMP 2': { Blur: true, [helper]: true },
    'REC 1': { Blur: false, [helper]: true },
  }
  const { result, lines } = await run(fake)
  assert.equal(result.passed, true, lines.join('\n'))
  assert.deepEqual(fake.filters, {
    'RTMP 1': { Blur: false, [helper]: true, Color: true },
    'RTMP 2': { Blur: true, [helper]: true },
    'REC 1': { Blur: false, [helper]: true },
  })
  assert.equal(fake.count('CreateSourceFilter'), 0)
})

test('refuses while streaming or recording, and changes nothing', async () => {
  for (const key of ['streaming', 'recording']) {
    const fake = fresh()
    fake[key] = true
    const { result, lines } = await run(fake)
    assert.equal(result.passed, false)
    assert.match(lines[0], /^FAIL  not streaming or recording/)
    assert.match(lines.at(-1), /^RESULT: FAIL/)
    assert.equal(fake.count('CreateSourceFilter'), 0)
    assert.equal(fake.count('SetSourceFilterEnabled'), 0)
    assert.ok(!lines.some((l) => /Program pane/.test(l)))
  }
})

test('a blur that does not change the picture fails, and is still cleaned up', async () => {
  const fake = fresh()
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => req === 'GetSourceScreenshot' ? { imageData: 'data:image/png;base64,' + SHARP_PNG.toString('base64') } : call(req, data)
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.ok(lines.some((l) => l.startsWith('FAIL  program picture is clearly less sharp')))
  assert.ok(noFilters(fake))
})

test('a blurred DSK source fails the DSK step', async () => {
  const fake = fresh()
  fake.filters.Header = { Blur: true }
  const { lines } = await run(fake)
  assert.ok(lines.some((l) => l.startsWith('FAIL  no DSK source has Blur enabled') && l.includes('DSK 1 / Header')), lines.join('\n'))
  assert.deepEqual(fake.filters.Header, { Blur: true }) // not the check's to touch
})

test('no DSK scene found fails instead of passing silently; HUB_CHECK_DSK_SCENES names one', async () => {
  const fake = fresh()
  delete fake.scenes['DSK 1']
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.ok(lines[1].includes('HUB_CHECK_DSK_SCENES'))
  const fake2 = fresh()
  fake2.scenes['Keyer'] = fake2.scenes['DSK 1']
  delete fake2.scenes['DSK 1']
  assert.equal((await run(fake2, { HUB_CHECK_DSK_SCENES: 'Keyer' })).result.passed, true)
})

test('a flat starting picture fails: there is nothing to blur', async () => {
  const fake = fresh()
  const flat = 'data:image/png;base64,' + encodePng(32, 18, () => 128).toString('base64')
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => req === 'GetSourceScreenshot' ? { imageData: flat } : call(req, data)
  const { result } = await run(fake)
  assert.equal(result.passed, false)
})

test('setup dying half-way still has its filters removed', async () => {
  const fake = fresh()
  fake.failIf = (req, d) => req === 'CreateSourceFilter' && d.sourceName === 'REC 1'
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  fake.failIf = null
  assert.ok(noFilters(fake), JSON.stringify(fake.filters))
  assert.ok(lines.some((l) => l.startsWith('PASS  filters created by the check removed')), lines.join('\n'))
})

test('a restore OBS did not take is reported as FAIL', async () => {
  const fake = fresh()
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => req === 'RemoveSourceFilter' ? {} : call(req, data) // swallowed
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.ok(lines.some((l) => l.startsWith('FAIL  filters created by the check removed')))
})

// Fails the check part-way (the first screenshot after blur is on), then makes the cleanup read of
// one source fail `reads` times.
function failMidCheckThenRestoreReads(fake, source, reads) {
  let restoring = false
  let left = reads
  fake.failIf = (req, d) => {
    if (req === 'GetSourceScreenshot' && fake.filters['RTMP 1']?.Blur) { restoring = true; return true }
    if (restoring && req === 'GetSourceFilterList' && d.sourceName === source && left > 0) { left--; return true }
    return false
  }
}

test('part-way check, then a transient cleanup read failure on one source: retried, fully restored', async () => {
  const fake = fresh()
  failMidCheckThenRestoreReads(fake, 'RTMP 1', 2)
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false) // the check itself failed part-way
  assert.ok(noFilters(fake), JSON.stringify(fake.filters))
  assert.ok(lines.some((l) => l.startsWith('PASS  filters created by the check removed')), lines.join('\n'))
})

test('part-way check, then a permanent cleanup read failure: other sources still restored, the stuck one is a FAIL', async () => {
  const fake = fresh()
  failMidCheckThenRestoreReads(fake, 'RTMP 1', Infinity)
  const { result, lines } = await run(fake)
  assert.equal(result.passed, false)
  assert.deepEqual(fake.filters['RTMP 2'], {})
  assert.deepEqual(fake.filters['REC 1'], {})
  assert.ok(lines.some((l) => l.startsWith('FAIL  filters restored on RTMP 1')), lines.join('\n'))
  assert.ok(!lines.some((l) => l.startsWith('FAIL  filters restored on RTMP 2')))
  assert.match(lines.at(-1), /^RESULT: FAIL/)
})

test('an unrelated filter that appears during the check is not removed', async () => {
  const fake = fresh()
  const call = fake.call.bind(fake)
  fake.call = async (req, data) => {
    const out = await call(req, data)
    if (req === 'CreateSourceFilter' && data.sourceName === 'RTMP 1') fake.filters['RTMP 1'].Color = true // another operator
    return out
  }
  const { result, lines } = await run(fake)
  assert.equal(fake.filters['RTMP 1'].Color, true)
  assert.equal(fake.filters['RTMP 1'].Blur, undefined)
  assert.equal(fake.filters['RTMP 1']['Blur helper (keep on)'], undefined)
  assert.equal(result.passed, true, lines.join('\n'))
})

test('#57: the Studio Mode transition is given a long Stinger to end', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fake = new FakeObs()
  let done = false, failed = null
  const run = studioTransition(fake, 'Scene A').then(() => { done = true }, (err) => { failed = err })
  for (let i = 0; i < 10; i++) await new Promise(setImmediate)
  t.mock.timers.tick(9000)
  for (let i = 0; i < 10; i++) await new Promise(setImmediate)
  assert.equal(failed, null)
  fake.emit('SceneTransitionEnded', {})
  await run
  assert.equal(done, true)
})

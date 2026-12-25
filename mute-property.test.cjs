// #41: what holds while the mute flag is on, checked after every event on the fake OBS.
// Rule 1: the bot writes nothing above -inf. Rule 2: a source it has silenced stays at -inf, whatever scene it is in.
// Rule 4: the box says `Mute: on` only when every silenced source and every program media source reads -inf.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { ObsManager } = require('./obs.cjs')
const { FakeObs, SRC, INPUT } = require('./fake-obs.cjs')

const INF = -100
const SCENES = ['Scene A', 'Scene B', 'Scene C', 'Scene D'] // RTMP 1, RTMP 2, REC 1, no media
const media = (fake) => [fake.program, fake.preview].flatMap((scene) => fake.scenes[scene])
  .filter((i) => i.inputKind === 'ffmpeg_source').map((i) => i.sourceName)

// The whole bot against the fake OBS, on mocked time, with the three rules watched on every write and every tick.
async function studio(t) {
  t.mock.method(console, 'log', () => {})
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mute-property-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json'), unison_cover_url: 'http://example.invalid/cover' }
  const fake = new FakeObs()
  fake.scenes['Scene C'] = [{ ...SRC('REC 1'), sceneItemId: 1 }]
  fake.scenes['Scene D'] = [{ sourceName: 'Header', inputKind: 'image_source', sceneItemId: 1, sceneItemEnabled: true }]

  const s = {
    obsRun: 0, // counts OBS restarts: a restarted OBS has none of the old requests
    edits: 0,
    fake, m: null, client: null, violations: [], trace: [],
    silenced: new Set(), // silenced by the bot while the flag was on, and since then neither moved nor reset
    late: new Map(), // source -> raises sent and not yet applied
    faults: [], // {match, run} for one request each
  }
  const note = (what) => s.violations.push(`${what} [after: ${s.trace.slice(-6).join(' | ')}]`)

  const check = () => {
    const m = s.m
    if (!m.muteOn) { s.silenced.clear(); return }
    const says = !m.muteUnconfirmed
    for (const name of s.silenced) {
      const dB = fake.inputs[name].volumeDb
      if (dB > INF && !s.late.get(name)) note(`rule 2: ${name} at ${dB}`)
    }
    if (!says) return
    for (const name of new Set([...media(fake), ...s.silenced])) {
      if (fake.inputs[name].volumeDb > INF) note(`rule 4: the box says on with ${name} at ${fake.inputs[name].volumeDb}`)
    }
  }

  const apply = async (req, data) => {
    const out = await fake.call(req, data)
    if (req === 'TriggerStudioModeTransition') {
      s.client.emit('SceneTransitionStarted', {})
      s.client.emit('CurrentProgramSceneChanged', { sceneName: fake.program })
      setTimeout(() => s.client.emit('SceneTransitionEnded', {}), 50)
    }
    return out
  }
  fake.on('obsEvent', (type, data) => { if (type === 'InputVolumeChanged') s.client.emit(type, data) })

  // Each bot has its own connection: a dead one sends nothing more and hears nothing.
  s.boot = async () => {
    const client = new EventEmitter()
    client.dead = false
    client.connect = async () => {}
    client.disconnect = () => {}
    client.call = (req, data = {}) => {
      if (client.dead) return new Promise(() => {})
      const raise = req === 'SetInputVolume' && data.inputVolumeMul !== 0 && data.inputVolumeDb > INF
      if (raise && s.m.muteOn) note(`rule 1: wrote ${data.inputVolumeDb} to ${data.inputName}`)
      const silence = req === 'SetInputVolume' && !raise
      const send = async () => {
        const out = await apply(req, data)
        if (silence && s.m.muteOn && !client.dead) s.silenced.add(data.inputName)
        return out
      }
      const i = s.faults.findIndex((f) => f.match(req, data))
      if (i < 0) return send()
      const fault = s.faults[i]
      if (!fault.keep) s.faults.splice(i, 1)
      // A silence OBS does not take leaves the source as it was: only the box has to own up to it.
      if (silence) s.silenced.delete(data.inputName)
      return fault.run(send, raise ? data.inputName : null)
    }
    s.client = client
    s.m = new ObsManager({ get: (k) => conf[k] }, null, { client, autoConnect: true, reconnectIntervalMs: 20, now: () => Date.now() })
    s.m.coverConfigured = true
    s.m.transitionCrossfadeDurationSecs = 2
    s.m.transitionVisualDelaySecs = 1
    await s.adv(100)
  }

  s.adv = async (ms) => {
    for (let done = 0; done < ms; done += 10) {
      for (let i = 0; i < 3; i++) await new Promise(setImmediate)
      if (s.m) check()
      t.mock.timers.tick(10)
    }
    for (let i = 0; i < 5; i++) await new Promise(setImmediate)
    if (s.m) check()
  }
  s.check = check
  s.db = (n) => fake.inputs[n].volumeDb
  s.kill = () => {
    s.client.dead = true
    s.client.removeAllListeners()
    s.m.close()
  }

  // --- events ---
  s.cut = (scene) => {
    fake.program = scene
    s.client.emit('SceneTransitionStarted', {})
    s.client.emit('CurrentProgramSceneChanged', { sceneName: scene })
    const client = s.client
    setTimeout(() => client.emit('SceneTransitionEnded', {}), 600)
  }
  s.preview = (scene) => {
    fake.preview = scene
    s.client.emit('CurrentPreviewSceneChanged', { sceneName: scene })
  }
  s.move = (name, dB) => {
    s.silenced.delete(name)
    fake.inputs[name].volumeDb = dB
    s.client.emit('InputVolumeChanged', { inputName: name, inputVolumeDb: dB })
  }
  const writeTo = (name) => (req, data) => req === 'SetInputVolume' && (!name || data.inputName === name)
  s.refuse = (match = writeTo()) => s.faults.push({ match,
    run: async () => { throw Object.assign(new Error('500 request failed'), { code: 500 }) } })
  // The next write gets its answer, and takes effect, only `ms` later: past 5 s the bot has given up on it.
  s.hang = (ms, name) => s.faults.push({ match: writeTo(name),
    run: (send, raised) => {
      if (raised) s.late.set(raised, (s.late.get(raised) ?? 0) + 1)
      const obsRun = s.obsRun
      return new Promise((resolve, reject) => setTimeout(async () => {
        if (obsRun === s.obsRun) {
          try { resolve(await send()) } catch (err) { reject(err) }
        }
        // The bot gets a moment to act on what has just landed.
        if (raised) setTimeout(() => s.late.set(raised, s.late.get(raised) - 1), 50)
      }, ms))
    } })
  // Refuses every matching request until the returned function is called.
  s.refuseAlways = (match) => {
    const fault = { match, keep: true, run: async () => { throw Object.assign(new Error('500 request failed'), { code: 500 }) } }
    s.faults.unshift(fault)
    return () => { s.faults = s.faults.filter((f) => f !== fault) }
  }
  // The operator edits a scene in OBS: a source is deleted, renamed or added.
  s.remove = (name) => {
    delete fake.inputs[name]
    for (const scene of Object.keys(fake.scenes)) fake.scenes[scene] = fake.scenes[scene].filter((i) => i.sourceName !== name)
    s.silenced.delete(name)
  }
  s.rename = (from, to) => {
    fake.inputs[to] = fake.inputs[from]
    delete fake.inputs[from]
    for (const item of Object.values(fake.scenes).flat()) if (item.sourceName === from) item.sourceName = to
    if (s.silenced.delete(from)) s.silenced.add(to)
    s.client.emit('InputNameChanged', { oldInputName: from, inputName: to })
  }
  s.add = (scene, name, dB) => {
    fake.inputs[name] = INPUT(dB)
    const sceneItemId = 100 + Object.keys(fake.inputs).length
    fake.scenes[scene].push({ ...SRC(name), sceneItemId })
    s.client.emit('SceneItemCreated', { sceneName: scene, sourceName: name, sceneItemId })
  }
  s.restartObs = async (dB) => {
    s.client.emit('ConnectionClosed')
    s.obsRun++
    s.silenced.clear()
    for (const input of Object.values(fake.inputs)) input.volumeDb = dB ?? input.volumeDb
    await s.adv(100)
  }
  s.restartBot = async () => {
    s.kill()
    await s.boot()
  }

  t.after(() => {
    s.kill()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  await s.boot()
  return s
}

const clean = (s) => assert.deepEqual(s.violations.slice(0, 3), [])

// Runs a press or poll to its end, with the clock moving.
async function done(s, work) {
  let over = false
  work.catch(() => {}).then(() => { over = true })
  for (let i = 0; !over && i < 100; i++) await s.adv(100)
  assert.ok(over, 'still not answered after 10 s')
}

// A running bot with the program muted by a person; RTMP 2 in preview at the given level.
async function muted(t, previewDB = INF) {
  const s = await studio(t)
  s.move('RTMP 2', previewDB)
  s.preview('Scene B')
  await s.adv(100)
  await s.m.setMute(true)
  await s.adv(100)
  assert.equal(s.db('RTMP 1'), INF)
  return s
}

async function transition(s) {
  const { failure } = await s.m.transition()
  return { done: failure }
}

// --- Round 3, point 1: a silenced source stays silenced, wherever the program goes. ---

const unanswered = (s) => s.faults.push({ match: (req) => req === 'TriggerStudioModeTransition', run: () => new Promise(() => {}) })
const LEAVING = {
  'a cut made in OBS': async (s) => { s.cut('Scene B') },
  'a cut to a scene with no media source': async (s) => { s.cut('Scene D') },
  'a cut made while the bot was down': async (s) => {
    s.kill()
    s.fake.program = 'Scene B'
    await s.boot()
  },
  'a transition OBS does not answer': async (s) => { unanswered(s); await transition(s) },
  'a transition OBS refuses': async (s) => { s.refuse((req) => req === 'TriggerStudioModeTransition'); await transition(s) },
}
for (const [label, leave] of Object.entries(LEAVING)) {
  test(`muted, then ${label}: the manual mute is released and sound comes back`, async (t) => {
    const s = await muted(t, label === 'a transition OBS refuses' ? -12 : INF)
    await leave(s)
    await s.adv(12000)
    clean(s)
    const stillOnAir = label === 'a transition OBS refuses' || label === 'a transition OBS does not answer'
    if (stillOnAir) {
      assert.equal(s.m.muteOn, true)
      assert.equal(s.db('RTMP 1'), INF)
    } else {
      assert.equal(s.m.muteOn, false)
      // A source that left Program by a change in OBS stays silent. A restart moves it back.
      const leftInObs = label === 'a cut made in OBS' || label === 'a cut to a scene with no media source'
      assert.equal(s.db('RTMP 1'), leftInObs ? INF : -6)
    }
  })
}

test('muted, then a transition overtaken by a third scene: the manual mute stays on', async (t) => {
  const s = await muted(t)
  await transition(s)
  await s.adv(500)
  s.cut('Scene C')
  await s.adv(12000)
  assert.deepEqual([s.m.muteOn, s.m.muteUnconfirmed, s.db('RTMP 1'), s.db('RTMP 2'), s.db('REC 1')], [true, false, INF, INF, INF])
  await done(s, s.m.toggleMute())
  assert.deepEqual([s.m.muteOn, s.db('RTMP 1'), s.db('RTMP 2'), s.db('REC 1')], [false, INF, INF, -20])
  clean(s)
})

test('a manual mute released by a cut leaves the source that left Program silent', async (t) => {
  const s = await muted(t)
  s.cut('Scene B')
  await s.adv(1000)
  assert.equal(s.m.muteOn, false)
  assert.equal(s.db('RTMP 1'), INF)
})

// --- Round 3, point 2: a silence never waits for an older write. ---

for (const [label, how] of [['press', (s) => s.m.setMute(true)]]) {
  test(`an unanswered program volume press does not delay the mute ${label}`, async (t) => {
    const s = await studio(t)
    s.hang(1e9, 'RTMP 1')
    s.m.nudgeProgramSofter()
    await s.adv(100)
    how(s).catch(() => {})
    await s.adv(50)
    assert.equal(s.db('RTMP 1'), INF)
    clean(s)
  })

  test(`an unanswered fade step does not delay the mute ${label}`, async (t) => {
    const s = await studio(t)
    s.preview('Scene B')
    await s.adv(100)
    await transition(s)
    await s.adv(300)
    s.hang(1e9, 'RTMP 1')
    await s.adv(100)
    how(s).catch(() => {})
    await s.adv(50)
    assert.equal(s.db('RTMP 1'), INF)
    await s.adv(20000)
    assert.equal(s.db('RTMP 1'), INF)
    clean(s)
  })
}

test('an older write that lands after the silence is silenced again', async (t) => {
  const s = await studio(t)
  s.hang(3000, 'RTMP 1')
  s.m.nudgeProgramSofter()
  await s.adv(100)
  s.m.setMute(true).catch(() => {})
  await s.adv(100)
  assert.equal(s.db('RTMP 1'), INF)
  await s.adv(4000)
  assert.deepEqual([s.db('RTMP 1'), s.m.muteUnconfirmed], [INF, false])
  await s.m.setMute(false)
  assert.equal(s.db('RTMP 1'), -6.5)
  clean(s)
})

// --- Round 3, point 3: a muted transition raises nothing, also not a fader a person moved. ---

test('a muted transition does not fade up a fader a person moved', async (t) => {
  const s = await muted(t)
  await transition(s)
  await s.adv(500)
  s.move('RTMP 2', -20)
  await s.adv(10000)
  assert.equal(s.db('RTMP 2'), -20)
  assert.equal(s.m.muteOn, true)
  clean(s)
})

// --- A crash in a muted fade keeps both levels, and the scene in program says which. ---

for (const [when, delay, program, want] of [['before', 5, 'Scene A', [-6, INF]], ['after', 0.1, 'Scene B', [INF, -12]]]) {
  test(`a bot crash in the middle of a muted fade, ${when} the switch`, async (t) => {
    const s = await muted(t)
    s.m.transitionVisualDelaySecs = delay
    s.m.transitionTargetDB = -12
    await transition(s)
    await s.adv(when === 'after' ? 120 : 1000)
    assert.equal(s.fake.program, program)
    await s.restartBot()
    await s.m.setMute(false)
    await s.adv(1000)
    assert.deepEqual([s.db('RTMP 1'), s.db('RTMP 2')], want)
  })
}

test('mute state:auto waits for the end of a transition', async (t) => {
  const s = await muted(t, -12)
  const { done } = await transition(s)
  await s.adv(100)
  const release = s.m.releaseMuteHold()
  await s.adv(100)
  assert.equal(s.m.muteOn, true)
  assert.equal(s.db('RTMP 2'), INF, 'sound does not come back mid-transition')
  await s.adv(3000)
  await release
  await done
  await s.adv(1000)
  assert.equal(s.m.muteOn, false)
  assert.equal(s.db('RTMP 2'), -12)
  clean(s)
})

// --- The preview is held too, and its buttons change only the level for later. ---

test('Z1: muted, no transition, preview Unmute pressed: nothing is raised', async (t) => {
  const s = await muted(t)
  s.m.transitionTargetDB = -12
  await s.m.unmutePreviewSource()
  await s.adv(100)
  assert.deepEqual([s.db('RTMP 2'), s.m.muteUnconfirmed], [INF, false])
  await s.m.setMute(false)
  await s.adv(100)
  assert.equal(s.db('RTMP 2'), -12)
  clean(s)
})

test('a preview source that was up is silenced by the mute, and comes back after it', async (t) => {
  const s = await muted(t, -12)
  assert.equal(s.db('RTMP 2'), INF)
  s.m.nudgePreviewSofter()
  await s.adv(100)
  assert.equal(s.db('RTMP 2'), INF)
  await s.m.setMute(false)
  await s.adv(100)
  assert.equal(s.db('RTMP 2'), -12.5)
  clean(s)
})

// --- A late write of the bot's is never a person's move. ---

test('Z2: a fade step lands after the mute has silenced, past its time limit', async (t) => {
  const s = await studio(t)
  s.preview('Scene B')
  s.m.transitionCrossfadeDurationSecs = 20
  s.m.transitionVisualDelaySecs = 25
  await s.adv(100)
  await transition(s)
  await s.adv(1000)
  s.hang(8000, 'RTMP 1')
  await s.adv(100)
  s.m.setMute(true).catch(() => {}) // not awaited: its answer needs the clock to move
  await s.adv(12000)
  assert.deepEqual([s.db('RTMP 1'), s.m.muteUnconfirmed], [INF, false])
  clean(s)
})

test('a silence that lands after mute off does not leave the program silent', async (t) => {
  const s = await studio(t)
  s.hang(7000, 'RTMP 1')
  s.m.setMute(true).catch(() => {})
  await s.adv(1000)
  s.m.setMute(false).catch(() => {})
  await s.adv(20000)
  assert.deepEqual([s.db('RTMP 1'), s.m.muteUnconfirmed], [-6, false])
})

// --- Round 4: only the program, or what a transition brings in, can make a mute fail. ---

const silenceOf = (name) => (req, data) => req === 'SetInputVolume' && data.inputName === name && data.inputVolumeMul === 0

// Every level written to RTMP 1 from here on.
function writesToProgram(s) {
  const seen = []
  s.refuseAlways((req, data) => { if (req === 'SetInputVolume' && data.inputName === 'RTMP 1') seen.push(data.inputVolumeMul === 0 ? INF : data.inputVolumeDb); return false })
  return seen
}

async function withPreview(t, dB = -12) {
  const s = await studio(t)
  s.move('RTMP 2', dB)
  s.preview('Scene B')
  await s.adv(100)
  return s
}

test('Mute with the preview source deleted: the program is muted', async (t) => {
  const s = await withPreview(t)
  s.remove('RTMP 2')
  await done(s, s.m.setMute(true))
  assert.deepEqual([s.m.muteOn, s.db('RTMP 1'), s.m.muteUnconfirmed], [true, INF, false])
  clean(s)
})

test('a manual mute with the preview source deleted: the program is muted', async (t) => {
  const s = await withPreview(t)
  s.remove('RTMP 2')
  const written = writesToProgram(s)
  await done(s, s.m.setMute(true))
  assert.deepEqual([written, s.m.muteOn, s.m.muteUnconfirmed], [[INF], true, false])
  clean(s)
})

test('a refused silence on the preview source leaves the mute on, not confirmed, and is retried', async (t) => {
  const s = await withPreview(t)
  const allow = s.refuseAlways(silenceOf('RTMP 2'))
  await done(s, s.m.setMute(true))
  assert.deepEqual([s.m.muteOn, s.db('RTMP 1'), s.db('RTMP 2'), s.m.muteUnconfirmed], [true, INF, -12, true])
  allow()
  await s.adv(2500)
  assert.deepEqual([s.db('RTMP 2'), s.m.muteUnconfirmed], [INF, false])
  clean(s)
})

test('a refused source outside the program is silenced with the cut that puts it on air', async (t) => {
  const s = await withPreview(t)
  const allow = s.refuseAlways(silenceOf('RTMP 2'))
  await done(s, s.m.setMute(true))
  s.preview('Scene D') // held still, though in neither scene now
  await s.adv(100)
  assert.equal(s.m.muteUnconfirmed, true)
  allow()
  s.cut('Scene B')
  await s.adv(20)
  assert.equal(s.db('RTMP 2'), INF)
  clean(s)
})

test('a refused source that a cut puts on air: the box says so, then the manual mute is released when the scene settles', async (t) => {
  const s = await withPreview(t)
  s.refuseAlways(silenceOf('RTMP 2'))
  await done(s, s.m.setMute(true))
  s.cut('Scene B')
  assert.equal(s.m.muteUnconfirmed, true)
  await s.adv(1000)
  assert.deepEqual([s.m.muteOn, s.db('RTMP 2'), s.m.muteUnconfirmed], [false, -12, false])
  clean(s)
})

test('a refused source that a transition brings in is silenced before the switch', async (t) => {
  const s = await withPreview(t, INF)
  s.add('Scene B', 'REC 2', -15) // a second media source: the fade does not step it
  await s.adv(100)
  const allow = s.refuseAlways(silenceOf('REC 2'))
  await done(s, s.m.setMute(true))
  allow()
  let atSwitch
  s.refuseAlways((req) => { if (req === 'TriggerStudioModeTransition') atSwitch = s.db('REC 2'); return false })
  s.m.transitionVisualDelaySecs = 0.2
  await transition(s)
  await s.adv(1000)
  assert.equal(atSwitch, INF)
  clean(s)
})

test('a mute refused on the source a running transition brings in still fails', async (t) => {
  const s = await withPreview(t, INF)
  await transition(s)
  await s.adv(200)
  s.refuseAlways(silenceOf('RTMP 2'))
  let failed = false
  await done(s, s.m.setMute(true).catch(() => { failed = true }))
  assert.deepEqual([failed, s.m.muteOn], [true, false])
})

test('a source renamed under mute is held under its new name and gets its level back', async (t) => {
  const s = await withPreview(t)
  await done(s, s.m.setMute(true))
  s.rename('RTMP 2', 'RTMP 9')
  await s.adv(2500)
  assert.deepEqual([s.db('RTMP 9'), s.m.muteUnconfirmed], [INF, false])
  await done(s, s.m.setMute(false))
  assert.equal(s.db('RTMP 9'), -12)
  clean(s)
})

test('a source deleted and replaced under mute: the new one is silenced', async (t) => {
  const s = await withPreview(t)
  await done(s, s.m.setMute(true))
  s.remove('RTMP 2')
  s.add('Scene B', 'REC 2', -10)
  await s.adv(1000)
  assert.deepEqual([s.db('REC 2'), s.m.muteUnconfirmed], [INF, false])
  clean(s)
})

// --- Parts of the model no case above depends on. ---

test('after a lost connection the box does not say on before the held faders are read', async (t) => {
  const s = await muted(t)
  await done(s, s.m.setCoverState(true))
  // Hold the reconnect between the scene reads and the reading of the saved mute state.
  s.faults.push({ match: (req) => req === 'SetSourceFilterEnabled', run: () => new Promise(() => {}) })
  await s.restartObs(-8)
  assert.equal(s.m.muteUnconfirmed, true)
})

test('a bot that restarts while muted raises nothing while it is still connecting', async (t) => {
  const s = await muted(t)
  s.kill()
  s.faults.push({ match: (req) => req === 'GetCurrentPreviewScene', run: () => new Promise(() => {}) })
  await s.boot()
  s.m.nudgeProgramLouder()
  await s.adv(100)
  assert.equal(s.db('RTMP 1'), INF)
})

// --- The property: any order of events keeps the rules. ---

function random(seed) {
  let a = seed
  const next = () => {
    a = (a + 0x6D2B79F5) | 0
    let x = Math.imul(a ^ (a >>> 15), 1 | a)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
  return (list) => list[Math.floor(next() * list.length)]
}

const EVENTS = {
  'press on': (s) => { s.m.setMute(true).catch(() => {}) },
  'press off': (s) => { s.m.setMute(false).catch(() => {}) },
  'auto on': (s) => { s.m.setCoverState(true).catch(() => {}) },
  'auto off': (s) => { s.m.setCoverState(false).catch(() => {}) },
  'hand back to auto': (s) => { s.m.releaseMuteHold().catch(() => {}) },
  transition: (s, pick) => {
    s.preview(pick(SCENES))
    const how = pick(['ok', 'ok', 'refused', 'unanswered', 'overtaken'])
    if (how === 'refused') s.refuse((req) => req === 'TriggerStudioModeTransition')
    if (how === 'unanswered') unanswered(s)
    if (how === 'overtaken') {
      const scene = pick(SCENES)
      setTimeout(() => s.cut(scene), pick([200, 900, 1500]))
    }
    s.trace.push(how)
    setTimeout(() => { s.m.transition().catch(() => {}) }, 50)
  },
  cut: (s, pick) => { s.cut(pick(SCENES)) },
  'person moves a fader': (s, pick) => { s.move(pick(Object.keys(s.fake.inputs)), pick([INF, -30, -20, -3])) },
  'volume press': (s, pick) => {
    const press = pick(['nudgeProgramSofter', 'nudgeProgramLouder', 'nudgePreviewSofter', 'nudgePreviewLouder', 'unmutePreviewSource', 'mutePreviewSource'])
    s.trace.push(press)
    Promise.resolve(s.m[press]()).catch(() => {})
  },
  'preview button': (s, pick) => { Promise.resolve(s.m.setPreviewSourceVolume(pick([-10, -25]))).catch(() => {}) },
  'late write': (s, pick) => { s.hang(pick([6000, 8000, 12000])) },
  'bot crash in a muted fade': async (s, pick) => {
    s.m.setMute(true).catch(() => {})
    await s.adv(100)
    s.preview(pick(SCENES))
    await s.adv(100)
    s.m.transition().catch(() => {})
    await s.adv(pick([500, 1500, 2500]))
    await s.restartBot()
  },
  'hung write': (s, pick) => { s.hang(pick([200, 3000, 7000, 1e9])) },
  'refused write': (s) => { s.refuse() },
  'preview source deleted or renamed': (s, pick) => {
    const scene = s.fake.preview
    const name = s.fake.scenes[scene].find((i) => i.inputKind === 'ffmpeg_source')?.sourceName
    if (!name) return
    const next = `${name.split(' #')[0]} #${++s.edits}`
    const how = pick(['renamed', 'deleted', 'replaced'])
    s.trace.push(how)
    if (how === 'renamed') return s.rename(name, next)
    s.remove(name)
    if (how === 'replaced') s.add(scene, next, pick([INF, -10]))
  },
  'OBS restart': (s, pick) => s.restartObs(pick([undefined, -8])),
  'bot restart': (s) => s.restartBot(),
}

const SEEDS = Array.from({ length: 60 }, (_, i) => i + 1)

test('the rules hold after every event of a random run', async (t) => {
  for (const seed of SEEDS) {
    await t.test(`seed ${seed}`, async (t) => {
      const pick = random(seed)
      const s = await studio(t)
      for (let i = 0; i < 30; i++) {
        const name = pick(Object.keys(EVENTS))
        s.trace.push(name)
        await EVENTS[name](s, pick)
        s.check()
        await s.adv(pick([10, 50, 300, 1500, 6000]))
        clean(s)
      }
      // Whatever happened, mute off gets every fader released in the end.
      s.faults.length = 0
      await s.adv(20000)
      s.m.setMute(false).catch(() => {})
      await s.adv(20000)
      assert.deepEqual([s.m.muteOn, s.m.muteUnconfirmed], [false, false])
      clean(s)
    })
  }
})

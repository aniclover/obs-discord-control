// #62: after a scene change every media source that is not in Program is at -inf.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { CommandManager } = require('./commands.cjs')
const { FakeObs, SRC, INPUT } = require('./fake-obs.cjs')
const { FakeChannel, slashInteraction, buttonInteraction } = require('./test/fakes/discord.cjs')
const { waitFor } = require('./test/helpers.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const OFF = -100
const TARGET = -12.5

/**
 * A manager that has run the connect setup over the fake OBS: "Scene A" (RTMP 1) on program at -6 dB, "Scene B"
 * (RTMP 2) in preview at -inf, REC 1 and REC 2 in neither, all four in "RTMP All". "Pair" holds two media sources.
 */
async function studio(t, { connect = true, levels = {} } = {}) {
  t.mock.method(console, 'log', () => {})
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-silence-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json'), transition_advance_enabled: false, tt_transition_direction: 'none' }
  const get = { get: (key) => conf[key] }
  const fake = new FakeObs()
  fake.inputs['REC 2'] = INPUT(OFF)
  fake.scenes['RTMP All'].push({ ...SRC('REC 2'), sceneItemId: 4 })
  Object.assign(fake.scenes, {
    'Scene C': [SRC('REC 1')],
    Pair: [SRC('REC 1'), { ...SRC('REC 2'), sceneItemId: 2 }],
    Shared: [SRC('RTMP 2'), { ...SRC('RTMP 1'), sceneItemId: 2 }],
  })
  for (const [name, dB] of Object.entries({ 'RTMP 1': -6, 'RTMP 2': OFF, 'REC 1': OFF, ...levels })) fake.inputs[name].volumeDb = dB
  const call = fake.call.bind(fake)
  let hook = null
  fake.call = (req, data = {}) => hook ? hook(req, data, call) : call(req, data)
  let commands = null
  const m = new ObsManager(get, () => commands?.priorityUpdate(), { client: fake, autoConnect: false, reconnectIntervalMs: 3600_000 })
  m.isConnected = true
  t.after(() => {
    commands?.close()
    m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const idle = async () => {
    let count = -1
    while (count !== fake.log.length) {
      count = fake.log.length
      await sleep(80)
    }
  }
  const levelsNow = () => Object.fromEntries(Object.entries(fake.inputs).map(([name, input]) => [name, input.volumeDb]))
  /** OBS shows a scene, without any transition events: a cut. */
  const show = (side, sceneName) => {
    fake[side] = sceneName
    fake.emit(side === 'program' ? 'CurrentProgramSceneChanged' : 'CurrentPreviewSceneChanged', { sceneName })
  }
  const writes = (from = 0) => fake.log.slice(from).filter(([r]) => r === 'SetInputVolume').map(([, d]) => d)
  const raised = (name, from = 0) => writes(from).some((w) => w.inputName === name && w.inputVolumeMul !== 0)
  if (connect) {
    await m.connectNow()
    await idle()
    m.transitionTargetDB = TARGET
  }
  const channel = new FakeChannel()
  commands = new CommandManager(get, m, { streamListMsg: '-' }, { statusIntervalMs: 3600_000 })
  commands.ready(channel)
  await waitFor(() => channel.lastMessage?.of('edit').length >= 1)
  const box = () => channel.lastMessage.of('edit').at(-1).args[0].embeds[0].data.fields.find((f) => f.name === 'OBS Hub').value
  return { m, fake, commands, channel, idle, show, writes, raised, levelsNow, box, setHook: (h) => { hook = h } }
}

/** The bot's own transition, short, with OBS swapping the scenes as Studio Mode does. */
async function crossfade(s) {
  s.m.transitionCrossfadeDurationSecs = 0.2
  s.m.transitionVisualDelaySecs = 0.05
  s.setHook(async (req, data, call) => {
    if (req !== 'TriggerStudioModeTransition') return call(req, data)
    const [program, preview] = [s.fake.preview, s.fake.program]
    s.fake.log.push([req, data])
    s.fake.emit('SceneTransitionStarted', {})
    s.show('program', program)
    s.show('preview', preview)
    setTimeout(() => s.fake.emit('SceneTransitionEnded', {}), 30)
    return {}
  })
  const result = await s.m.transition()
  const notice = await result.failure
  await s.idle()
  s.setHook(null)
  return notice
}

const all = (rtmp1, rtmp2, rec1, rec2) => ({ 'RTMP 1': rtmp1, 'RTMP 2': rtmp2, 'REC 1': rec1, 'REC 2': rec2 })

test('#62 crossfade into a scene with two media sources: both are in Program, the rest ends at -inf', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Pair')
  await s.idle()
  s.fake.inputs['REC 2'].volumeDb = -3
  s.fake.inputs['RTMP 2'].volumeDb = -8
  s.m.transitionTargetDB = TARGET
  await crossfade(s)
  // Both are in Program now: the one the fade raised, and the second one at its own level.
  assert.deepEqual(s.levelsNow(), all(OFF, OFF, TARGET, -3))
})

test('#62 crossfade out of a scene with two media sources: both end at -inf', async (t) => {
  const s = await studio(t)
  s.show('program', 'Pair')
  s.show('preview', 'Scene B')
  await s.idle()
  s.fake.inputs['REC 2'].volumeDb = -3
  s.m.transitionTargetDB = TARGET
  await crossfade(s)
  assert.deepEqual(s.levelsNow(), all(OFF, TARGET, OFF, OFF))
})

test('#62 a cut: the incoming source at -inf is raised to the target, then the rest is lowered', async (t) => {
  const s = await studio(t, { levels: { 'RTMP 2': -9 } })
  const from = s.fake.log.length
  s.show('program', 'Pair')
  await s.idle()
  assert.deepEqual(s.levelsNow(), all(OFF, OFF, TARGET, OFF))
  const names = s.writes(from).map((w) => w.inputName)
  assert.equal(names[0], 'REC 1', 'raised first')
})

test('#62 a cut as Studio Mode makes it, swapping the preview, raises to the target from before the cut', async (t) => {
  const s = await studio(t)
  s.show('program', 'Scene B')
  s.show('preview', 'Scene A')
  await s.idle()
  assert.deepEqual(s.levelsNow(), all(OFF, TARGET, OFF, OFF))
})

test('#62 a program source that is up keeps its level', async (t) => {
  const s = await studio(t, { levels: { 'RTMP 2': -9 } })
  s.show('program', 'Scene B')
  await s.idle()
  assert.deepEqual(s.levelsNow(), all(OFF, -9, OFF, OFF))
  assert.equal(s.raised('RTMP 2'), false)
})

test('#62 a change made in OBS with a transition: nothing is lowered until it has ended', async (t) => {
  const s = await studio(t)
  s.fake.emit('SceneTransitionStarted', {})
  s.show('program', 'Scene C')
  await s.idle()
  assert.equal(s.levelsNow()['RTMP 1'], -6)
  s.fake.emit('SceneTransitionEnded', {})
  await s.idle()
  assert.deepEqual(s.levelsNow(), all(OFF, OFF, TARGET, OFF))
})

test('#62 nothing is lowered while OBS says a transition is under way, before its event has arrived', async (t) => {
  const s = await studio(t)
  s.setHook((req, data, call) => req === 'GetCurrentSceneTransitionCursor' ? Promise.resolve({ transitionCursor: 0.4 }) : call(req, data))
  s.show('program', 'Scene C')
  await s.idle()
  assert.equal(s.levelsNow()['RTMP 1'], -6)
})

test('#62 a source that is also in Program is never lowered', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Shared')
  await s.idle()
  assert.equal(s.levelsNow()['RTMP 1'], -6)
  s.show('program', 'Shared')
  s.show('preview', 'Scene A')
  await s.idle()
  assert.equal(s.levelsNow()['RTMP 1'], -6)
  assert.equal(s.writes().some((w) => w.inputName === 'RTMP 1'), false)
})

test('#62 while the program scene cannot be read, nothing is lowered', async (t) => {
  const s = await studio(t, { levels: { 'REC 2': -3 } })
  s.setHook((req, data, call) => req === 'GetSceneItemList' && data.sceneName === 'Scene C'
    ? Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 })) : call(req, data))
  const from = s.fake.log.length
  s.show('program', 'Scene C')
  s.show('preview', 'Scene B')
  await s.idle()
  assert.deepEqual(s.writes(from), [])
})

test('#62 two fast scene changes: the older pass is dropped, the new program source is never lowered', async (t) => {
  const s = await studio(t)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let held = false
  s.setHook(async (req, data, call) => {
    if (!held && req === 'GetCurrentSceneTransitionCursor') {
      held = true
      await gate
    }
    return call(req, data)
  })
  const from = s.fake.log.length
  s.show('program', 'Scene C')
  await s.idle()
  s.show('program', 'Scene A')
  await s.idle()
  release()
  await s.idle()
  assert.deepEqual(s.levelsNow(), all(-6, OFF, OFF, OFF))
  assert.equal(s.writes(from).some((w) => w.inputName === 'RTMP 1' && w.inputVolumeMul === 0), false)
})

test('#62 a transition stopped by a third scene leaves neither of its sources up', async (t) => {
  const s = await studio(t)
  s.m.transitionCrossfadeDurationSecs = 0.2
  s.m.transitionVisualDelaySecs = 0.1
  const result = await s.m.transition()
  s.fake.program = 'Scene C'
  s.fake.emit('CurrentProgramSceneChanged', { sceneName: 'Scene C' })
  assert.match(await result.failure, /Transition stopped/)
  await s.idle()
  assert.equal(s.levelsNow()['RTMP 1'], OFF)
  assert.equal(s.levelsNow()['RTMP 2'], OFF)
})

test('#62 mute on, then a cut: the old source is never raised, the incoming one gets the target', async (t) => {
  const s = await studio(t)
  await s.m.setMute(true)
  const from = s.fake.log.length
  s.show('program', 'Scene C')
  s.show('preview', 'Scene B')
  await s.idle()
  assert.equal(s.raised('RTMP 1', from), false)
  assert.equal(s.m.muteOn, false, 'a manual mute ends with its scene')
  assert.deepEqual(s.levelsNow(), all(OFF, OFF, TARGET, OFF))
})

test('#62 mute on during a change in OBS: nothing is raised while it is on, and the levels are right after', async (t) => {
  const s = await studio(t)
  await s.m.setMute(true)
  const from = s.fake.log.length
  s.fake.emit('SceneTransitionStarted', {})
  s.show('program', 'Scene C')
  await s.idle()
  assert.equal(s.writes(from).some((w) => w.inputVolumeMul !== 0), false)
  s.fake.emit('SceneTransitionEnded', {})
  await s.idle()
  assert.deepEqual(s.levelsNow(), all(OFF, OFF, TARGET, OFF))
})

test('#62 a refused write is named in the status box, and the line goes once a pass succeeds', async (t) => {
  const s = await studio(t)
  s.fake.inputs['REC 2'].volumeDb = -3
  s.setHook((req, data, call) => req === 'SetInputVolume' && data.inputName === 'REC 2'
    ? Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 })) : call(req, data))
  s.show('program', 'Scene C')
  await s.idle()
  await sleep(1100)
  assert.match(s.box(), /Could not set to -inf: REC 2\. Check the level\./)
  s.setHook(null)
  s.show('program', 'Scene A')
  await s.idle()
  await sleep(1100)
  assert.doesNotMatch(s.box(), /Could not set/)
})

test('#62 a reconnect moves no fader', async (t) => {
  const s = await studio(t)
  s.fake.emit('ConnectionClosed')
  s.fake.inputs['REC 2'].volumeDb = -3
  s.fake.program = 'Scene C'
  const from = s.fake.log.length
  await s.m.connectNow()
  await s.idle()
  assert.deepEqual(s.writes(from), [])
})

test('#62 a source in neither scene that was raised by hand in OBS is at -inf after the next change', async (t) => {
  const s = await studio(t)
  s.fake.inputs['REC 2'].volumeDb = -3
  s.show('preview', 'Scene C')
  await s.idle()
  assert.deepEqual(s.levelsNow(), all(-6, OFF, OFF, OFF))
})

test('#62 a source unmuted in preview and then moved out of it is at -inf', async (t) => {
  const s = await studio(t)
  await s.m.unmutePreviewSource()
  assert.equal(s.levelsNow()['RTMP 2'], TARGET)
  s.show('preview', 'Scene C')
  await s.idle()
  assert.equal(s.levelsNow()['RTMP 2'], OFF)
})

test('#62 a manager without the connect setup moves no fader at a scene change', async (t) => {
  const s = await studio(t, { connect: false, levels: { 'REC 2': -3 } })
  s.show('program', 'Scene C')
  s.show('preview', 'Scene B')
  await s.idle()
  assert.deepEqual(s.writes(), [])
})

async function mutePreview(s, muted) {
  const command = slashInteraction('mute_preview', { muted })
  s.commands.interact(command)
  await waitFor(() => command.of('reply').length === 1 || command.of('editReply').length === 1)
  const [payload] = (command.of('editReply')[0] ?? command.of('reply')[0]).args
  return payload.content ?? payload
}

test('#62 /obs mute_preview silences every media source in preview, not only the first', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Pair')
  await s.idle()
  Object.assign(s.fake.inputs['REC 1'], { volumeDb: -10 })
  Object.assign(s.fake.inputs['REC 2'], { volumeDb: -3 })
  assert.equal(await mutePreview(s, true), 'Preview set to -inf: REC 1, REC 2')
  assert.deepEqual(s.levelsNow(), all(-6, OFF, OFF, OFF))
  assert.equal(s.m.transitionTargetDB !== OFF, true)
})

test('#62 /obs mute_preview does nothing to a source in Program, and says so', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Shared')
  await s.idle()
  s.fake.inputs['RTMP 2'].volumeDb = -10
  assert.equal(await mutePreview(s, true), 'Preview set to -inf: RTMP 2. Left alone, also in Program: RTMP 1')
  assert.equal(s.levelsNow()['RTMP 1'], -6)
  s.show('preview', 'Scene A')
  await s.idle()
  const from = s.fake.log.length
  assert.equal(await mutePreview(s, true), 'Nothing changed. Left alone, also in Program: RTMP 1')
  assert.equal(await mutePreview(s, false), 'Nothing changed. Left alone, also in Program: RTMP 1')
  assert.deepEqual(s.writes(from), [])
})

test('#62 /obs mute_preview changes nothing while the program scene is not read', async (t) => {
  const s = await studio(t)
  s.setHook((req, data, call) => req === 'GetSceneItemList' && data.sceneName === 'Scene C'
    ? Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 })) : call(req, data))
  s.show('program', 'Scene C')
  await s.idle()
  assert.equal(await mutePreview(s, true), 'Nothing changed: the program scene has not been read from OBS.')
})

/** Hold the first request that matches, until release(). */
function holdFirst(s, matches) {
  let release, seen = false
  const gate = new Promise((resolve) => { release = resolve })
  s.setHook(async (req, data, call) => {
    if (seen || !matches(req, data)) return call(req, data)
    seen = true
    await gate
    return call(req, data)
  })
  return { release, held: () => seen }
}

const volumeWrite = (name) => (req, data) => req === 'SetInputVolume' && data.inputName === name

/** REC 1 is in preview at -3 dB, with a write of -6 dB to it that OBS has not answered. */
async function writeOutstanding(s) {
  s.show('preview', 'Scene C')
  await s.idle()
  s.fake.inputs['REC 1'].volumeDb = -3
  s.fake.emit('InputVolumeChanged', { inputName: 'REC 1', inputVolumeDb: -3 })
  const hold = holdFirst(s, volumeWrite('REC 1'))
  const pressed = s.m.setPreviewSourceVolume(-6)
  await waitFor(hold.held)
  return { ...hold, pressed }
}

test('#62 a queued lowering is not sent once the source has come into Program', async (t) => {
  const s = await studio(t)
  const write = await writeOutstanding(s)
  const from = s.fake.log.length
  s.show('preview', 'Scene B')
  await s.idle()
  s.show('program', 'Scene C')
  await s.idle()
  write.release()
  await write.pressed
  await s.idle()
  assert.deepEqual(s.writes(from).filter((w) => w.inputName === 'REC 1' && w.inputVolumeMul === 0), [])
  assert.deepEqual(s.levelsNow(), all(OFF, OFF, -6, OFF))
})

test('#62 a queued lowering is not sent while a transition runs', async (t) => {
  const s = await studio(t)
  const write = await writeOutstanding(s)
  const from = s.fake.log.length
  s.show('preview', 'Scene B')
  await s.idle()
  s.fake.emit('SceneTransitionStarted', {})
  write.release()
  await write.pressed
  await s.idle()
  assert.deepEqual(s.writes(from).filter((w) => w.inputName === 'REC 1' && w.inputVolumeMul === 0), [])
  s.fake.emit('SceneTransitionEnded', {})
  await s.idle()
  assert.equal(s.fake.inputs['REC 1'].volumeDb, OFF, 'lowered once the transition has ended')
})

test('#62 a queued lowering is not sent while the program scene is not known', async (t) => {
  const s = await studio(t)
  const write = await writeOutstanding(s)
  s.show('preview', 'Scene B')
  await s.idle()
  const from = s.fake.log.length
  s.setHook((req, data, call) => req === 'GetSceneItemList' && data.sceneName === 'Pair'
    ? Promise.reject(Object.assign(new Error('500 synthetic'), { code: 500 })) : call(req, data))
  s.show('program', 'Pair')
  await s.idle()
  write.release()
  await write.pressed
  await s.idle()
  assert.deepEqual(s.writes(from).filter((w) => w.inputName === 'REC 1' && w.inputVolumeMul === 0), [])
})

test('#62 a silence on its way when the source comes into Program is undone', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Scene C')
  await s.idle()
  s.fake.inputs['REC 1'].volumeDb = -3
  const silence = holdFirst(s, volumeWrite('REC 1'))
  s.show('preview', 'Scene B')
  await waitFor(silence.held)
  s.show('program', 'Scene C')
  await s.idle()
  silence.release()
  await s.idle()
  assert.deepEqual(s.levelsNow(), all(OFF, OFF, -3, OFF))
})

test('#62 one read of Program serves the RTMP All sync and the fader pass', async (t) => {
  const s = await studio(t)
  const from = s.fake.log.length
  s.show('program', 'Scene C')
  await s.idle()
  assert.equal(s.fake.log.slice(from).filter(([r, d]) => r === 'GetSceneItemList' && d.sceneName === 'Scene C').length, 1)
})

const SILENT_LINE = /is in Program at -inf: the bot lowered it/

test('#62 a second program source that the bot lowered is named in the status box, until it is raised', async (t) => {
  const s = await studio(t)
  s.fake.inputs['REC 2'].volumeDb = -3
  s.show('preview', 'Scene B')
  await s.idle()
  s.show('preview', 'Scene A')
  await s.idle()
  assert.equal(s.fake.inputs['REC 2'].volumeDb, OFF)
  assert.doesNotMatch(s.box(), SILENT_LINE, 'not in Program')
  s.show('program', 'Pair')
  await s.idle()
  s.commands.priorityUpdate()
  await waitFor(() => /`REC 2` is in Program at -inf/.test(s.box()), { message: 'the line' })
  assert.doesNotMatch(s.box(), /`REC 1` is in Program/)
  s.fake.inputs['REC 2'].volumeDb = -5
  s.fake.emit('InputVolumeChanged', { inputName: 'REC 2', inputVolumeDb: -5 })
  await waitFor(() => !SILENT_LINE.test(s.box()), { message: 'the line is gone' })
})

test('#62 a second program source that a person left at -inf is not named', async (t) => {
  const s = await studio(t)
  s.show('program', 'Pair')
  await s.idle()
  s.commands.priorityUpdate()
  await sleep(1200)
  assert.doesNotMatch(s.box(), SILENT_LINE)
})

test('#62 the preview mute button silences preview, says nothing when all went well, and keeps the target', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Pair')
  await s.idle()
  s.fake.inputs['REC 1'].volumeDb = -4
  s.fake.inputs['REC 2'].volumeDb = -3
  s.m.transitionTargetDB = TARGET
  const press = buttonInteraction('prevMute')
  s.commands.interact(press)
  await s.idle()
  assert.deepEqual(s.levelsNow(), all(-6, OFF, OFF, OFF))
  assert.equal(s.m.transitionTargetDB, TARGET)
  assert.equal(press.of('followUp').length, 0)
})

test('#62 the preview mute button leaves a source in Program alone and tells the presser', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Shared')
  await s.idle()
  const press = buttonInteraction('prevMute')
  s.commands.interact(press)
  await waitFor(() => press.of('followUp').length === 1)
  assert.equal(s.fake.inputs['RTMP 1'].volumeDb, -6)
  assert.match(press.of('followUp')[0].args[0].content, /Left alone, also in Program: RTMP 1/)
  assert.equal(press.of('followUp')[0].args[0].ephemeral, true)
})

test('#62 a level a person sets after the silence is not undone to the older one', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Scene C')
  await s.idle()
  s.fake.inputs['REC 1'].volumeDb = -20
  let release, seen = false
  const gate = new Promise((resolve) => { release = resolve })
  s.setHook(async (req, data, call) => {
    if (seen || !volumeWrite('REC 1')(req, data)) return call(req, data)
    seen = true
    const answer = await call(req, data) // OBS has done it; the answer is still to come
    await gate
    return answer
  })
  s.show('preview', 'Scene B')
  await waitFor(() => seen)
  s.fake.inputs['REC 1'].volumeDb = -2
  s.fake.emit('InputVolumeChanged', { inputName: 'REC 1', inputVolumeDb: -2 })
  s.show('program', 'Scene C')
  await s.idle()
  release()
  await s.idle()
  assert.equal(s.fake.inputs['REC 1'].volumeDb, -2)
})

test('#62 Transition while the raise after a cut is unanswered never takes the source on air down', async (t) => {
  const s = await studio(t)
  s.show('preview', 'Shared')
  await s.idle()
  const raise = holdFirst(s, volumeWrite('RTMP 2'))
  s.show('program', 'Scene B')
  await waitFor(raise.held)
  s.m.transitionCrossfadeDurationSecs = 0.2
  s.m.transitionVisualDelaySecs = 0.05
  const from = s.fake.log.length
  const { failure } = await s.m.transition()
  await sleep(150)
  raise.release()
  await failure
  await s.idle()
  assert.deepEqual(s.writes(from).filter((w) => w.inputName === 'RTMP 2' && !(w.inputVolumeDb >= TARGET)), [])
})

/** REC 1 and REC 2 as recordings paused part way. */
function pausedRecordings(s) {
  for (const name of ['REC 1', 'REC 2']) {
    Object.assign(s.fake.inputs[name], { mediaState: 'OBS_MEDIA_STATE_PAUSED', settings: { is_local_file: true, local_file: `/synthetic/${name}.mp4` } })
  }
}
/** Requests that start or restart media. */
const starts = (s, from) => s.fake.log.slice(from).filter(([r]) => r === 'TriggerMediaInputAction' || r === 'SetInputSettings')

for (const [kind, crossfadeSecs] of [['a crossfade', 0.2], ['a cut', 0]]) {
  test(`#62 the bot's Transition to a paused recording starts it playing: ${kind}`, async (t) => {
    const s = await studio(t)
    pausedRecordings(s)
    s.show('preview', 'Scene C')
    await s.idle()
    s.m.transitionCrossfadeDurationSecs = crossfadeSecs
    s.m.transitionVisualDelaySecs = 0.02
    const from = s.fake.log.length
    s.setHook((req, data, call) => {
      if (req !== 'TriggerStudioModeTransition') return call(req, data)
      s.fake.log.push([req, data])
      s.show('program', 'Scene C')
      s.show('preview', 'Scene A')
      return {}
    })
    const { failure } = await s.m.transition()
    await failure
    await s.idle()
    assert.deepEqual(starts(s, from), [['TriggerMediaInputAction', { inputName: 'REC 1', mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY' }]])
    assert.equal(s.fake.inputs['REC 1'].mediaState, 'OBS_MEDIA_STATE_PLAYING')
  })
}

test('#62 nothing else starts a paused recording', async (t) => {
  const s = await studio(t)
  pausedRecordings(s)
  const from = s.fake.log.length
  const after = async (what, act) => {
    await act()
    await s.idle()
    assert.deepEqual(starts(s, from), [], what)
  }
  await after('choosing a preview scene', () => s.show('preview', 'Pair'))
  await after('Preview dB', () => s.m.setPreviewSourceVolume(-10))
  await after('a preview nudge', () => s.m.nudgePreviewLouder())
  await after('the preview mute button', () => s.commands.interact(buttonInteraction('prevMute')))
  await after('mute_preview off', () => s.commands.interact(slashInteraction('mute_preview', { muted: false })))
  s.fake.inputs['REC 2'].volumeDb = -3
  await after('the -inf pass', () => s.show('preview', 'Scene B'))
  assert.equal(s.fake.inputs['REC 2'].volumeDb, OFF, 'the pass ran')
  await after('a cut made in OBS', () => s.show('program', 'Pair'))
  await after('mute on', () => s.m.setMute(true))
  await after('mute off', () => s.m.setMute(false))
  await after('a reconnect with its RTMP All sync', async () => {
    s.fake.emit('ConnectionClosed')
    await s.m.connectNow()
  })
  for (const name of ['REC 1', 'REC 2']) assert.equal(s.fake.inputs[name].mediaState, 'OBS_MEDIA_STATE_PAUSED')
})

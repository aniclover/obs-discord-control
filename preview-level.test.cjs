// #59: a preview dB pick says what it did; the default target for a silent preview source comes from the config.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const nconf = require('nconf')
const { ObsManager, MUTED_PRESS } = require('./obs.cjs')
const { CommandManager } = require('./commands.cjs')
const { FakeObs, SRC } = require('./fake-obs.cjs')
const { FakeChannel, buttonInteraction, selectInteraction, slashInteraction } = require('./test/fakes/discord.cjs')
const { waitFor } = require('./test/helpers.cjs')

/** A connected manager and command manager over the fake OBS, with "Scene A" on program and "Scene B" in preview. */
async function studio(t, { previewDB = -100, config = {} } = {}) {
  t.mock.method(console, 'log', () => {})
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-level-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json'), ...config }
  const get = { get: (key) => conf[key] }
  const fake = new FakeObs()
  fake.inputs['RTMP 2'].volumeDb = previewDB
  let commands = null
  const m = new ObsManager(get, () => commands?.priorityUpdate(), { client: fake, autoConnect: false })
  m.isConnected = true
  commands = new CommandManager(get, m, { streamListMsg: '-' }, { statusIntervalMs: 3600_000 })
  t.after(() => {
    commands.close()
    m.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const show = async (side, sceneName) => {
    fake[side] = sceneName
    fake.emit(side === 'program' ? 'CurrentProgramSceneChanged' : 'CurrentPreviewSceneChanged', { sceneName })
    await waitFor(() => m[`${side}Sources`].length > 0, { message: `${side} sources` })
    await new Promise((r) => setTimeout(r, 10))
  }
  await show('program', 'Scene A')
  await show('preview', 'Scene B')
  const channel = new FakeChannel()
  commands.ready(channel)
  await waitFor(() => channel.lastMessage?.of('edit').length >= 1, { message: 'status box' })

  const box = () => {
    const { embeds } = channel.lastMessage.of('edit').at(-1).args[0]
    return embeds[0].data.fields.find((f) => f.name === 'OBS Hub').value
  }
  const lastPress = () => box().split('\n').find((l) => l.startsWith('Last press:'))
  const writes = () => fake.log.filter(([r]) => r === 'SetInputVolume').map(([, data]) => data)

  async function pick(dB) {
    const interaction = selectInteraction('selectPreviewDB', [String(dB)])
    const edits = channel.lastMessage.of('edit').length
    commands.interact(interaction)
    await waitFor(() => interaction.of('followUp').length === 1, { message: 'the pick is answered' })
    await waitFor(() => channel.lastMessage.of('edit').length > edits, { message: 'the box is redrawn' })
    assert.equal(interaction.of('followUp')[0].args[0].ephemeral, true)
    return interaction.of('followUp')[0].args[0].content
  }
  async function command(dB) {
    const interaction = slashInteraction('preview_volume', { db: dB })
    commands.interact(interaction)
    const answer = () => interaction.of('editReply')[0] ?? interaction.of('reply')[0]
    await waitFor(answer, { message: 'the command is answered' })
    const [payload] = answer().args
    return payload.content ?? payload
  }
  async function press(customId) {
    const interaction = buttonInteraction(customId)
    commands.interact(interaction)
    await new Promise((r) => setTimeout(r, 30))
    return interaction.of('followUp').map((c) => c.args[0].content)
  }
  return { m, fake, commands, channel, show, box, lastPress, writes, pick, command, press }
}

const SILENT = (dB) => `Preview dB: the next transition fades up to ${dB} dB (the preview stays silent until then)`
const MOVED = (dB) => `Preview dB: preview now at ${dB} dB`
const NO_CONNECTION = 'Preview dB: nothing changed, OBS is not connected.'
const NO_SOURCE = 'Preview dB: nothing changed, there is no preview media source.'

test('#59 a pick at -inf changes only the target and says so', async (t) => {
  const s = await studio(t)
  assert.equal(await s.pick(-12.5), SILENT(-12.5))
  assert.equal(s.m.transitionTargetDB, -12.5)
  assert.deepEqual(s.writes(), [])
  assert.match(s.lastPress(), /^Last press: Preview dB: the next transition fades up to -12\.5 dB \(.*\) by someone, \d\d:\d\d$/)
  assert.match(s.box(), /Transition Target Volume: `-12\.5 dB`/)
})

test('#59 a pick on an audible preview moves the fader and says so', async (t) => {
  const s = await studio(t, { previewDB: -12 })
  assert.equal(await s.pick(-20), MOVED(-20))
  assert.deepEqual(s.writes(), [{ inputName: 'RTMP 2', inputVolumeDb: -20 }])
  assert.match(s.lastPress(), /preview now at -20 dB/)
})

test('#59 a pick without a connection says why nothing happened', async (t) => {
  const s = await studio(t)
  s.m.isConnected = false
  assert.equal(await s.pick(-12.5), NO_CONNECTION)
  assert.match(s.lastPress(), /nothing changed, OBS is not connected/)
  assert.deepEqual(s.writes(), [])
})

test('#59 a pick without a preview source says why nothing happened', async (t) => {
  const s = await studio(t)
  s.fake.scenes.Empty = []
  s.fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Empty' })
  await waitFor(() => s.m.previewSceneName === 'Empty')
  await new Promise((r) => setTimeout(r, 10))
  const before = s.m.transitionTargetDB
  assert.equal(await s.pick(-12.5), NO_SOURCE)
  assert.equal(s.m.transitionTargetDB, before)
})

test('#59 a refused volume write is reported, without the OBS comment, and changes nothing', async (t) => {
  const s = await studio(t, { previewDB: -12 })
  const before = s.m.transitionTargetDB
  s.fake.failIf = (req) => req === 'SetInputVolume'
  assert.equal(await s.pick(-20), 'Preview dB: nothing changed, OBS refused the volume write.')
  assert.equal(s.m.transitionTargetDB, before)
})

test('#59 an unanswered volume write does not claim that nothing changed', async (t) => {
  const s = await studio(t, { previewDB: -12 })
  const call = s.fake.call.bind(s.fake)
  s.fake.call = (req, data) => req === 'SetInputVolume' ? Promise.reject(new Error('synthetic: no answer')) : call(req, data)
  assert.equal(await s.pick(-20), 'Preview dB: OBS did not answer. The change may have worked; check the status box.')
})

test('#59 the mute note is added, and a muted pick does not say "now"', async (t) => {
  const s = await studio(t, { previewDB: -12 })
  await s.m.setMute(true)
  assert.equal(await s.pick(-20), `Preview dB: preview level set to -20 dB. ${MUTED_PRESS}`)
})

test('#59 the mute note is added to a pick at -inf', async (t) => {
  const s = await studio(t)
  s.m.muteOn = true
  assert.equal(await s.pick(-20), `${SILENT(-20)}. ${MUTED_PRESS}`)
})

test('#59 /obs preview_volume uses the same text, and reports no level when nothing changed', async (t) => {
  const s = await studio(t)
  assert.equal(await s.command(-7.5), SILENT(-7.5))
  assert.match(s.lastPress(), /fades up to -7\.5 dB/)
  s.m.isConnected = false
  assert.equal(await s.command(-20), NO_CONNECTION)
})

test('#59 a nudge at -inf shows the new target in the box without a private message', async (t) => {
  const s = await studio(t, { config: { 'obs:defaultTargetDb': -12.5 } })
  assert.deepEqual(await s.press('prevLouder'), [])
  assert.match(s.lastPress(), /fades up to -12 dB \(the preview stays silent until then\)/)
  assert.deepEqual(s.writes(), [])
})

test('#59 a nudge on an audible preview shows the fader level; a refused one tells the presser', async (t) => {
  const s = await studio(t, { previewDB: -12 })
  assert.deepEqual(await s.press('prevSofter'), [])
  assert.match(s.lastPress(), /preview now at -12\.5 dB/)
  s.fake.failIf = (req) => req === 'SetInputVolume'
  const [notice] = await s.press('prevSofter')
  assert.equal(notice, 'Preview dB: OBS refused the volume write. The transition target is now -13 dB.')
})

test('#59 a nudge without a connection says why nothing happened', async (t) => {
  const s = await studio(t)
  s.m.isConnected = false
  assert.deepEqual(await s.press('prevLouder'), [NO_CONNECTION])
})

test('#59 pick, then change the preview scene: the default target, and the old line says it was replaced', async (t) => {
  const s = await studio(t, { config: { 'obs:defaultTargetDb': -12.5 } })
  s.fake.scenes['Scene C'] = [SRC('REC 1')]
  s.fake.inputs['REC 1'].volumeDb = -100
  await s.pick(-20)
  await s.show('preview', 'Scene C')
  await waitFor(() => s.box().includes('Transition Target Volume: `-12.5 dB`'), { message: 'the box shows the default target' })
  assert.equal(s.m.transitionTargetDB, -12.5)
  assert.match(s.lastPress(), /fades up to -20 dB .*; since replaced, the target is now -12\.5 dB$/)
})

test('#59 obs.defaultTargetDb is read from a YAML config; without it, or with a bad value, the default is 0 dB', async (t) => {
  t.mock.method(console, 'log', () => {})
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-level-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const [yaml, expected] of [
    ['obs:\n  defaultTargetDb: -12.5\n', -12.5],
    ['', 0],
    ['obs:\n  defaultTargetDb: 3\n', 0],
    ['obs:\n  defaultTargetDb: loud\n', 0],
  ]) {
    const file = path.join(dir, 'config.yaml')
    fs.writeFileSync(file, `${yaml}blur_state_file: ${path.join(dir, 'blur.json')}\n`)
    const config = new nconf.Provider().file({ file, format: require('nconf-yaml') })
    const fake = new FakeObs()
    fake.inputs['RTMP 2'].volumeDb = -100
    const m = new ObsManager(config, null, { client: fake, autoConnect: false })
    m.isConnected = true
    m.programSceneName = 'Scene A'
    m.transitionTargetDB = -33
    fake.emit('CurrentPreviewSceneChanged', { sceneName: 'Scene B' })
    await waitFor(() => m.transitionTargetDB !== -33, { message: 'the preview read' })
    assert.equal(m.transitionTargetDB, expected, yaml)
    m.close()
  }
})

const nap = (ms) => new Promise((r) => setTimeout(r, ms))

/** The "Last press" line at a fresh redraw. */
async function lastPressNow(s) {
  s.commands.priorityUpdate()
  await nap(5)
  return s.lastPress()
}

function silentSceneC(s) {
  s.fake.scenes['Scene C'] = [SRC('REC 1')]
  s.fake.inputs['REC 1'].volumeDb = -100
}

test('#59 the preview changes before Discord takes the pick: the line says the target was replaced', async (t) => {
  const s = await studio(t)
  silentSceneC(s)
  const interaction = selectInteraction('selectPreviewDB', ['-12.5'])
  interaction.deferUpdate = () => nap(60)
  s.commands.interact(interaction)
  await s.show('preview', 'Scene C')
  await waitFor(() => interaction.of('followUp').length === 1, { message: 'the pick is answered' })
  assert.match(await lastPressNow(s), /fades up to -12\.5 dB .*; since replaced, the target is now 0 dB$/)
})

test('#59 the preview changes while OBS answers a nudge: the line says the target was replaced', async (t) => {
  const s = await studio(t, { previewDB: -12 })
  silentSceneC(s)
  const call = s.fake.call.bind(s.fake)
  s.fake.call = async (req, data) => {
    if (req === 'SetInputVolume') await nap(60)
    return call(req, data)
  }
  s.commands.interact(buttonInteraction('prevSofter'))
  await s.show('preview', 'Scene C')
  await waitFor(() => s.lastPress(), { message: 'the nudge is shown' })
  assert.match(await lastPressNow(s), /preview now at -12\.5 dB .*; since replaced, the target is now 0 dB$/)
})

test('#59 /obs preview_volume is for the source in preview at the press, whatever Discord does', async (t) => {
  const s = await studio(t, { previewDB: -12 })
  s.fake.scenes['Scene C'] = [SRC('REC 1')]
  s.fake.inputs['REC 1'].volumeDb = -6
  const interaction = slashInteraction('preview_volume', { db: -20 })
  interaction.deferReply = () => nap(60).then(() => { throw new Error('synthetic: unknown interaction') })
  s.commands.interact(interaction)
  await s.show('preview', 'Scene C')
  await nap(80)
  assert.deepEqual(s.writes(), [{ inputName: 'RTMP 2', inputVolumeDb: -20 }])
})

test('#59 a run of nudges does not queue box edits, and the box ends on the last one', async (t) => {
  const s = await studio(t)
  await nap(1100) // the redraws of the setup
  const message = s.channel.lastMessage
  const edit = message.edit.bind(message)
  let out = 0
  let most = 0
  message.edit = async (payload) => {
    const shown = structuredClone(payload.embeds[0].data)
    most = Math.max(most, ++out)
    await nap(50)
    out--
    return edit({ embeds: [{ data: shown }] })
  }
  for (let n = 0; n < 20; n++) {
    s.commands.interact(buttonInteraction('prevSofter'))
    await nap(5)
  }
  await waitFor(() => /fades up to -10 dB/.test(s.lastPress() ?? ''), { message: 'the last nudge is shown' })
  assert.equal(most, 1)
})

test('#59 a transition leaves the default target for the next one, and still fades up to the picked level', async (t) => {
  const s = await studio(t, { config: { 'obs:defaultTargetDb': -12.5 } })
  s.m.transitionCrossfadeDurationSecs = 0.3
  s.m.transitionVisualDelaySecs = 0.01
  await s.pick(-20)
  const { failure } = await s.m.transition()
  await waitFor(() => s.fake.program === 'Scene B', { message: 'the switch' })
  await s.show('program', 'Scene B')
  await s.show('preview', 'Scene A') // OBS swaps the scenes while the audio still fades
  assert.equal(await failure, null)
  assert.equal(s.m.transitionTargetDB, -12.5)
  assert.equal(s.fake.inputs['RTMP 2'].volumeDb, -20)
  assert.equal(s.fake.inputs['RTMP 1'].volumeDb, -100)
})

test('#62 a pick that moves no fader says why: a lower level is kept, a source on air is not touched', async (t) => {
  const s = await studio(t, { previewDB: -20 })
  assert.match(await s.pick(-10), /fades up to -10 dB \(a pick does not raise the preview/)
  await s.show('preview', 'Scene A')
  assert.match(await s.pick(-30), /the transition target is now -30 dB; no fader moved, the source is on air/)
  assert.deepEqual(s.writes(), [])
})

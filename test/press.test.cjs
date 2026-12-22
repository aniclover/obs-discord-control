// #23: what a media or timetable button press shows the operator, from the button to the status box.
const { describe, it, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { CommandManager } = require('../commands.cjs')
const { ObsManager } = require('../obs.cjs')
const { FakeObsServer } = require('./fakes/obs-server.cjs')
const { FakeChannel, buttonInteraction } = require('./fakes/discord.cjs')
const { waitFor, fakeNconf, quietConsole } = require('./helpers.cjs')

const MEDIA_BUTTONS = {
  prevPlayPause: { name: 'Preview play/pause', field: 'Preview Scene', input: 'RTMP 2', from: 'paused', to: 'playing' },
  prevReload: { name: 'Preview reload', field: 'Preview Scene', input: 'RTMP 2', from: 'paused', to: 'playing' },
  progPlayPause: { name: 'Program play/pause', field: 'Program Scene', input: 'RTMP 1', from: 'playing', to: 'paused' },
  progReload: { name: 'Program reload', field: 'Program Scene', input: 'RTMP 1', from: 'stopped', to: 'playing' },
}
const TIMETABLE_BUTTONS = { ttAdvance: 'Timetable advance', ttRetract: 'Timetable retract' }
const state = (name) => `OBS_MEDIA_STATE_${name.toUpperCase()}`

describe('#23 media and timetable presses', () => {
  let fake, obs, manager, channel, dir

  async function start({ conf = {}, prepare = () => {} } = {}) {
    prepare(fake.obs)
    obs = new ObsManager(
      fakeNconf({ obs_hub_ws_address: fake.url, tt_transition_direction: 'advance', blur_state_file: path.join(dir, 'blur.json'), ...conf }),
      () => manager?.priorityUpdate(), { reconnectIntervalMs: 50 })
    await waitFor(() => obs.isConnected && obs.previewSources.length > 0 && obs.programSources.length > 0, { message: 'obs connected' })
    manager = new CommandManager(fakeNconf({}), obs, { streamListMsg: 'None' }, { statusIntervalMs: 3600_000 })
    manager.ready(channel)
    await waitFor(() => channel.lastMessage?.of('edit').length >= 1, { message: 'status box' })
    fake.requests.length = 0
  }

  const field = (name) => channel.lastMessage.of('edit').at(-1).args[0].embeds[0].data.fields.find((f) => f.name === name).value
  const media = (name) => field(name).match(/Media: (\w+)/)?.[1]

  async function press(customId) {
    const click = buttonInteraction(customId)
    manager.interact(click)
    await waitFor(() => click.of('deferUpdate').length === 1, { message: 'acknowledged' })
    return click
  }

  const noticeOf = async (click) => {
    await waitFor(() => click.of('followUp').length === 1, { message: 'error notice' })
    const [{ content, ephemeral }] = click.of('followUp')[0].args
    assert.equal(ephemeral, true)
    return content
  }

  beforeEach(async () => {
    quietConsole()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'press-test-'))
    channel = new FakeChannel()
    fake = new FakeObsServer()
    await fake.start()
  })

  afterEach(async () => {
    manager?.close()
    manager = null
    obs?.close()
    obs = null
    await fake.stop()
    fs.rmSync(dir, { recursive: true, force: true })
    mock.restoreAll()
  })

  for (const [customId, { field: scene, input, from, to }] of Object.entries(MEDIA_BUTTONS)) {
    it(`${customId}: the status box shows the media state OBS reports once it has acted`, async () => {
      await start({ prepare: (o) => { o.inputs[input].mediaState = state(from); o.mediaDelayMs = 100 } })
      assert.equal(media(scene), from)
      const click = await press(customId)
      await waitFor(() => media(scene) === to, { message: `${scene} ${to}` })
      assert.equal(click.of('followUp').length, 0)
    })
  }

  for (const [customId, { name, field: scene, input, from }] of Object.entries(MEDIA_BUTTONS)) {
    it(`${customId}: a refused request names the button and leaves the media state`, async () => {
      await start({ prepare: (o) => { o.inputs[input].mediaState = state(from) } })
      fake.failRequest('TriggerMediaInputAction', 703)
      const notice = await noticeOf(await press(customId))
      assert.ok(notice.startsWith(name), notice)
      assert.match(notice, /synthetic failure/)
      manager.priorityUpdate()
      assert.equal(media(scene), from)
    })
  }

  for (const [customId, name] of Object.entries(TIMETABLE_BUTTONS)) {
    it(`${customId}: a refused request names the button`, async () => {
      await start()
      fake.failRequest('TriggerHotkeyByKeySequence', 703)
      const notice = await noticeOf(await press(customId))
      assert.ok(notice.startsWith(name), notice)
      assert.match(notice, /synthetic failure/)
    })

    it(`${customId}: with no timetable direction configured it says there is nothing to send`, async () => {
      await start({ conf: { tt_transition_direction: 'none' } })
      assert.ok((await noticeOf(await press(customId))).startsWith(name))
      assert.equal(fake.requestsOf('TriggerHotkeyByKeySequence').length, 0)
    })
  }

  it('each button says so when there is nothing to act on', async () => {
    await start()
    obs.previewSources = []
    obs.programSources = []
    for (const [customId, { name }] of Object.entries(MEDIA_BUTTONS)) {
      const notice = await noticeOf(await press(customId))
      assert.ok(notice.startsWith(name) && /no (preview|program) media source/.test(notice), notice)
    }
    obs.isConnected = false
    for (const customId of [...Object.keys(MEDIA_BUTTONS), ...Object.keys(TIMETABLE_BUTTONS)]) {
      assert.match(await noticeOf(await press(customId)), /OBS is not connected/)
    }
  })

  it('two quick presses end on the state OBS is left in', async () => {
    await start({ prepare: (o) => { o.mediaDelayMs = 50 } })
    await press('prevPlayPause')
    await press('prevPlayPause')
    await waitFor(() => fake.requestsOf('TriggerMediaInputAction').length === 2)
    await new Promise((r) => setTimeout(r, 150))
    manager.priorityUpdate()
    await waitFor(() => state(media('Preview Scene') ?? '') === fake.obs.inputs['RTMP 2'].mediaState, { message: 'real state' })
  })

  it('a slow answer to an older media read does not replace a newer one', async () => {
    await start()
    const call = fake.obs.call.bind(fake.obs)
    let release, held = false
    fake.obs.call = async (req, data) => {
      const answer = await call(req, data)
      if (req === 'GetMediaInputStatus' && !held) {
        held = true
        await new Promise((r) => { release = r })
      }
      return answer
    }
    const set = (mediaState) => {
      fake.obs.inputs['RTMP 2'].mediaState = mediaState
      fake.emitEvent('MediaInputPlaybackEnded', { inputName: 'RTMP 2' })
    }
    set(state('stopped'))
    await waitFor(() => held, { message: 'first read' })
    set(state('ended'))
    await waitFor(() => obs.previewSources[0].status.includes('Media: ended'), { message: 'newer read' })
    release()
    await new Promise((r) => setTimeout(r, 50))
    assert.match(obs.previewSources[0].status, /Media: ended/)
  })
})

// #23: what a media or timetable button press shows the operator, from the button to the status box.
const { describe, it, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { CommandManager } = require('../commands.cjs')
const { ObsManager } = require('../obs.cjs')
const { FakeObsServer } = require('./fakes/obs-server.cjs')
const { SRC } = require('../fake-obs.cjs')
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
// What OBS puts in an error comment can hold anything, for example a path on its machine.
const UPSTREAM = 'could not update /synthetic/private/path'
const REFUSED = 'OBS refused the press.'
const UNKNOWN = 'OBS did not answer. The press may have worked; check the status box.'

describe('#23 media and timetable presses', () => {
  let fake, obs, manager, channel, dir

  async function start({ conf = {}, prepare = () => {}, options = {}, statusIntervalMs = 3600_000 } = {}) {
    prepare(fake.obs)
    obs = new ObsManager(
      fakeNconf({ obs_hub_ws_address: fake.url, tt_transition_direction: 'advance', blur_state_file: path.join(dir, 'blur.json'), ...conf }),
      () => manager?.priorityUpdate(), { reconnectIntervalMs: 50, ...options })
    await waitFor(() => obs.isConnected && obs.previewSources.length > 0 && obs.programSources.length > 0, { message: 'obs connected' })
    manager = new CommandManager(fakeNconf({}), obs, { streamListMsg: 'None' }, { statusIntervalMs })
    manager.ready(channel)
    await waitFor(() => channel.lastMessage?.of('edit').length >= 1, { message: 'status box' })
    // The media states follow the sources.
    await waitFor(() => [...obs.previewSources, ...obs.programSources].every((s) => s.status.includes('Media:')), { message: 'media states' })
    manager.priorityUpdate()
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

  /** Holds the answer to every matching request; each entry of the returned list lets one go. */
  function hold(request, inputName) {
    const held = []
    const call = fake.obs.call.bind(fake.obs)
    fake.obs.call = async (req, data) => {
      const answer = await call(req, data)
      if (req === request && (!inputName || data.inputName === inputName)) await new Promise((release) => held.push(release))
      return answer
    }
    return held
  }

  const setMedia = (inputName, to, event = 'MediaInputPlaybackEnded') => {
    fake.obs.inputs[inputName].mediaState = state(to)
    fake.emitEvent(event, { inputName })
  }
  const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms))
  // What the box would show if it were drawn now.
  const drawn = async (scene) => {
    const edits = channel.lastMessage.of('edit').length
    manager.priorityUpdate()
    await waitFor(() => channel.lastMessage.of('edit').length > edits, { message: 'redraw' })
    return media(scene)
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
      fake.failRequest('TriggerMediaInputAction', 703, UPSTREAM)
      const notice = await noticeOf(await press(customId))
      assert.ok(notice.startsWith(name) && notice.endsWith(REFUSED), notice)
      assert.doesNotMatch(notice, /synthetic/)
      assert.equal(await drawn(scene), from)
    })
  }

  for (const [customId, name] of Object.entries(TIMETABLE_BUTTONS)) {
    it(`${customId}: a refused request names the button`, async () => {
      await start()
      fake.failRequest('TriggerHotkeyByKeySequence', 703, UPSTREAM)
      const notice = await noticeOf(await press(customId))
      assert.ok(notice.startsWith(name) && notice.endsWith(REFUSED), notice)
      assert.doesNotMatch(notice, /synthetic/)
    })

    it(`${customId}: with no timetable direction configured it says there is nothing to send`, async () => {
      await start({ conf: { tt_transition_direction: 'none' } })
      assert.ok((await noticeOf(await press(customId))).startsWith(name))
      assert.equal(fake.requestsOf('TriggerHotkeyByKeySequence').length, 0)
    })
  }

  it('each button says so when there is nothing to act on', async () => {
    await start()
    // Not a plain assignment: a read of the scenes still under way would fill them again.
    for (const list of ['previewSources', 'programSources']) Object.defineProperty(obs, list, { get: () => [], set() {} })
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
    const held = hold('GetMediaInputStatus', 'RTMP 2')
    setMedia('RTMP 2', 'stopped')
    await waitFor(() => held.length === 1, { message: 'older read' })
    setMedia('RTMP 2', 'ended')
    await waitFor(() => held.length === 2, { message: 'newer read' })
    held[1]()
    await waitFor(async () => await drawn('Preview Scene') === 'ended', { message: 'newer answer' })
    held[0]()
    await tick()
    assert.equal(await drawn('Preview Scene'), 'ended')
  })

  it('review 1: a held media read keeps no fader change from the transition', async () => {
    await start({ prepare: (o) => {
      o.scenes['Scene C'] = [{ ...SRC('REC 1'), sceneItemId: 1 }]
      o.inputs['REC 1'].volumeDb = -12
    } })
    obs.transitionCrossfadeDurationSecs = 0.2
    obs.transitionVisualDelaySecs = 0
    const held = hold('GetMediaInputStatus', 'REC 1')
    await fake.obs.call('SetCurrentPreviewScene', { sceneName: 'Scene C' })
    await waitFor(() => held.length === 1, { message: 'held media read' })
    await tick()
    await fake.obs.call('SetInputVolume', { inputName: 'REC 1', inputVolumeMul: 0 })
    await tick()
    held[0]()
    await tick()
    fake.requests.length = 0
    await press('transition')
    const writes = () => fake.requestsOf('SetInputVolume').map((r) => r.requestData)
    const silenced = () => writes().findIndex((w) => w.inputName === 'RTMP 1' && w.inputVolumeMul === 0)
    await waitFor(() => silenced() >= 0, { message: 'outgoing source silenced' })
    const lifted = writes().findIndex((w) => w.inputName === 'REC 1' && w.inputVolumeDb > -100)
    assert.ok(lifted >= 0 && lifted < silenced(), JSON.stringify(writes()))
  })

  it('review 1: the scene read shows no cached state while a newer media read is out', async () => {
    await start()
    const held = hold('GetMediaInputStatus', 'RTMP 2')
    await fake.obs.call('SetCurrentPreviewScene', { sceneName: 'Scene B' })
    await waitFor(() => held.length === 1, { message: 'the scene media read' })
    setMedia('RTMP 2', 'playing', 'MediaInputPlaybackStarted')
    await waitFor(() => held.length === 2, { message: 'the event media read' })
    held[0]()
    await tick()
    assert.equal(await drawn('Preview Scene'), undefined)
    held[1]()
    await waitFor(async () => await drawn('Preview Scene') === 'playing', { message: 'newest answer' })
  })

  it('review 1: a new connection shows no state from the old one', async () => {
    await start()
    assert.equal(media('Program Scene'), 'playing')
    const held = hold('GetMediaInputStatus', 'RTMP 1')
    fake.dropClients()
    await waitFor(() => held.length >= 1 && obs.programSources.length > 0, { message: 'reconnected, media read held' })
    assert.equal(await drawn('Program Scene'), undefined)
    const before = held.length
    setMedia('RTMP 1', 'stopped')
    await waitFor(() => held.length > before, { message: 'the event media read' })
    held.slice(0, -1).forEach((release) => release())
    await tick()
    assert.equal(await drawn('Program Scene'), undefined)
    held.at(-1)()
    await waitFor(async () => await drawn('Program Scene') === 'stopped', { message: 'newest answer' })
  })

  // How a request can end without OBS saying no.
  const NO_ANSWER = {
    'no answer in time': () => {},
    'the connection closed': () => fake.dropClients(),
  }
  /** OBS performs `request` and the answer never reaches the bot. */
  function swallow(request, then) {
    const call = fake.obs.call.bind(fake.obs)
    fake.obs.call = async (req, data) => {
      const answer = await call(req, data)
      if (req !== request) return answer
      then()
      return new Promise(() => {})
    }
  }

  for (const [how, then] of Object.entries(NO_ANSWER)) {
    for (const [customId, request] of [['prevReload', 'TriggerMediaInputAction'], ['prevPlayPause', 'TriggerMediaInputAction'],
      ['ttAdvance', 'TriggerHotkeyByKeySequence']]) {
      it(`review 1: ${customId}, ${how}: the outcome is unknown, not refused`, async () => {
        await start({ options: { requestTimeoutMs: 300 } })
        swallow(request, then)
        const notice = await noticeOf(await press(customId))
        assert.match(notice, /OBS did not answer\. The press may have worked/)
        assert.doesNotMatch(notice, /refused/)
        if (customId.startsWith('prev')) assert.ok(notice.endsWith(UNKNOWN), notice)
      })
    }
  }

  for (const customId of ['prevReload', 'progReload']) {
    it(`review 1: ${customId}, settings refused after the restart: partly done`, async () => {
      await start()
      fake.failRequest('SetInputSettings', 703, UPSTREAM)
      const notice = await noticeOf(await press(customId))
      assert.ok(notice.startsWith(MEDIA_BUTTONS[customId].name), notice)
      assert.match(notice, /Partly done: OBS accepted the restart, but refused to re-apply the source settings\./)
      assert.doesNotMatch(notice, /synthetic/)
    })
  }

  it('review 1: prevReload, settings unanswered after the restart: partly done, the rest unknown', async () => {
    await start({ options: { requestTimeoutMs: 300 } })
    swallow('SetInputSettings', () => {})
    assert.match(await noticeOf(await press('prevReload')), /Partly done: OBS accepted the restart, but did not answer/)
  })

  describe('#32 the timetable row', () => {
    // Made-up offsets: row 1 is at 40, each row is 25 further up.
    const SCENE = 'Synthetic Timetable', ITEM = 'Synthetic List'
    const ROWS = { tt_row_scene: SCENE, tt_row_item: ITEM, tt_row_first_offset: 40, tt_row_height: -25, timetable_move_ms: 300 }
    const at = (row) => 40 - 25 * (row - 1)
    let list, target, timers, startDelayMs, lastRow

    const lineOf = (value) => value.match(/Timetable: `([^`]*)`/)?.[1]
    const line = () => lineOf(field('OBS Hub'))
    const shows = (want) => waitFor(() => line() === want, { message: `${want}, not ${line()}` })
    const everShown = () => channel.lastMessage.of('edit')
      .map((e) => lineOf(e.args[0].embeds[0].data.fields.find((f) => f.name === 'OBS Hub').value))

    /** A hotkey moves the item one row, frame by frame after a delay, like a script in OBS. */
    function prepare(o) {
      o.scenes[SCENE] = [{ sourceName: ITEM, sceneItemId: 7, transform: { positionY: at(1) } }]
      list = o.scenes[SCENE][0]
      target = at(1)
      const call = o.call.bind(o)
      o.call = async (req, data) => {
        const answer = await call(req, data)
        if (req === 'TriggerHotkeyByKeySequence') move(data.keyId === 'OBS_KEY_NUMMINUS' ? -25 : 25)
        return answer
      }
    }
    function move(by) {
      const to = Math.max(at(lastRow), Math.min(at(1), target + by))
      if (to === target) return // the end of the list
      target = to
      timers.forEach(clearTimeout)
      const from = list.transform.positionY
      timers = Array.from({ length: 10 }, (_, i) =>
        setTimeout(() => { list.transform.positionY = from + (to - from) * (i + 1) / 10 }, startDelayMs + 20 * i))
    }

    beforeEach(() => { timers = []; startDelayMs = 20; lastRow = 9 })
    afterEach(() => timers.forEach(clearTimeout))

    for (const [arrow, row] of [['ttAdvance', 2], ['ttRetract', 1]]) {
      it(`${arrow}: shows the row OBS reports after a movement that starts late, never the old one`, async () => {
        const from = row === 2 ? 1 : 2
        startDelayMs = 200
        await start({ conf: { ...ROWS, timetable_move_ms: undefined }, prepare })
        list.transform.positionY = target = at(from)
        obs.refreshTimetable()
        await shows(`row ${from}`)
        const before = channel.lastMessage.of('edit').length
        await press(arrow)
        await shows(`row ${row}`)
        assert.deepEqual(everShown().slice(before).filter((r) => r !== 'N/A' && r !== `row ${row}`), [])
      })
    }

    it('a press that does not move it (end of the list) shows the row it is on', async () => {
      lastRow = 1
      await start({ conf: ROWS, prepare })
      await shows('row 1')
      await press('ttAdvance')
      await waitFor(() => fake.requestsOf('GetSceneItemTransform').length >= 2, { message: 'the reads after the key' })
      await shows('row 1')
    })

    it('a transition that advances the timetable shows the new row, and does not wait for the read', async () => {
      await start({ conf: ROWS, prepare })
      obs.transitionCrossfadeDurationSecs = 0
      obs.transitionVisualDelaySecs = 0
      await shows('row 1')
      const held = hold('GetSceneItemTransform')
      await press('transition')
      await waitFor(() => fake.requestsOf('TriggerStudioModeTransition').length === 1 && held.length === 1, { message: 'held read' })
      // This fake's Transition leaves the preview where it was: choose another scene, as Studio Mode's swap would.
      await fake.obs.call('SetCurrentPreviewScene', { sceneName: 'Scene A' })
      fake.emitEvent('CurrentPreviewSceneChanged', { sceneName: 'Scene A' })
      await waitFor(async () => !(await obs.transition()).ignored, { message: 'transition over, the read still held' })
      const release = setInterval(() => held.forEach((r) => r()), 20)
      try {
        await shows('row 3')
      } finally {
        clearInterval(release)
      }
    })

    it('a move made outside the bot is shown after the next press', async () => {
      await start({ conf: ROWS, prepare })
      await shows('row 1')
      list.transform.positionY = target = at(5)
      await press('ttAdvance')
      await shows('row 6')
    })

    it('a move made outside the bot is shown at the next status refresh', async () => {
      await start({ conf: ROWS, prepare, statusIntervalMs: 100 })
      await shows('row 1')
      list.transform.positionY = at(4)
      await shows('row 4')
    })

    it('two quick presses end on the position OBS is left in', async () => {
      await start({ conf: ROWS, prepare })
      await shows('row 1')
      await press('ttAdvance')
      await press('ttAdvance')
      await shows('row 3')
      assert.equal(list.transform.positionY, at(3))
    })

    it('the next press does not wait for a held read, and that read is void', async () => {
      await start({ conf: ROWS, prepare })
      await shows('row 1')
      const held = hold('GetSceneItemTransform')
      await press('ttAdvance')
      await waitFor(() => held.length === 1, { message: 'held read' })
      await press('ttAdvance')
      await waitFor(() => held.length === 2, { message: 'newer read' })
      assert.equal(fake.requestsOf('TriggerHotkeyByKeySequence').length, 2)
      const release = setInterval(() => held.slice(1).forEach((r) => r()), 20)
      try {
        await shows('row 3')
        const reads = held.length
        held[0]()
        await tick(300)
        assert.equal(held.length, reads)
        assert.equal(line(), 'row 3')
      } finally {
        clearInterval(release)
      }
    })

    it('a position is a row only within a quarter of one, and never below row 1', async () => {
      await start({ conf: ROWS, prepare })
      for (const [rows, want] of [[2.2, 'row 3'], [1.8, 'row 3'], [2.3, 'not on a row'], [1.5, 'not on a row'],
        [-0.2, 'row 1'], [-1, 'not on a row']]) {
        list.transform.positionY = 40 - 25 * rows
        obs.refreshTimetable()
        await waitFor(() => obs.timetableStatus === want, { message: `${rows}: ${want}, not ${obs.timetableStatus}` })
      }
    })

    it('a position that never settles: the last read is shown at the limit, and the reading stops', async () => {
      await start({ conf: ROWS, prepare })
      await shows('row 1')
      let y = 0
      const call = fake.obs.call.bind(fake.obs)
      // Every read differs from the one before.
      fake.obs.call = async (req, data) => req === 'GetSceneItemTransform'
        ? { sceneItemTransform: { positionY: at(1.5) + (y++ % 2) * 2 } } : call(req, data)
      const pressed = Date.now()
      await press('ttAdvance')
      await waitFor(() => line() === 'not on a row', { timeout: 6000, message: 'last read' })
      assert.ok(Date.now() - pressed >= 3000)
      const reads = fake.requestsOf('GetSceneItemTransform').length
      await tick(300)
      assert.equal(fake.requestsOf('GetSceneItemTransform').length, reads)
    })

    for (const [what, conf, break_] of [
      ['an item OBS does not have', { tt_row_item: 'Synthetic Other' }, () => {}],
      ['a refused read', {}, () => fake.failRequest('GetSceneItemTransform', 703, UPSTREAM)],
    ]) {
      it(`${what} is not readable, and the arrow works without a notice`, async () => {
        await start({ conf: { ...ROWS, ...conf }, prepare })
        break_()
        const click = await press('ttAdvance')
        await waitFor(() => fake.requestsOf('TriggerHotkeyByKeySequence').length === 1, { message: 'hotkey' })
        await shows('not readable')
        assert.equal(click.of('followUp').length, 0)
      })
    }

    for (const [what, conf] of Object.entries({ 'no settings': {}, 'no scene and item': { tt_row_first_offset: 40, tt_row_height: -25 } })) {
      it(`${what}: no line, no reads, and the arrows work`, async () => {
        await start({ conf, prepare, statusIntervalMs: 100 })
        const click = await press('ttAdvance')
        await tick(400)
        assert.doesNotMatch(field('OBS Hub'), /Timetable/)
        assert.equal(fake.requestsOf('TriggerHotkeyByKeySequence').length, 1)
        assert.equal(fake.requestsOf('GetSceneItemId').length + fake.requestsOf('GetSceneItemTransform').length, 0)
        assert.equal(click.of('followUp').length, 0)
      })
    }
  })
})

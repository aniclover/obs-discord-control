const { describe, it, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Routes } = require('discord.js')
const { CommandManager } = require('../commands.cjs')
const { ObsManager } = require('../obs.cjs')
const { FakeObsServer } = require('./fakes/obs-server.cjs')
const { FakeChannel, FakeRest, buttonInteraction, selectInteraction, slashInteraction, componentIds } = require('./fakes/discord.cjs')
const { waitFor, settle, fakeNconf, quietConsole } = require('./helpers.cjs')

// Synthetic ids: not real Discord snowflakes, tokens or servers.
const NCONF = fakeNconf({ discord_bot_token: 'synthetic-token', discord_bot_client_id: '1000', control_server_id: '2000' })

/** Every ObsManager method that CommandManager may call. */
const OBS_METHODS = [
  'prevPreviewScene', 'nextPreviewScene',
  'nudgeProgramLouder', 'nudgeProgramSofter', 'nudgePreviewLouder', 'nudgePreviewSofter', 'playPausePreviewSource', 'reloadPreviewSource',
  'retransformPreviewSource', 'playPauseProgramSource', 'reloadProgramSource', 'ttAdvance', 'ttRetract',
  'setPreviewSourceVolume',
]

/** Stub ObsManager: records which method was called with what, and exposes the state the status box reads. */
function stubObs() {
  const calls = []
  const obs = {
    calls,
    isConnected: true,
    transitionTargetDB: -10,
    transitionCrossfadeDurationSecs: 10,
    transitionVisualDelaySecs: 5,
    previewSceneName: 'Scene B',
    programSceneName: 'Scene A',
    previewSources: [{ status: 'RTMP 2\n-12.0 dB\nAudible' }],
    programSources: [{ status: 'RTMP 1\n-6.0 dB\nAudible' }],
    blurOn: false,
    blurSource: 'auto',
    blurResult: { on: true, missing: [] },
    muteOn: false,
    muteSource: 'auto',
    programMuteResult: { on: true },
    muteResult: { silenced: ['RTMP 2'], shared: [], failed: [] },
    unmuteResult: { sourceName: 'RTMP 2', movedTo: -12.5, currentDB: -12.5, muteCleared: false },
    scenesToReturn: [{ sceneName: 'Scene A' }, { sceneName: 'Scene B' }],
    async fetchSceneList() {
      calls.push(['fetchSceneList'])
      return this.scenesToReturn
    },
  }
  obs.toggleBlur = async () => { calls.push(['toggleBlur']); return obs.blurResult }
  obs.setBlur = async (on) => { calls.push(['setBlur', on]); return obs.blurResult }
  obs.toggleMute = async () => { calls.push(['toggleMute']); return obs.programMuteResult }
  obs.setMute = async (on) => { calls.push(['setMute', on]); return obs.programMuteResult }
  obs.releaseMuteHold = async () => { calls.push(['releaseMuteHold']); return obs.programMuteResult }
  obs.mutePreviewSource = async () => { calls.push(['mutePreviewSource']); return obs.muteResult }
  obs.unmutePreviewSource = async () => { calls.push(['unmutePreviewSource']); return obs.unmuteResult }
  obs.transition = async () => { calls.push(['transition']); return obs.transitionResult ?? { ignored: false } }
  for (const name of OBS_METHODS) obs[name] = (...args) => { calls.push([name, ...args]); return obs.notices?.[name] }
  for (const name of ['setPreviewSourceVolume', 'nudgePreviewLouder', 'nudgePreviewSofter']) {
    obs[name] = async (...args) => { calls.push([name, ...args]); return { dB: args[0] ?? obs.transitionTargetDB, moved: true } }
  }
  return obs
}

describe('CommandManager with discord.js stubbed', () => {
  let obs, srs, rest, channel, manager

  function build(options = {}) {
    manager = new CommandManager(NCONF, obs, srs, { rest, statusIntervalMs: 3600_000, ...options })
    return manager
  }

  async function readyManager() {
    build()
    await settle()
    manager.ready(channel)
    await waitFor(() => channel.lastMessage?.of('edit').length >= 1, { message: 'initial status box' })
    if (obs.calls) obs.calls.length = 0
    return manager
  }

  beforeEach(() => {
    quietConsole()
    obs = stubObs()
    srs = { streamListMsg: '[live/RTMP 1](https://example.invalid/x)\n' }
    rest = new FakeRest()
    channel = new FakeChannel()
  })

  afterEach(() => {
    manager?.close()
    manager = null
    mock.restoreAll()
  })

  describe('startup', () => {
    it('registers the /obs slash command for the configured client and guild', async () => {
      build()
      await settle()
      const [put] = rest.of('put')
      assert.ok(put, 'REST PUT was made')
      const [route, init] = put.args
      assert.equal(route, Routes.applicationGuildCommands('1000', '2000'))
      assert.equal(init.body.length, 1)
      const def = init.body[0].toJSON()
      assert.equal(def.name, 'obs')
      assert.deepEqual(def.options.map((o) => o.name), ['reboot', 'status', 'list_scenes', 'blur', 'mute', 'target_volume', 'preview_volume', 'mute_preview'])
    })

    it('survives command registration failing', async () => {
      const errors = mock.method(console, 'error', () => {})
      rest.failWith = new Error('synthetic: discord is down')
      build()
      await settle()
      assert.equal(errors.mock.callCount(), 1)
    })

    it('ignores interactions until ready(channel) is called', async () => {
      build()
      await settle()
      manager.interact(buttonInteraction('transition'))
      manager.interact(slashInteraction('mute_preview', { muted: true }))
      await settle()
      assert.deepEqual(obs.calls, [])
    })
  })

  describe('status box', () => {
    it('ready() posts a status box within Discord limits: at most 5 rows and 5 components per row', async () => {
      await readyManager()
      const [sent] = channel.of('send')
      const rows = sent.args[0].components
      assert.ok(rows.length <= 5, `${rows.length} rows`)
      for (const row of rows) assert.ok(row.components.length <= 5, `${row.components.length} components in a row`)
      assert.deepEqual(rows.map((row) => componentIds({ components: [row] })), [
        ['upScene', 'downScene', 'ttRetract', 'ttAdvance'],
        ['selectPreviewDB'],
        ['prevPlayPause', 'prevReload', 'prevSofter', 'prevLouder', 'prevMute'],
        ['blur', 'mute', 'prevRetransform'],
        ['progPlayPause', 'progReload', 'transition', 'progSofter', 'progLouder'],
      ])
      const embed = channel.lastMessage.of('edit')[0].args[0].embeds[0]
      assert.equal(embed.data.title, 'OBS Hub Status')
      assert.deepEqual(embed.data.fields.map((f) => f.name), ['RTMP Server', 'OBS Hub', 'Preview Scene', 'Program Scene'])
    })

    it('priorityUpdate() edits the message with current OBS and SRS state', async () => {
      await readyManager()
      obs.previewSceneName = 'Scene C'
      obs.previewSources = [{ status: 'REC 1\n-20.0 dB\nSilent' }]
      obs.isConnected = false
      srs.streamListMsg = 'None'
      const message = channel.lastMessage
      const before = message.of('edit').length

      manager.priorityUpdate()
      await waitFor(() => message.of('edit').length === before + 1, { message: 'status edit' })

      const fields = Object.fromEntries(message.of('edit').at(-1).args[0].embeds[0].data.fields.map((f) => [f.name, f.value]))
      assert.equal(fields['RTMP Server'], 'None')
      assert.match(fields['OBS Hub'], /Connected: `false`/)
      assert.match(fields['OBS Hub'], /Transition Target Volume: `-10 dB`/)
      assert.match(fields['OBS Hub'], /Blur: `off \(auto\)`/)
      assert.match(fields['OBS Hub'], /Mute: `off \(auto\)`/)
      assert.equal(fields['Preview Scene'], 'Scene C\n`REC 1\n-20.0 dB\nSilent`')
      assert.equal(fields['Program Scene'], 'Scene A\n`RTMP 1\n-6.0 dB\nAudible`')
    })

    it('shows N/A instead of sources while a scene is "RTMP All"', async () => {
      await readyManager()
      obs.previewSceneName = 'RTMP All'
      obs.programSceneName = 'RTMP All'
      const message = channel.lastMessage
      manager.priorityUpdate()
      await waitFor(() => message.of('edit').length === 2)
      const fields = Object.fromEntries(message.of('edit').at(-1).args[0].embeds[0].data.fields.map((f) => [f.name, f.value]))
      assert.equal(fields['Preview Scene'], 'RTMP All\n`N/A`')
      assert.equal(fields['Program Scene'], 'RTMP All\n`N/A`')
    })

    /** Two failed edits in a row, so the next one brings a new box. */
    async function failTwice() {
      channel.lastMessage.failEdits = true
      for (let n = 0; n < 2; n++) {
        manager.priorityUpdate()
        await settle()
      }
    }

    it('posts a fresh status box when editing the old one fails 3 times in a row', async () => {
      await readyManager()
      await failTwice()
      assert.equal(channel.of('send').length, 1)
      manager.priorityUpdate()
      await waitFor(() => channel.of('send').length === 2, { message: 'replacement status box' })
    })

    it('posts one fresh status box when several edits of the old one fail together', async () => {
      await readyManager()
      await failTwice()
      manager.priorityUpdate()
      manager.priorityUpdate()
      await settle()
      assert.equal(channel.of('send').length, 2)
    })

    it('a fresh status box that cannot be sent is tried again, and the press is kept', async () => {
      await readyManager()
      await failTwice()
      const send = channel.send
      channel.send = async () => { throw new Error('synthetic: rate limited') }
      manager.interact(buttonInteraction('blur'))
      await settle()
      channel.send = send
      // Tried again a minute later, or at once when asked.
      manager.interact(slashInteraction('status'))
      await waitFor(() => channel.messages.length === 2, { message: 'replacement status box' })
      await settle()
      assert.match(channel.lastMessage.of('edit').at(-1).args[0].embeds[0].data.fields[1].value, /Last press: Blur on by Synthetic User/)
    })

    it('posts a fresh status box once the old one is older than 24 hours', async () => {
      await readyManager()
      channel.lastMessage.createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000)
      manager.priorityUpdate()
      await waitFor(() => channel.of('send').length === 2, { message: 'replacement status box' })
    })

    it('refreshes the status box on its own timer', async () => {
      build({ statusIntervalMs: 20 })
      await settle()
      manager.ready(channel)
      await waitFor(() => channel.lastMessage?.of('edit').length >= 3, { message: 'timer-driven edits' })
    })
  })

  describe('buttons', () => {
    // button id -> [ObsManager method, ...args] the click must reach
    const BUTTONS = {
      upScene: 'prevPreviewScene',
      downScene: 'nextPreviewScene',
      ttRetract: 'ttRetract',
      ttAdvance: 'ttAdvance',
      prevPlayPause: 'playPausePreviewSource',
      prevReload: 'reloadPreviewSource',
      prevRetransform: 'retransformPreviewSource',
      prevSofter: 'nudgePreviewSofter',
      prevLouder: 'nudgePreviewLouder',
      prevMute: 'mutePreviewSource',
      progPlayPause: 'playPauseProgramSource',
      progReload: 'reloadProgramSource',
      transition: 'transition',
      progSofter: 'nudgeProgramSofter',
      progLouder: 'nudgeProgramLouder',
      blur: 'toggleBlur',
      mute: 'toggleMute',
    }

    it('the table covers every button on the status box', async () => {
      await readyManager()
      const onBox = componentIds(channel.of('send')[0].args[0]).filter((id) => !id.startsWith('select'))
      assert.deepEqual(onBox.sort(), Object.keys(BUTTONS).sort())
    })

    for (const [customId, method] of Object.entries(BUTTONS)) {
      it(`${customId} calls ObsManager.${method} and acknowledges the click`, async () => {
        await readyManager()
        const click = buttonInteraction(customId)
        manager.interact(click)
        await settle()
        assert.deepEqual(obs.calls, [[method]])
        assert.equal(click.of('deferUpdate').length, 1)
        assert.equal(click.of('reply').length, 0)
      })
    }

    /** The status box's last edit, once it matches. */
    const box = async (pattern) => {
      const value = () => channel.messages[0].of('edit').at(-1).args[0].embeds[0].data.fields[1].value
      await waitFor(() => pattern.test(value()), { message: `status box ${pattern}` })
      return value()
    }
    const followUps = (click) => click.of('followUp').map((c) => c.args[0])

    for (const [customId, name] of [['blur', 'Blur'], ['mute', 'Mute']]) {
      it(`the ${name} button posts nothing and shows the press in the status box`, async () => {
        await readyManager()
        const sends = channel.of('send').length
        const click = buttonInteraction(customId)
        manager.interact(click)
        await box(new RegExp(`\nLast press: ${name} on by Synthetic User, \\d\\d:\\d\\d(\n|$)`))
        await settle()
        assert.equal(channel.of('send').length, sends)
        assert.deepEqual(followUps(click), [])
      })

      it(`a failing ${name} press is told to the presser only`, async () => {
        await readyManager()
        obs[`toggle${name}`] = async () => { throw new Error('synthetic OBS failure') }
        const sends = channel.of('send').length
        const click = buttonInteraction(customId)
        manager.interact(click)
        await waitFor(() => followUps(click).length === 1, { message: 'private failure' })
        assert.deepEqual(followUps(click), [{ content: `${name}: the switch failed (${customId} is off): synthetic OBS failure`, ephemeral: true }])
        assert.equal(channel.of('send').length, sends)
      })
    }

    it('two quick presses leave the last one in the box, also when the first finishes last', async () => {
      await readyManager()
      const release = []
      obs.toggleBlur = () => new Promise((resolve) => release.push(resolve))
      const sends = channel.of('send').length
      const first = buttonInteraction('blur')
      const second = buttonInteraction('blur')
      second.member = { displayName: 'Second *User*' }
      manager.interact(first)
      manager.interact(second)
      release[1]({ on: false, missing: [] })
      await box(/Last press: Blur off by Second \\\*User\\\*, /)
      release[0]({ on: true, missing: [] })
      await settle()
      await box(/Last press: Blur off by Second/)
      assert.equal(channel.of('send').length, sends)
    })

    it('a press while OBS is not connected is told to the presser and not shown as done', async () => {
      await readyManager()
      obs.isConnected = false
      const blur = buttonInteraction('blur')
      const mute = buttonInteraction('mute')
      manager.interact(blur)
      manager.interact(mute)
      await waitFor(() => followUps(blur).length === 1 && followUps(mute).length === 1, { message: 'private notes' })
      assert.equal(followUps(blur)[0].content, 'Blur: OBS is not connected.')
      assert.equal(followUps(mute)[0].content, 'Mute: OBS is not connected.')
      assert.deepEqual(obs.calls, [])
    })

    it('what a press could not do is told to the presser only', async () => {
      await readyManager()
      obs.blurResult = { on: true, missing: ['RTMP 2', 'REC 1'] }
      obs.muteUnconfirmed = true
      const sends = channel.of('send').length
      const blur = buttonInteraction('blur')
      const mute = buttonInteraction('mute')
      manager.interact(blur)
      manager.interact(mute)
      await waitFor(() => followUps(blur).length === 1 && followUps(mute).length === 1, { message: 'private notes' })
      assert.equal(followUps(blur)[0].content, 'The scene collection lacks the Blur filter on: RTMP 2, REC 1.')
      assert.equal(followUps(mute)[0].content, 'The faders are not confirmed yet: check the levels.')
      assert.equal(channel.of('send').length, sends)
    })

    it('a button that did nothing tells the presser why, privately', async () => {
      await readyManager()
      obs.transitionResult = { ignored: true, notice: 'A transition is already running.' }
      const click = buttonInteraction('transition')
      manager.interact(click)
      await waitFor(() => click.of('followUp').length === 1, { message: 'follow-up' })
      assert.deepEqual(click.of('followUp')[0].args[0], { content: 'A transition is already running.', ephemeral: true })

      obs.notices = { nudgeProgramSofter: 'Program source is already at -inf.' }
      const soft = buttonInteraction('progSofter')
      manager.interact(soft)
      await waitFor(() => soft.of('followUp').length === 1, { message: 'nudge follow-up' })
      assert.equal(soft.of('followUp')[0].args[0].content, 'Program source is already at -inf.')
    })

    it('an unknown button does not touch OBS but is still acknowledged', async () => {
      await readyManager()
      const click = buttonInteraction('somethingElse')
      manager.interact(click)
      await settle()
      assert.deepEqual(obs.calls, [])
      assert.equal(click.of('deferUpdate').length, 1)
    })

    it('a failing deferUpdate is swallowed', async () => {
      await readyManager()
      const click = buttonInteraction('transition')
      click.deferUpdateThrows = true
      manager.interact(click)
      await settle()
      assert.deepEqual(obs.calls, [['transition']])
    })
  })

  describe('select menus', () => {
    it('selectPreviewDB sets the preview source volume to the chosen dB', async () => {
      await readyManager()
      const pick = selectInteraction('selectPreviewDB', ['-12.5'])
      manager.interact(pick)
      await settle()
      assert.deepEqual(obs.calls, [['setPreviewSourceVolume', -12.5]])
      assert.equal(pick.of('deferUpdate').length, 1)
    })

    it('every dB option offered on the preview menu is a valid number', async () => {
      await readyManager()
      const menu = channel.of('send')[0].args[0].components[1].components[0]
      const values = menu.options.map((o) => o.data.value)
      assert.equal(values[0], '0')
      assert.equal(values.at(-1), '-30')
      assert.ok(values.every((v) => Number.isFinite(parseFloat(v)) && parseFloat(v) <= 0))
    })

    it('the placeholder program volume menu is gone; Blur and Mute take its row', async () => {
      await readyManager()
      const ids = channel.of('send')[0].args[0].components.flatMap((row) => componentIds({ components: [row] }))
      assert.ok(!ids.includes('selectProgramDB'))
      assert.ok(ids.includes('blur'))
      assert.ok(ids.includes('mute'))
    })
  })

  describe('/obs slash command', () => {
    it('target_volume sets the transition target', async () => {
      await readyManager()
      const cmd = slashInteraction('target_volume', { db: -15 })
      manager.interact(cmd)
      await settle()
      assert.equal(obs.transitionTargetDB, -15)
      assert.deepEqual(cmd.of('reply').map((c) => c.args[0]), ['Transition target volume set to -15 dB'])
    })

    it('target_volume above 0 dB is refused', async () => {
      await readyManager()
      const cmd = slashInteraction('target_volume', { db: 3 })
      manager.interact(cmd)
      await settle()
      assert.equal(obs.transitionTargetDB, -10)
      assert.deepEqual(cmd.of('reply').map((c) => c.args[0]), ['Requested target greater than 0 dB. Ignoring...'])
    })

    it('while muted, preview volume presses say that they take effect when mute goes off', async () => {
      await readyManager()
      obs.muteOn = true
      const cmd = slashInteraction('preview_volume', { db: -7.5 })
      manager.interact(cmd)
      const press = buttonInteraction('prevLouder')
      manager.interact(press)
      await waitFor(() => press.of('followUp').length === 1, { message: 'button note' })
      assert.match(press.of('followUp')[0].args[0].content, /takes effect when mute goes off/)
      assert.match(cmd.of('editReply')[0].args[0].content, /takes effect when mute goes off/)
    })

    it('preview_volume sets the preview source volume', async () => {
      await readyManager()
      const cmd = slashInteraction('preview_volume', { db: -7.5 })
      manager.interact(cmd)
      await settle()
      assert.deepEqual(obs.calls, [['setPreviewSourceVolume', -7.5]])
      assert.deepEqual(cmd.of('editReply').map((c) => c.args[0].content), ['Preview dB: preview now at -7.5 dB'])
    })

    it('preview_volume above 0 dB is refused', async () => {
      await readyManager()
      const cmd = slashInteraction('preview_volume', { db: 0.5 })
      manager.interact(cmd)
      await settle()
      assert.deepEqual(obs.calls, [])
      assert.deepEqual(cmd.of('reply').map((c) => c.args[0]), ['Requested target greater than 0 dB. Ignoring...'])
    })

    it('mute_preview true silences the preview source (fader to -inf) and says which one', async () => {
      await readyManager()
      const cmd = slashInteraction('mute_preview', { muted: true })
      manager.interact(cmd)
      await settle()
      assert.deepEqual(obs.calls, [['mutePreviewSource']])
      assert.deepEqual(cmd.of('reply').map((c) => c.args[0]), ['Preview set to -inf: RTMP 2'])
    })

    it('mute_preview false brings the preview source to the target and says where it went', async () => {
      await readyManager()
      const cmd = slashInteraction('mute_preview', { muted: false })
      manager.interact(cmd)
      await settle()
      assert.deepEqual(obs.calls, [['unmutePreviewSource']])
      assert.deepEqual(cmd.of('reply').map((c) => c.args[0]), ['Preview source RTMP 2 set to -12.5 dB'])
    })

    it('mute_preview says so when there is no preview source', async () => {
      await readyManager()
      obs.muteResult = null
      obs.unmuteResult = null
      const mute = slashInteraction('mute_preview', { muted: true })
      const unmute = slashInteraction('mute_preview', { muted: false })
      manager.interact(mute)
      manager.interact(unmute)
      await settle()
      assert.deepEqual(mute.of('reply').map((c) => c.args[0]), ['No preview source'])
      assert.deepEqual(unmute.of('reply').map((c) => c.args[0]), ['No preview source'])
    })

    it('blur on / blur off call setBlur and post who did it in the control channel', async () => {
      await readyManager()
      const sends = channel.of('send').length
      const on = slashInteraction('blur', { state: 'on' })
      manager.interact(on)
      await waitFor(() => channel.of('send').length === sends + 1, { message: 'blur post' })
      assert.deepEqual(obs.calls, [['setBlur', true]])
      assert.deepEqual(on.of('reply').map((c) => c.args[0]), [{ content: 'Blur: on', ephemeral: true }])
      assert.deepEqual(channel.of('send').at(-1).args[0], { content: 'Synthetic User turned blur on.', allowedMentions: { parse: [] } })

      obs.blurResult = { on: false, missing: ['RTMP 2', 'REC 1'] }
      manager.interact(slashInteraction('blur', { state: 'off' }))
      await waitFor(() => channel.of('send').length === sends + 2, { message: 'blur off post' })
      assert.deepEqual(obs.calls.at(-1), ['setBlur', false])
      const content = channel.of('send').at(-1).args[0].content
      assert.equal(content, 'Synthetic User turned blur off. The scene collection lacks the Blur filter on: RTMP 2, REC 1.')
      assert.doesNotMatch(content, /blur_setup/)
    })

    it('mute on / off / auto call setMute or releaseMuteHold and post who did it', async () => {
      await readyManager()
      const sends = channel.of('send').length
      const on = slashInteraction('mute', { state: 'on' })
      manager.interact(on)
      await waitFor(() => channel.of('send').length === sends + 1, { message: 'mute on post' })
      assert.deepEqual(obs.calls, [['setMute', true]])
      assert.deepEqual(on.of('reply').map((c) => c.args[0]), [{ content: 'Mute: on', ephemeral: true }])
      assert.equal(channel.of('send').at(-1).args[0].content, 'Synthetic User turned mute on.')

      obs.programMuteResult = { on: false }
      manager.interact(slashInteraction('mute', { state: 'off' }))
      await waitFor(() => channel.of('send').length === sends + 2, { message: 'mute off post' })
      assert.deepEqual(obs.calls.at(-1), ['setMute', false])
      assert.equal(channel.of('send').at(-1).args[0].content, 'Synthetic User turned mute off.')

      obs.programMuteResult = { on: true }
      const auto = slashInteraction('mute', { state: 'auto' })
      manager.interact(auto)
      await waitFor(() => channel.of('send').length === sends + 3, { message: 'mute auto post' })
      assert.deepEqual(obs.calls.at(-1), ['releaseMuteHold'])
      assert.deepEqual(auto.of('reply').map((c) => c.args[0]), [{ content: 'Mute: auto', ephemeral: true }])
      assert.match(channel.of('send').at(-1).args[0].content, /set mute to auto \(now off\)/)
    })

    it('mute failure posts the reason and keeps mute off', async () => {
      await readyManager()
      obs.setMute = async () => { throw new Error('the program sources could not be read') }
      const sends = channel.of('send').length
      const cmd = slashInteraction('mute', { state: 'on' })
      manager.interact(cmd)
      await waitFor(() => channel.of('send').length === sends + 1, { message: 'mute failure post' })
      const content = channel.of('send').at(-1).args[0].content
      assert.match(content, /switch failed \(mute is off\): the program sources could not be read/)
    })

    it('list_scenes fetches the scene list from OBS and replies', async () => {
      await readyManager()
      const cmd = slashInteraction('list_scenes')
      manager.interact(cmd)
      await settle()
      assert.deepEqual(obs.calls, [['fetchSceneList']])
      assert.equal(cmd.of('reply').length, 1)
    })

    it('status posts a new status box', async () => {
      await readyManager()
      const cmd = slashInteraction('status')
      manager.interact(cmd)
      await waitFor(() => channel.of('send').length === 2, { message: 'second status box' })
      assert.deepEqual(cmd.of('reply').map((c) => c.args[0]), ['Creating new status box...'])
    })

    it('reboot exits the process', async () => {
      await readyManager()
      const exit = mock.method(process, 'exit', () => {})
      manager.interact(slashInteraction('reboot'))
      await settle()
      assert.equal(exit.mock.callCount(), 1)
    })

    it('ignores commands other than /obs', async () => {
      await readyManager()
      const cmd = slashInteraction('status')
      cmd.commandName = 'other'
      manager.interact(cmd)
      await settle()
      assert.equal(cmd.of('reply').length, 0)
      assert.equal(channel.of('send').length, 1)
    })
  })

  describe('end to end with a real ObsManager and a fake OBS', () => {
    it('button clicks become the right obs-websocket requests', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commands-test-'))
      const fakeObs = new FakeObsServer()
      await fakeObs.start()
      const realObs = new ObsManager(
        fakeNconf({ obs_hub_ws_address: fakeObs.url, tt_transition_direction: 'advance', blur_state_file: path.join(dir, 'blur.json') }),
        () => {}, { reconnectIntervalMs: 50 })
      try {
        await waitFor(() => realObs.isConnected && realObs.previewSources.length > 0 && realObs.programSources.length > 0, { message: 'obs connected' })
        let seen = -1
        await waitFor(async () => { // the on-connect sync has gone quiet
          if (fakeObs.requests.length === seen) return true
          seen = fakeObs.requests.length
          await new Promise((r) => setTimeout(r, 60))
        }, { message: 'connect sync to settle' })
        obs = realObs
        await readyManager()
        fakeObs.requests.length = 0

        manager.interact(buttonInteraction('prevSofter'))
        manager.interact(buttonInteraction('downScene'))
        manager.interact(buttonInteraction('blur'))
        await waitFor(() => fakeObs.requestsOf('SetCurrentPreviewScene').length === 1
          // The nudge; then RTMP 2, leaving the preview, and REC 1 going to -inf (#62).
          && fakeObs.requestsOf('SetInputVolume').length === 3
          && fakeObs.requestsOf('SetSourceFilterEnabled').length >= 3, { message: 'requests' })

        assert.deepEqual(fakeObs.requestsOf('SetInputVolume')[0].requestData, { inputName: 'RTMP 2', inputVolumeDb: -12.5 })
        assert.deepEqual(fakeObs.requestsOf('SetCurrentPreviewScene')[0].requestData, { sceneName: 'DSK 1' })
        // Blur on: enabled on the program scene's media source (RTMP 1) only
        assert.deepEqual(fakeObs.obs.enabled(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false })
      } finally {
        manager?.close()
        manager = null
        realObs.close()
        await fakeObs.stop()
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
  })
})

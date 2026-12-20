const { describe, it, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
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
  'prevPreviewScene', 'nextPreviewScene', 'transition', 'nudgeProgramLouder', 'nudgeProgramSofter',
  'nudgePreviewLouder', 'nudgePreviewSofter', 'playPausePreviewSource', 'reloadPreviewSource',
  'retransformPreviewSource', 'playPauseProgramSource', 'reloadProgramSource', 'ttAdvance', 'ttRetract',
  'setPreviewSourceVolume', 'mutePreviewSource', 'unmutePreviewSource',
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
    previewSources: [{ status: 'stream-b\n-12.0 dB\nUnmuted' }],
    programSources: [{ status: 'stream-a\n-6.0 dB\nUnmuted' }],
    scenesToReturn: [{ sceneName: 'Scene A' }, { sceneName: 'Scene B' }],
    async fetchSceneList() {
      calls.push(['fetchSceneList'])
      return this.scenesToReturn
    },
  }
  for (const name of OBS_METHODS) obs[name] = (...args) => { calls.push([name, ...args]) }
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
    srs = { streamListMsg: '[live/stream-a](https://example.invalid/x)\n' }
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
      assert.deepEqual(def.options.map((o) => o.name), ['reboot', 'status', 'list_scenes', 'target_volume', 'preview_volume', 'mute_preview'])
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
    it('ready() posts a status box with the five control rows and fills in the embed', async () => {
      await readyManager()
      const [sent] = channel.of('send')
      assert.deepEqual(sent.args[0].components.map((row) => componentIds({ components: [row] })), [
        ['upScene', 'downScene', 'ttRetract', 'ttAdvance'],
        ['selectPreviewDB'],
        ['prevPlayPause', 'prevReload', 'prevRetransform', 'prevSofter', 'prevLouder'],
        ['selectProgramDB'],
        ['progPlayPause', 'progReload', 'transition', 'progSofter', 'progLouder'],
      ])
      const embed = channel.lastMessage.of('edit')[0].args[0].embeds[0]
      assert.equal(embed.data.title, 'OBS Hub Status')
      assert.deepEqual(embed.data.fields.map((f) => f.name), ['RTMP Server', 'OBS Hub', 'Preview Scene', 'Program Scene'])
    })

    it('priorityUpdate() edits the message with current OBS and SRS state', async () => {
      await readyManager()
      obs.previewSceneName = 'Scene C'
      obs.previewSources = [{ status: 'stream-c\n-20.0 dB\nMuted' }]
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
      assert.equal(fields['Preview Scene'], 'Scene C\n`stream-c\n-20.0 dB\nMuted`')
      assert.equal(fields['Program Scene'], 'Scene A\n`stream-a\n-6.0 dB\nUnmuted`')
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

    it('posts a fresh status box when editing the old one fails', async () => {
      await readyManager()
      channel.lastMessage.failEdits = true
      manager.priorityUpdate()
      await waitFor(() => channel.of('send').length === 2, { message: 'replacement status box' })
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
      progPlayPause: 'playPauseProgramSource',
      progReload: 'reloadProgramSource',
      transition: 'transition',
      progSofter: 'nudgeProgramSofter',
      progLouder: 'nudgeProgramLouder',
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

    it('selectProgramDB (placeholder N/A menu) does not touch OBS', async () => {
      await readyManager()
      const pick = selectInteraction('selectProgramDB', ['N/A'])
      manager.interact(pick)
      await settle()
      assert.deepEqual(obs.calls, [])
      assert.equal(pick.of('deferUpdate').length, 1)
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

    it('preview_volume sets the preview source volume', async () => {
      await readyManager()
      const cmd = slashInteraction('preview_volume', { db: -7.5 })
      manager.interact(cmd)
      await settle()
      assert.deepEqual(obs.calls, [['setPreviewSourceVolume', -7.5]])
      assert.deepEqual(cmd.of('reply').map((c) => c.args[0]), ['Preview source volume set to -7.5 dB'])
    })

    it('preview_volume above 0 dB is refused', async () => {
      await readyManager()
      const cmd = slashInteraction('preview_volume', { db: 0.5 })
      manager.interact(cmd)
      await settle()
      assert.deepEqual(obs.calls, [])
      assert.deepEqual(cmd.of('reply').map((c) => c.args[0]), ['Requested target greater than 0 dB. Ignoring...'])
    })

    it('mute_preview true mutes, false unmutes', async () => {
      await readyManager()
      const mute = slashInteraction('mute_preview', { muted: true })
      const unmute = slashInteraction('mute_preview', { muted: false })
      manager.interact(mute)
      manager.interact(unmute)
      await settle()
      assert.deepEqual(obs.calls, [['mutePreviewSource'], ['unmutePreviewSource']])
      assert.deepEqual(mute.of('reply').map((c) => c.args[0]), ['Muted preview source'])
      assert.deepEqual(unmute.of('reply').map((c) => c.args[0]), ['Unmuted preview source'])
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
    it('a button click becomes the right obs-websocket request', async () => {
      const fakeObs = new FakeObsServer()
      await fakeObs.start()
      const realObs = new ObsManager(
        fakeNconf({ obs_hub_ws_address: fakeObs.url, tt_transition_direction: 'advance' }),
        () => {}, { reconnectIntervalMs: 50 })
      try {
        await waitFor(() => realObs.isConnected && realObs.previewSceneName === 'Scene B', { message: 'obs connected' })
        obs = realObs
        await readyManager()
        fakeObs.requests.length = 0

        manager.interact(buttonInteraction('prevSofter'))
        manager.interact(buttonInteraction('downScene'))
        await waitFor(() => fakeObs.requestsOf('SetCurrentPreviewScene').length === 1 && fakeObs.requestsOf('SetInputVolume').length === 1)

        assert.deepEqual(fakeObs.requestsOf('SetInputVolume')[0].requestData, { inputName: 'stream-b', inputVolumeDb: -12.5 })
        assert.deepEqual(fakeObs.requestsOf('SetCurrentPreviewScene')[0].requestData, { sceneName: 'Scene C' })
      } finally {
        manager?.close()
        manager = null
        realObs.close()
        await fakeObs.stop()
      }
    })
  })
})

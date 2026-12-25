const test = require('node:test')
const assert = require('node:assert')
const { CommandManager } = require('./commands.cjs')

function fakeObs(overrides) {
  return {
    isConnected: true,
    previewSceneName: 'Scene B',
    programSceneName: 'Scene A',
    previewSources: [],
    programSources: [],
    transitionTargetDB: -12.5,
    transitionCrossfadeDurationSecs: 10,
    transitionVisualDelaySecs: 5,
    blurSource: 'auto',
    mutePreviewSource: async () => null,
    unmutePreviewSource: async () => null,
    ...overrides
  }
}

// No Discord settings: the constructor must not register slash commands.
function manager(obs) {
  const commands = new CommandManager({ get: () => undefined }, obs, { streamListMsg: '' })
  commands.ready({ send: async () => ({ edit: async () => {}, createdAt: Date.now(), editable: false }) })
  return commands
}

async function replyToMutePreview(commands, muted) {
  const reply = new Promise((resolve) => {
    commands.interact({
      isCommand: () => true,
      isButton: () => false,
      isStringSelectMenu: () => false,
      commandName: 'obs',
      options: { getSubcommand: () => 'mute_preview', getBoolean: () => muted },
      reply: (text) => resolve(text)
    })
  })
  return reply
}

test('/mute_preview false reports that the fader did not move', async () => {
  const commands = manager(fakeObs({
    unmutePreviewSource: async () => ({ sourceName: 'REC 2', movedTo: null, currentDB: -20, muteCleared: false })
  }))
  assert.strictEqual(await replyToMutePreview(commands, false), 'Preview source REC 2 already at -20.0 dB')
})

test('/mute_preview false reports the level it set and a cleared OBS mute', async () => {
  const commands = manager(fakeObs({
    unmutePreviewSource: async () => ({ sourceName: 'REC 2', movedTo: -12.5, currentDB: -12.5, muteCleared: true })
  }))
  assert.strictEqual(await replyToMutePreview(commands, false), 'Preview source REC 2 set to -12.5 dB (OBS mute cleared)')
})

test('/mute_preview true reports the -inf fader it set, or that there is no preview source', async () => {
  const withSource = manager(fakeObs({ mutePreviewSource: async () => ({ silenced: ['REC 2'], shared: [], failed: [] }) }))
  assert.strictEqual(await replyToMutePreview(withSource, true), 'Preview set to -inf: REC 2')

  const withoutSource = manager(fakeObs({ mutePreviewSource: async () => null }))
  assert.strictEqual(await replyToMutePreview(withoutSource, true), 'No preview source')
})

async function press(commands, customId) {
  const followUps = []
  await new Promise((resolve) => {
    commands.interact({
      isCommand: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      customId,
      deferUpdate: async () => resolve(),
      followUp: async (reply) => { followUps.push(reply) }
    })
  })
  await new Promise((r) => setTimeout(r, 20))
  return followUps
}

test('#6 a transition press that is ignored tells the presser, privately', async () => {
  const commands = manager(fakeObs({ transition: async () => ({ ignored: true, notice: 'A transition is already running.' }) }))
  assert.deepStrictEqual(await press(commands, 'transition'), [{ content: 'A transition is already running.', ephemeral: true }])
})

test('#6 a transition press that starts says nothing', async () => {
  const commands = manager(fakeObs({ transition: async () => ({ ignored: false }) }))
  assert.deepStrictEqual(await press(commands, 'transition'), [])
})

test('#7 a program nudge that did not happen tells the presser, privately', async () => {
  const commands = manager(fakeObs({ nudgeProgramSofter: async () => 'Program source is already at -inf.', nudgeProgramLouder: async () => null }))
  assert.deepStrictEqual(await press(commands, 'progSofter'), [{ content: 'Program source is already at -inf.', ephemeral: true }])
  assert.deepStrictEqual(await press(commands, 'progLouder'), [])
})

function listScenes(commands) {
  return new Promise((resolve) => {
    commands.interact({
      isCommand: () => true,
      isButton: () => false,
      isStringSelectMenu: () => false,
      commandName: 'obs',
      options: { getSubcommand: () => 'list_scenes' },
      reply: (text) => resolve(text)
    })
  })
}

test('#15 /obs list_scenes prints each sceneName', async () => {
  const commands = manager(fakeObs({
    fetchSceneList: async () => [{ sceneName: 'Scene A', sceneIndex: 1 }, { sceneName: 'Scene B', sceneIndex: 0 }]
  }))
  assert.strictEqual(await listScenes(commands), 'Scene A\nScene B\n')
})

test('#15 /obs list_scenes says OBS is not connected instead of throwing', async () => {
  // ObsManager.fetchSceneList returns undefined while disconnected.
  const commands = manager(fakeObs({ isConnected: false, fetchSceneList: async () => undefined }))
  assert.strictEqual(await listScenes(commands), 'OBS is not connected.')
})

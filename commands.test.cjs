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
  const withSource = manager(fakeObs({ mutePreviewSource: async () => ({ sourceName: 'REC 2' }) }))
  assert.strictEqual(await replyToMutePreview(withSource, true), 'Preview source REC 2 set to -inf')

  const withoutSource = manager(fakeObs({ mutePreviewSource: async () => null }))
  assert.strictEqual(await replyToMutePreview(withoutSource, true), 'No preview source')
})

// The status box has one gate for its edits: Discord sends the edits of a channel one by one, so queued ones leave
// the box minutes behind.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { CommandManager } = require('./commands.cjs')
const { FakeObs } = require('./fake-obs.cjs')
const { FakeChannel, buttonInteraction, slashInteraction } = require('./test/fakes/discord.cjs')

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate) }

async function studio(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 })
  t.mock.method(console, 'log', () => {})
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-gate-'))
  const conf = { blur_state_file: path.join(dir, 'blur.json') }
  const get = { get: (key) => conf[key] }
  const fake = new FakeObs()
  const obs = new ObsManager(get, null, { client: fake, autoConnect: false })
  const commands = new CommandManager(get, obs, { streamListMsg: '-' })
  t.after(() => {
    commands.close()
    obs.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const channel = new FakeChannel()
  commands.ready(channel)
  await flush()

  /** Every edit of any box from now on waits for the test to answer it. */
  const edits = []
  const take = (message) => {
    message.edit = (payload) => new Promise((resolve, reject) => {
      edits.push({ message, shown: JSON.stringify(payload.embeds[0].data), answer: () => resolve(message), fail: reject })
    })
  }
  take(channel.lastMessage)
  const send = channel.send.bind(channel)
  channel.send = async (payload) => {
    const message = await send(payload)
    take(message)
    return message
  }
  const change = async (dB) => {
    obs.transitionTargetDB = dB
    commands.priorityUpdate()
    await flush()
  }
  const tick = async (ms) => {
    t.mock.timers.tick(ms)
    await flush()
  }
  return { obs, commands, channel, edits, change, tick }
}

const shows = (edit, dB) => edit.shown.includes(`Transition Target Volume: \`${dB} dB\``)

test('every edit of the box waits for the one that is out: tick, updates, presses, commands, a new box', async (t) => {
  const s = await studio(t)
  await s.change(-1)
  assert.equal(s.edits.length, 1)
  await s.tick(10_000) // the status tick
  s.commands.priorityUpdate() // a scene change, the mute, a reconnect
  s.commands.interact(buttonInteraction('blur'))
  s.commands.interact(buttonInteraction('mute'))
  s.commands.interact(buttonInteraction('prevSofter'))
  s.commands.interact(slashInteraction('target_volume', { db: -2 }))
  s.commands.interact(slashInteraction('status'))
  await s.tick(1000)
  assert.equal(s.channel.of('send').length, 2, 'a new box was sent')
  assert.equal(s.edits.length, 1)
  s.edits[0].answer()
  await flush()
  assert.equal(s.edits.length, 2)
  assert.equal(s.edits[1].message, s.channel.lastMessage)
})

test('30 updates while an edit is out make exactly one more, with the last state', async (t) => {
  const s = await studio(t)
  await s.change(-1)
  for (let n = 1; n <= 30; n++) await s.change(-n - 1)
  assert.equal(s.edits.length, 1)
  s.edits[0].answer()
  await flush()
  assert.equal(s.edits.length, 2)
  assert.ok(shows(s.edits[1], -31), s.edits[1].shown)
  s.edits[1].answer()
  await flush()
  assert.equal(s.edits.length, 2)
})

for (const late of ['answer', 'fail']) {
  test(`an edit with no answer holds the next for 15 s only, and a late ${late} changes nothing`, async (t) => {
    const s = await studio(t)
    await s.change(-1)
    await s.change(-7)
    await s.tick(14_000)
    assert.equal(s.edits.length, 1)
    await s.tick(1_000)
    assert.equal(s.edits.length, 2)
    assert.ok(shows(s.edits[1], -7))
    await s.change(-8)
    s.edits[0][late](new Error('synthetic: late'))
    await flush()
    assert.equal(s.edits.length, 2, 'the gate is still held by the second edit')
    assert.equal(s.channel.of('send').length, 1, 'no new box')
    s.edits[1].answer()
    await flush()
    assert.equal(s.edits.length, 3)
    assert.ok(shows(s.edits[2], -8))
  })
}

test('a failed edit frees the gate at once', async (t) => {
  const s = await studio(t)
  await s.change(-1)
  s.edits[0].fail(new Error('synthetic: message was deleted'))
  await flush()
  assert.equal(s.channel.of('send').length, 2, 'a new box')
  const count = s.edits.length
  await s.change(-9)
  s.edits.at(-1).answer()
  await flush()
  assert.ok(s.edits.length >= count)
  assert.ok(shows(s.edits.at(-1), -9))
})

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
const { FakeChannel, buttonInteraction, slashInteraction, selectInteraction } = require('./test/fakes/discord.cjs')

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
  // The new box does not wait for the edit of the old one.
  assert.equal(s.edits.length, 2)
  assert.equal(s.edits[1].message, s.channel.lastMessage)
  await s.change(-3)
  assert.equal(s.edits.length, 2)
  s.edits[1].answer()
  await flush()
  assert.equal(s.edits.length, 3)
  assert.equal(s.edits[2].message, s.channel.lastMessage)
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

const MINUTE = 60_000
const gone = () => Object.assign(new Error('synthetic: Unknown Message'), { code: 10008 })
const broken = () => new Error('synthetic: 500')

/** Edits answer at once from here on, on every box, unless `fail` says otherwise. */
function answering(s) {
  const state = { fail: null }
  const plain = (message) => {
    message.edit = async (payload) => {
      message.record('edit', [structuredClone({ ...payload, embeds: [{ data: payload.embeds?.[0].data }] })])
      const error = state.fail?.(message, payload)
      if (error) throw error
      return message
    }
  }
  s.channel.messages.forEach(plain)
  const send = s.channel.send
  s.channel.send = async (payload) => {
    const message = await send(payload)
    plain(message)
    return message
  }
  return state
}

/** Ticks of the status timer, one at a time. */
async function pass(s, ms) {
  for (let done = 0; done < ms; done += 10_000) await s.tick(10_000)
}

const boxes = (s) => s.channel.messages.filter((message) => !message.deleted)
const value = (message, name) => message.of('edit').at(-1).args[0].embeds[0].data.fields.find((f) => f.name === name).value

test('after 50 minutes a new box is sent, silently, with the current state and buttons; the old one goes 2 minutes later', async (t) => {
  const s = await studio(t)
  answering(s)
  const [old] = s.channel.messages
  s.obs.blurOn = true
  s.obs.muteOn = true
  s.commands.interact(selectInteraction('selectPreviewDB', ['-10'])) // the last press line
  await flush()
  s.obs.transitionTargetDB = -4
  await pass(s, 50 * MINUTE)
  assert.equal(s.channel.messages.length, 1)
  const lines = value(old, 'OBS Hub')
  const from = s.obs.obs.log.length
  await pass(s, 10_000)
  assert.equal(s.channel.messages.length, 2)
  const sent = s.channel.of('send')[1].args[0]
  assert.equal(sent.flags, 4096, 'suppress notifications')
  assert.equal(sent.components.length, 5)
  assert.equal(value(s.channel.lastMessage, 'OBS Hub'), lines, 'blur, mute and the last press as before')
  assert.match(lines, /Blur: [^]*Mute: [^]*Last press: /)
  assert.deepEqual(s.obs.obs.log.slice(from).filter(([request]) => !request.startsWith('Get')), [], 'nothing sent to OBS')
  const count = old.of('edit').length
  await s.change(-5)
  assert.equal(old.of('edit').length, count, 'edits go to the new box only')
  await s.tick(2 * MINUTE - 20_000)
  assert.equal(old.of('delete').length, 0)
  await s.tick(20_000)
  assert.equal(old.deleted, true)
  assert.equal(s.channel.lastMessage.of('delete').length, 0)
})

for (const late of ['answer', 'fail']) {
  test(`an edit of the old box that hangs over the replacement: the new one is edited at once, a late ${late} changes nothing`, async (t) => {
    const s = await studio(t)
    const state = answering(s)
    await pass(s, 50 * MINUTE)
    // From here on the edits of the old box wait for the test.
    const [old] = s.channel.messages
    let hung = null
    old.edit = () => new Promise((resolve, reject) => { hung = { answer: () => resolve(old), fail: reject } })
    await s.change(-1)
    assert.ok(hung)
    state.fail = null
    await s.tick(10_000)
    assert.equal(s.channel.messages.length, 2)
    const box = s.channel.lastMessage
    assert.ok(box.of('edit').length >= 1, 'edited at once')
    const count = box.of('edit').length
    hung[late](gone())
    await flush()
    assert.equal(s.channel.messages.length, 2, 'no further box')
    assert.equal(box.of('edit').length, count)
    await s.change(-2)
    assert.match(value(box, 'OBS Hub'), /-2 dB/)
  })
}

test('for 2 minutes a press and a pick on the old box do what they do on the new one', async (t) => {
  const s = await studio(t)
  answering(s)
  await pass(s, 51 * MINUTE)
  assert.equal(s.channel.messages.length, 2)
  const calls = []
  s.obs.nudgePreviewSofter = async () => { calls.push('softer'); return { failed: 'refused' } }
  s.obs.setPreviewSourceVolume = async (dB) => { calls.push(dB); return { dB, moved: true, targetDB: dB } }
  const [old] = s.channel.messages
  const press = Object.assign(buttonInteraction('prevSofter'), { message: old })
  const pick = Object.assign(selectInteraction('selectPreviewDB', ['-10']), { message: old })
  s.commands.interact(press)
  s.commands.interact(pick)
  await flush()
  assert.deepEqual(calls, ['softer', -10])
  assert.equal(press.of('followUp').length, 1)
  assert.equal(pick.of('followUp').length, 1)
  assert.match(value(s.channel.lastMessage, 'OBS Hub'), /Last press: /)
})

test('an old box that cannot be deleted loses its buttons; if that fails too it is only logged', async (t) => {
  const s = await studio(t)
  const state = answering(s)
  const [old] = s.channel.messages
  old.failDelete = true
  await pass(s, 53 * MINUTE + 10_000)
  assert.deepEqual(old.of('edit').at(-1).args[0].components, [])
  const second = s.channel.lastMessage
  second.failDelete = true
  state.fail = (message, payload) => payload.components && message === second ? broken() : null
  await pass(s, 54 * MINUTE)
  assert.equal(second.of('delete').length, 1)
  assert.ok(console.log.mock.calls.some((c) => /old status box/.test(String(c.arguments[0]))))
  assert.equal(s.channel.messages.length, 3)
})

test('a new box that cannot be sent leaves the old one in use and is tried again a minute later', async (t) => {
  const s = await studio(t)
  answering(s)
  const [old] = s.channel.messages
  const send = s.channel.send
  const tries = []
  s.channel.send = async () => { tries.push(Date.now()); throw broken() }
  await pass(s, 55 * MINUTE)
  assert.ok(tries.length >= 4 && tries.length <= 5, String(tries.length))
  assert.ok(tries.slice(1).every((at, i) => at - tries[i] >= MINUTE))
  await s.change(-6)
  assert.match(value(old, 'OBS Hub'), /-6 dB/)
  assert.equal(old.of('delete').length, 0)
  s.channel.send = send
  await pass(s, 70_000)
  assert.equal(s.channel.messages.length, 2)
})

test('one failed edit is retried with the newest state; 3 in a row make a new box', async (t) => {
  const s = await studio(t)
  const state = answering(s)
  const [old] = s.channel.messages
  let failures = 1
  state.fail = () => failures-- > 0 ? broken() : null
  await s.change(-1)
  s.obs.transitionTargetDB = -2
  await s.tick(2000)
  assert.equal(s.channel.messages.length, 1)
  assert.match(value(old, 'OBS Hub'), /-2 dB/)
  failures = 2
  await s.change(-3)
  await s.tick(2000)
  await s.tick(2000)
  assert.equal(s.channel.messages.length, 1, 'two in a row, then one that works')
  state.fail = (message) => message === old ? broken() : null
  await s.change(-4)
  await s.tick(2000)
  assert.equal(s.channel.messages.length, 1)
  await s.tick(2000)
  assert.equal(s.channel.messages.length, 2)
})

test('a box that Discord says is gone is replaced at once', async (t) => {
  const s = await studio(t)
  const state = answering(s)
  const [old] = s.channel.messages
  state.fail = (message) => message === old ? gone() : null
  await s.change(-1)
  assert.equal(s.channel.messages.length, 2)
})

test('ten hours of ticks leave exactly one box', async (t) => {
  const s = await studio(t)
  answering(s)
  await pass(s, 10 * 60 * MINUTE)
  assert.ok(s.channel.messages.length >= 11, String(s.channel.messages.length))
  assert.equal(boxes(s).length, 1)
  assert.equal(boxes(s)[0], s.channel.lastMessage)
})

/** Edits and sends of the next `minutes`, with every edit failing after 300 ms. */
async function failing(s, minutes, error) {
  const count = { edits: 0, sends: 0 }
  const breakEdits = (message) => {
    message.edit = async () => {
      count.edits++
      await new Promise((resolve) => setTimeout(resolve, 300))
      throw error()
    }
  }
  s.channel.messages.forEach(breakEdits)
  const send = s.channel.send
  s.channel.send = async (payload) => {
    count.sends++
    if (count.refuseSends) throw broken()
    const message = await send(payload)
    breakEdits(message)
    return message
  }
  const run = async () => { for (let ms = 0; ms < minutes * MINUTE; ms += 100) await s.tick(100) }
  return { count, run }
}

test('edits that keep failing while no box can be sent: one try every 2 s, however long it lasts', async (t) => {
  const s = await studio(t)
  const { count, run } = await failing(s, 5, broken)
  count.refuseSends = true
  await run()
  assert.ok(count.edits <= 5 * 32, `${count.edits} edits in 5 minutes`)
  assert.ok(count.sends <= 6, `${count.sends} sends in 5 minutes`)
})

test('a new box whose edits fail too is not replaced again within a minute', async (t) => {
  const s = await studio(t)
  const { count, run } = await failing(s, 5, gone)
  await run()
  assert.ok(count.sends >= 2 && count.sends <= 6, `${count.sends} boxes in 5 minutes`)
})

test('more warnings than a field holds are cut off; the box is still edited', async (t) => {
  const s = await studio(t)
  answering(s)
  s.obs.faderNotice = 'x'.repeat(1500)
  await s.change(-4)
  assert.equal(value(s.channel.lastMessage, 'OBS Hub').length, 1024)
})

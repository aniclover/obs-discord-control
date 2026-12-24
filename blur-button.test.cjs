// #53: the Blur button never switches the automatic blur off; only /obs blur does.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { CoverWatcher } = require('./cover.cjs')
const { CommandManager } = require('./commands.cjs')
const { FakeObs } = require('./fake-obs.cjs')
const { FakeCover } = require('./fake-cover.cjs')
const { FakeChannel } = require('./test/fakes/discord.cjs')

const OFF = { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false }
const ON_A = { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false }
const ON_B = { 'RTMP 1': false, 'RTMP 2': true, 'REC 1': false }
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms))

/** One bot on a fake OBS and a fake cover endpoint. restart() is a new bot on the same state file, OBS and endpoint. */
async function setup(t, { saved = null, url = true } = {}) {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'blur-button-')), 'state.json')
  if (saved) fs.writeFileSync(stateFile, JSON.stringify(saved))
  const endpoint = new FakeCover()
  await endpoint.listen()
  t.after(() => endpoint.close())
  const conf = { blur_state_file: stateFile, unison_cover_token: 'test-token' }
  if (url) conf.unison_cover_url = endpoint.url
  const fake = new FakeObs()
  const spawn = () => {
    const m = new ObsManager({ get: k => conf[k] }, null, { client: fake, autoConnect: false })
    m.isConnected = true
    m.programSceneName = fake.program
    const posts = []
    const w = new CoverWatcher({ get: k => conf[k] }, m, async (text) => { posts.push(text) })
    const read = async (cover, extra = {}) => { endpoint.set({ cover, stale: false, ...extra }); await w.poll() }
    const scene = async (name) => {
      fake.program = name
      fake.emit('CurrentProgramSceneChanged', { sceneName: name })
      await tick()
    }
    return { m, w, posts, read, scene }
  }
  const saveOf = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  const restart = async (cover) => {
    const next = spawn()
    if (cover !== undefined) await next.read(cover)
    await next.m.reconcileBlur()
    return next
  }
  return { ...spawn(), fake, endpoint, stateFile, saveOf, restart }
}

test('row 1: button on with no warning stays on until the button turns it off, on every scene', async (t) => {
  const { m, fake, read, scene } = await setup(t)
  await read(false)
  await m.toggleBlur()
  assert.equal(m.blurSource, 'button')
  await read(false)
  assert.deepEqual(fake.enabled(), ON_A)
  await scene('Scene B')
  assert.equal(m.blurSource, 'button')
  assert.deepEqual(fake.enabled(), ON_B)
  await m.toggleBlur()
  assert.deepEqual(fake.enabled(), OFF)
})

test('row 2: button off with no warning is automatic at once: the next warning blurs', async (t) => {
  const { m, fake, read, posts } = await setup(t)
  await read(false)
  await m.toggleBlur()
  await m.toggleBlur()
  assert.equal(m.blurSource, 'auto')
  await read(false)
  assert.deepEqual(posts, [], 'the watch does not claim the press')
  await read(true)
  assert.deepEqual(fake.enabled(), ON_A)
  assert.deepEqual(posts, ['Blur turned on by the copyright watch.'])
})

test('row 3: button off during a warning is off for this warning only', async (t) => {
  const { m, fake, read, scene, posts } = await setup(t)
  await read(true)
  await m.toggleBlur()
  assert.equal(m.blurSource, 'off')
  await read(true)
  await scene('Scene B')
  assert.deepEqual(fake.enabled(), OFF)
  await read(false)
  assert.equal(m.blurSource, 'auto')
  await read(true)
  assert.deepEqual(fake.enabled(), ON_B)
  assert.equal(posts.length, 2)
})

test('row 4: a warning while the button has it on changes nothing, also after it clears', async (t) => {
  const { m, fake, read } = await setup(t)
  await read(false)
  await m.setBlur(true)
  await read(true)
  await read(false)
  assert.equal(m.blurSource, 'button')
  assert.deepEqual(fake.enabled(), ON_A)
})

for (const [on, cover, held] of [[true, false, ON_B], [false, true, OFF]]) {
  test(`row 5: /obs blur state:${on ? 'on' : 'off'} ignores warnings, on every scene and after a restart, until auto`, async (t) => {
    const s = await setup(t)
    await s.read(!cover)
    await s.m.setBlur(on, 'command')
    await s.read(cover)
    await s.scene('Scene B')
    assert.equal(s.m.blurSource, `command-${on ? 'on' : 'off'}`)
    assert.deepEqual(s.fake.enabled(), held)
    const b = await s.restart(cover)
    assert.deepEqual(s.fake.enabled(), held)
    await b.scene('Scene A')
    await b.read(!cover)
    await b.read(cover)
    assert.equal(b.m.blurOn, on)
    await b.m.releaseBlurHold()
    assert.equal(b.m.blurSource, 'auto')
    assert.equal(b.m.blurOn, cover)
  })
}

test('the button changes the picture while the command holds, and does not end manual', async (t) => {
  const { m, fake, read } = await setup(t)
  await read(true)
  await m.setBlur(false, 'command')
  await m.toggleBlur()
  assert.equal(m.blurSource, 'command-on')
  await read(false)
  assert.deepEqual(fake.enabled(), ON_A)
  await m.toggleBlur()
  assert.equal(m.blurSource, 'command-off')
  await read(true)
  assert.deepEqual(fake.enabled(), OFF)
})

test('restart: a button blur stays a button blur', async (t) => {
  const s = await setup(t)
  await s.read(false)
  await s.m.setBlur(true)
  await s.scene('Scene B')
  s.fake.program = 'Scene A' // moved while the bot was down
  const b = await s.restart(false)
  assert.equal(b.m.blurSource, 'button')
  assert.deepEqual(s.fake.enabled(), ON_A)
})

test('restart: off for this warning stays for that warning, and ends on its clear reading', async (t) => {
  const s = await setup(t)
  await s.read(true)
  await s.m.toggleBlur()
  const b = await s.restart() // the endpoint has not answered yet
  assert.equal(b.m.blurSource, 'off')
  assert.deepEqual(s.fake.enabled(), OFF)
  await b.read(true)
  assert.deepEqual(s.fake.enabled(), OFF)
  await b.read(false)
  await b.read(true)
  assert.deepEqual(s.fake.enabled(), ON_A)
})

test('restart: a clear reading before OBS connects ends off for this warning', async (t) => {
  const s = await setup(t, { saved: { on: false, scene: 'Scene A', source: 'off' } })
  s.m.isConnected = false
  await s.read(false)
  await s.read(true)
  s.m.isConnected = true
  await s.m.reconcileBlur()
  assert.deepEqual(s.fake.enabled(), ON_A)
})

test('restart: automatic stays automatic', async (t) => {
  const s = await setup(t)
  await s.read(true)
  const b = await s.restart(false)
  assert.equal(b.m.blurSource, 'auto')
  assert.deepEqual(s.fake.enabled(), OFF)
})

// Its off does not say whether there was a warning: the next one must blur.
for (const [on, holder] of [[true, 'button'], [false, 'auto']]) {
  test(`an old state file with source "manual" (on: ${on}) loads as ${holder}, not as manual`, async (t) => {
    const s = await setup(t, { saved: { on, scene: 'Scene B', source: 'manual' } })
    await s.m.reconcileBlur()
    assert.equal(s.m.blurSource, holder)
    assert.equal(s.m.blurOn, on)
    await s.read(true)
    assert.deepEqual(s.fake.enabled(), ON_A)
  })
}

test('a state file holding only the cover outage loads as automatic', async (t) => {
  const s = await setup(t, { saved: { coverOutage: { since: 1 } } })
  await s.m.reconcileBlur()
  assert.equal(s.m.blurSource, 'auto')
})

test('outage and stale answers keep off for this warning; the button still works', async (t) => {
  const { m, fake, endpoint, read, w } = await setup(t)
  await read(true)
  endpoint.down = true
  await w.poll()
  await m.toggleBlur()
  assert.equal(m.blurSource, 'off')
  endpoint.down = false
  await read(false, { stale: true })
  assert.equal(m.blurSource, 'off')
  assert.deepEqual(fake.enabled(), OFF)
  await m.toggleBlur()
  assert.equal(m.blurSource, 'button')
  await m.toggleBlur()
  await read(true)
  assert.equal(m.blurSource, 'off')
  assert.deepEqual(fake.enabled(), OFF)
})

test('without a cover endpoint a button blur follows the program, and off is automatic', async (t) => {
  const { m, fake, scene } = await setup(t, { url: false })
  await m.toggleBlur()
  await scene('Scene B')
  assert.deepEqual(fake.enabled(), ON_B)
  await m.toggleBlur()
  assert.equal(m.blurSource, 'auto')
  assert.deepEqual(fake.enabled(), OFF)
})

// A press while a switch is running: the last press wins.
for (const [name, presses, holder, enabled] of [
  ['on, off', [[true], [false]], 'off', OFF],
  ['on, off, on', [[true], [false], [true]], 'button', ON_A],
  ['command on, button off', [[true, 'command'], [false]], 'command-off', OFF],
]) {
  test(`presses during a running switch, warning on: ${name}`, async (t) => {
    const { m, fake, read } = await setup(t)
    await read(true)
    await m.setBlur(false)
    fake.delayMs = 5
    await Promise.all(presses.map(([on, source]) => m.setBlur(on, source)))
    await tick(100)
    assert.equal(m.blurSource, holder)
    assert.deepEqual(fake.enabled(), enabled)
  })
}

test('a press during an automatic switch wins over it', async (t) => {
  const { m, fake, read, endpoint, w } = await setup(t)
  await read(false)
  fake.delayMs = 5
  endpoint.set({ cover: true })
  const poll = w.poll()
  await tick(12)
  await m.setBlur(false, 'command')
  await poll
  await tick(100)
  assert.equal(m.blurSource, 'command-off')
  assert.deepEqual(fake.enabled(), OFF)
})

test('a clear reading while an off press is still writing leaves automatic', async (t) => {
  const { m, fake, read } = await setup(t)
  await read(true)
  fake.delayMs = 5
  const press = m.setBlur(false)
  await read(false)
  await press
  await tick(100)
  assert.equal(m.blurSource, 'auto')
  assert.deepEqual(fake.enabled(), OFF)
})

test('a failed press leaves the holder as it was', async (t) => {
  const { m, fake, read } = await setup(t)
  await read(true)
  fake.failIf = req => req === 'SetSourceFilterEnabled'
  await assert.rejects(m.setBlur(false))
  assert.equal(m.blurSource, 'auto')
  await assert.rejects(m.setBlur(false, 'command'))
  assert.equal(m.blurSource, 'auto')
})

const REFUSED = (req, d) => req === 'SetSourceFilterEnabled' && d.sourceName === 'RTMP 2'

for (const source of ['button', 'command']) {
  test(`two failed off presses at once (${source}) take no hold: the warning stays blurred`, async (t) => {
    const { m, fake, read, saveOf } = await setup(t)
    await read(true)
    fake.failIf = REFUSED
    const presses = await Promise.allSettled([m.setBlur(false, source), m.setBlur(false, source)])
    assert.deepEqual(presses.map(p => p.status), ['rejected', 'rejected'])
    fake.failIf = null
    assert.equal(m.blurSource, 'auto')
    assert.equal(saveOf().source, 'auto')
    await read(true)
    assert.deepEqual(fake.enabled(), ON_A)
  })
}

test('a failed press gives back the hold of the press before it, not an older one', async (t) => {
  const { m, fake, read } = await setup(t)
  await read(false)
  fake.delayMs = 5
  fake.failIf = (req, d) => m.blurOn && REFUSED(req, d) // the on press succeeds, the off press does not
  const on = m.setBlur(true)
  await assert.rejects(m.setBlur(false))
  await on
  assert.equal(m.blurSource, 'button')
})

for (const [name, off] of [
  ['a failed off press', ({ m }) => assert.rejects(m.setBlur(false))],
  ['a failed automatic off', ({ read }) => read(false)],
]) {
  test(`${name} that already cleared the program source: the warning blurs it again`, async (t) => {
    const s = await setup(t)
    await s.read(true)
    s.fake.failIf = REFUSED
    await off(s)
    assert.equal(s.fake.enabled()['RTMP 1'], false)
    s.fake.failIf = null
    await s.read(true)
    assert.deepEqual(s.fake.enabled(), ON_A)
  })
}

test('the status box and the command reply name the holder, and the button posts nothing', async (t) => {
  const { m } = await setup(t)
  const channel = new FakeChannel()
  const commands = new CommandManager({ get: () => undefined }, m, { streamListMsg: 'none' }, { statusIntervalMs: 3600_000 })
  t.after(() => commands.close())
  commands.ready(channel)
  await tick()
  const posts = () => channel.of('send').map(c => c.args[0].content).filter(Boolean)
  const status = async () => {
    commands.priorityUpdate()
    await tick()
    return channel.messages[0].of('edit').at(-1).args[0].embeds[0].data.fields[1].value
  }
  const press = async (interaction) => {
    await commands.interact(interaction)
    await tick()
  }
  const button = () => press({
    customId: 'blur', user: { username: 'someone' }, isButton: () => true, isStringSelectMenu: () => false,
    isCommand: () => false, isChatInputCommand: () => false, deferUpdate: async () => {}, reply: async () => {},
  })
  const command = (state) => press({
    commandName: 'obs', user: { username: 'someone' }, isButton: () => false, isStringSelectMenu: () => false,
    isCommand: () => true, isChatInputCommand: () => true, reply: async () => {},
    options: { getSubcommand: () => 'blur', getString: () => state },
  })
  const MANUAL = 'MANUAL: warnings are ignored, /obs blur state:auto to end'
  await command('on')
  assert.equal(m.blurSource, 'command-on')
  assert.equal(posts().at(-1), `someone turned blur on. ${MANUAL}.`)
  assert.match(await status(), /\nBlur: `on` \*\*MANUAL: warnings are ignored, \/obs blur state:auto to end\*\*\n/)
  await button()
  assert.match(await status(), /\nBlur: `off` \*\*MANUAL[^\n]*\n[^]*Last press: Blur off by someone, /)
  await command('auto')
  await button()
  assert.match(await status(), /Last press: Blur on by someone, /)
  assert.equal(m.blurSource, 'button')
  assert.match(await status(), /\nBlur: `on \(button\)`/)
  await m.setCoverState(true)
  await button()
  assert.match(await status(), /\nBlur: `off \(this warning\)`/)
  await m.setCoverState(false)
  assert.match(await status(), /\nBlur: `off \(auto\)`/)
})

test('off for this warning also ends on a fresh active: false, and nothing blurs by itself', async (t) => {
  const { m, fake, read, scene, saveOf } = await setup(t)
  await read(true)
  await m.toggleBlur()
  await read(true, { active: false })
  assert.equal(m.blurSource, 'auto')
  assert.equal(saveOf().source, 'auto')
  await scene('Scene B')
  assert.deepEqual(fake.enabled(), OFF)
  await read(true, { active: true })
  assert.deepEqual(fake.enabled(), ON_B)
})

test('a press off while nothing is watched does not hold', async (t) => {
  const { m, read } = await setup(t)
  await read(true)
  await read(true, { active: false })
  await m.toggleBlur()
  await read(true, { active: false })
  assert.equal(m.blurSource, 'auto')
})

const FIRST = '2026-01-01T00:00:00Z'
const SECOND = '2026-01-01T00:10:00Z'
for (const restart of [false, true]) {
  test(`a warning with another since is a new one and blurs${restart ? ', also after a restart' : ''}`, async (t) => {
    const s = await setup(t)
    await s.read(true, { since: FIRST })
    await s.m.toggleBlur()
    const bot = restart ? await s.restart() : s
    await bot.read(true, { since: FIRST })
    assert.equal(bot.m.blurSource, 'off')
    assert.deepEqual(s.fake.enabled(), OFF)
    await bot.read(true, { since: SECOND })
    assert.equal(bot.m.blurSource, 'auto')
    assert.deepEqual(s.fake.enabled(), ON_A)
  })
}

for (const [name, pressed, next] of [['the reading', FIRST, undefined], ['the press', undefined, SECOND]]) {
  test(`a since missing from ${name} changes nothing`, async (t) => {
    const { m, fake, read } = await setup(t)
    await read(true, { since: pressed })
    await m.toggleBlur()
    await read(true, { since: next })
    assert.equal(m.blurSource, 'off')
    assert.deepEqual(fake.enabled(), OFF)
  })
}

test('a press off before the first reading since a restart belongs to the warning read next', async (t) => {
  const s = await setup(t)
  await s.read(true, { since: FIRST })
  const { m, read } = await s.restart()
  await m.toggleBlur()
  await read(true, { since: FIRST })
  assert.equal(m.blurSource, 'off')
  await read(true, { since: SECOND })
  assert.deepEqual(s.fake.enabled(), ON_A)
})

for (const state of ['on', 'off']) {
  test(`/obs blur state:${state} while OBS is not connected says so and changes nothing`, async (t) => {
    const { m } = await setup(t)
    const channel = new FakeChannel()
    const commands = new CommandManager({ get: () => undefined }, m, { streamListMsg: 'none' }, { statusIntervalMs: 3600_000 })
    t.after(() => commands.close())
    commands.ready(channel)
    await tick()
    m.isConnected = false
    const replies = []
    await commands.interact({
      commandName: 'obs', user: { username: 'someone' }, isButton: () => false, isStringSelectMenu: () => false,
      isCommand: () => true, isChatInputCommand: () => true, reply: async (r) => { replies.push(r) },
      options: { getSubcommand: () => 'blur', getString: () => state },
    })
    await tick()
    assert.deepEqual(replies, [{ content: 'OBS is not connected. Nothing changed.', ephemeral: true }])
    assert.deepEqual(channel.of('send').map(c => c.args[0].content).filter(Boolean), [])
    assert.equal(m.blurSource, 'auto')
  })
}

for (const source of ['off-blind', 'something-new']) {
  test(`an unknown holder (${source}) loads as automatic`, async (t) => {
    const s = await setup(t, { saved: { on: true, scene: 'Scene A', source } })
    await s.m.reconcileBlur()
    assert.equal(s.m.blurSource, 'auto')
  })
}

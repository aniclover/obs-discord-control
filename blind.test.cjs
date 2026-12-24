// #55: the bot warns operators while the watch cannot see YouTube, and leaves the blur alone.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { CoverWatcher } = require('./cover.cjs')
const { FakeObs } = require('./fake-obs.cjs')

const BLIND = '⚠️ The copyright watch cannot see YouTube. The blur stays as it is. Watch the stream for a suspension yourselves and act by hand until I say the watch is back.'
const BACK = 'The copyright watch can see YouTube again.'
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate) }

async function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'blind-test-')), 'state.json')
  const conf = { blur_state_file: stateFile, unison_cover_url: 'http://example.invalid/cover', unison_cover_token: 'test-token' }
  const app = { down: false, state: {} }
  const reads = (state) => { app.down = false; app.state = { active: true, cover: false, stale: false, ...state } }
  reads({})
  t.mock.method(global, 'fetch', async () => {
    if (app.down) throw new TypeError('fetch failed')
    return { ok: true, json: async () => ({ ...app.state }) }
  })
  const fake = new FakeObs()
  const posts = []
  const bot = {}
  const spawn = () => {
    bot.w?.stop()
    bot.m = new ObsManager({ get: k => conf[k] }, null, { client: fake, autoConnect: false })
    bot.w = new CoverWatcher({ get: k => conf[k] }, bot.m, async (text) => { posts.push(text) })
    bot.m.isConnected = true
    bot.m.programSceneName = fake.program
  }
  spawn()
  t.after(() => bot.w.stop())
  const start = async () => { bot.w.start(); await flush() }
  const run = async (secs) => {
    for (let i = 0; i < secs; i++) { t.mock.timers.tick(1000); await flush() }
  }
  const restart = async () => { spawn(); await bot.m.reconcileBlur(); await start() }
  const picture = () => JSON.stringify([fake.enabled(), fake.inputs, bot.m.muteOn])
  return { bot, app, reads, posts, run, start, restart, picture }
}

for (const [kind, blind] of [['stale', (s) => s.reads({ stale: true })], ['no answer', (s) => { s.app.down = true }]]) {
  for (const warning of [false, true]) {
    test(`blind (${kind}), warning ${warning ? 'open' : 'none'}: one post, one each 30 minutes, nothing moves, one when back`, async (t) => {
      const s = await setup(t)
      s.reads({ cover: warning })
      await s.start()
      await s.run(5)
      const before = s.picture()
      const said = s.posts.length
      blind(s)
      await s.run(110)
      assert.deepEqual(s.posts.slice(said), [BLIND])
      await s.run(1710)
      assert.equal(s.posts.length, said + 1)
      await s.run(100)
      assert.deepEqual(s.posts.slice(said), [BLIND, BLIND])
      assert.equal(s.picture(), before)
      s.reads({ cover: warning })
      await s.run(20)
      assert.deepEqual(s.posts.slice(said), [BLIND, BLIND, BACK])
      // The next blind time counts its 30 minutes from its own post.
      await s.run(400)
      blind(s)
      await s.run(1700)
      assert.equal(s.posts.length, said + 4)
    })
  }
}

test('a 60 s app restart posts nothing and changes nothing', async (t) => {
  const s = await setup(t)
  await s.start()
  const before = s.picture()
  s.app.down = true
  await s.run(60)
  s.reads({})
  await s.run(100)
  assert.deepEqual(s.posts, [])
  assert.equal(s.picture(), before)
})

test('an app that never answered since the start is blind after the waiting time', async (t) => {
  const s = await setup(t)
  s.app.down = true
  await s.start()
  await s.run(80)
  assert.deepEqual(s.posts, [])
  await s.run(20)
  assert.deepEqual(s.posts, [BLIND])
})

test('after active: false, no answer is not blind', async (t) => {
  const s = await setup(t)
  s.reads({ active: false })
  await s.run(20)
  s.app.down = true
  await s.run(4000)
  assert.deepEqual(s.posts, [])
})

test('a bot restart while blind posts nothing new and keeps the 30 minutes', async (t) => {
  const s = await setup(t)
  await s.start()
  s.app.down = true
  await s.run(120)
  for (let i = 0; i < 3; i++) await s.restart()
  await s.run(1500)
  assert.deepEqual(s.posts, [BLIND])
  await s.run(300)
  assert.deepEqual(s.posts, [BLIND, BLIND])
})

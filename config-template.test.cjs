// #15: obs-websocket-js rejects an address with no scheme, so the template must ship one.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const nconf = require('nconf')
const { ObsManager } = require('./obs.cjs')
const { FakeObs } = require('./fake-obs.cjs')

test('#15 config.yaml.template gives obs_hub_ws_address a ws:// scheme', () => {
  const text = fs.readFileSync(require.resolve('./config.yaml.template'), 'utf8')
  const line = text.split(/\r?\n/).find((l) => l.startsWith('obs_hub_ws_address:'))
  assert.ok(line, 'obs_hub_ws_address is in the template')
  assert.match(line.slice('obs_hub_ws_address:'.length).trim(), /^wss?:\/\/\S+$/)
})

test('#21 a config that still has blur_width and blur_height loads as before; the keys are ignored', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-test-'))
  const file = path.join(dir, 'config.yaml')
  fs.writeFileSync(file, `blur_width: 64\nblur_height: 36\nblur_state_file: ${path.join(dir, 'blur.json')}\n`)
  const config = new nconf.Provider().file({ file, format: require('nconf-yaml') })
  const fake = new FakeObs()
  const manager = new ObsManager(config, null, { client: fake, autoConnect: false })
  manager.isConnected = true
  manager.programSceneName = 'Scene A'
  assert.deepEqual(await manager.setBlur(true), { on: true, missing: [] })
  assert.equal(fake.count('CreateSourceFilter') + fake.count('SetSourceFilterSettings'), 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an old cover_mute_after_secs key is ignored and the template does not ship it', async (t) => {
  const text = fs.readFileSync(require.resolve('./config.yaml.template'), 'utf8')
  assert.doesNotMatch(text, /cover_mute_after_secs/)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-test-'))
  const file = path.join(dir, 'config.yaml')
  fs.writeFileSync(file, `cover_mute_after_secs: 0\nblur_state_file: ${path.join(dir, 'blur.json')}\n`)
  const config = new nconf.Provider().file({ file, format: require('nconf-yaml') })
  const fake = new FakeObs()
  const manager = new ObsManager(config, null, { client: fake, autoConnect: false })
  manager.isConnected = true
  manager.programSceneName = 'Scene A'
  await manager.setCoverState(true)
  for (let i = 0; i < 60; i++) t.mock.timers.tick(1000)
  assert.equal(manager.blurOn, true)
  assert.equal(manager.muteOn, false)
  assert.equal(fake.count('SetInputVolume'), 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

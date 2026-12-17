const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')

const SRC = (name) => ({ sourceName: name, inputKind: 'ffmpeg_source', sceneItemId: 1, sceneItemEnabled: true,
  sceneItemTransform: { boundsType: 'OBS_BOUNDS_STRETCH' } })

/** Fake OBS client: scenes with items, per-source filters, stream status, events. */
class FakeObs extends EventEmitter {
  constructor() {
    super()
    this.scenes = {
      'RTMP All': [SRC('RTMP 1'), SRC('RTMP 2'), SRC('REC 1')],
      'Scene A': [SRC('RTMP 1'), { sourceName: 'Header', inputKind: 'image_source', sceneItemEnabled: true }],
      'Scene B': [SRC('RTMP 2')],
    }
    this.program = 'Scene A'
    this.streaming = false
    this.filters = { 'RTMP 1': { Blur: false }, 'RTMP 2': { Blur: false }, 'REC 1': { Blur: false } }
    this.log = []
    this.delayMs = 0
    this.failIf = null // (req, data) => true makes that call throw a non-"missing" OBS error
  }
  async call(req, data = {}) {
    this.log.push([req, data])
    if (this.delayMs) await new Promise(r => setTimeout(r, this.delayMs))
    if (this.failIf && this.failIf(req, data)) {
      throw Object.assign(new Error('500 request failed'), { code: 500 })
    }
    switch (req) {
      case 'GetSceneItemList': return { sceneItems: this.scenes[data.sceneName] }
      case 'GetSceneList': return { scenes: Object.keys(this.scenes).map(sceneName => ({ sceneName })) }
      case 'GetCurrentProgramScene': return { currentProgramSceneName: this.program }
      case 'GetStreamStatus': return { outputActive: this.streaming }
      case 'GetSourceFilterList':
        return { filters: Object.keys(this.filters[data.sourceName] || {}).map(filterName => ({ filterName })) }
      case 'CreateSourceFilter':
        this.filters[data.sourceName] ??= {}
        this.filters[data.sourceName][data.filterName] = true
        return {}
      case 'SetSourceFilterEnabled': {
        const f = this.filters[data.sourceName]
        if (!f || !(data.filterName in f)) throw Object.assign(new Error('600 filter not found'), { code: 600 })
        f[data.filterName] = data.filterEnabled
        return {}
      }
      default: return {}
    }
  }
  count(req) { return this.log.filter(([r]) => r === req).length }
  enabled() { return Object.fromEntries(Object.entries(this.filters).map(([k, v]) => [k, v.Blur])) }
}

function setup(cfg = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blur-test-'))
  const stateFile = path.join(dir, 'state.json')
  const conf = { blur_state_file: stateFile, ...cfg }
  const fake = new FakeObs()
  const m = new ObsManager({ get: k => conf[k] }, null, { client: fake, autoConnect: false })
  m.isConnected = true
  m.programSceneName = 'Scene A'
  return { m, fake, stateFile }
}

test('setBlur(true) enables the filter only on the program scene media sources', async () => {
  const { m, fake } = setup()
  const r = await m.setBlur(true)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false })
  assert.equal(m.blurOn, true)
  assert.deepEqual(r.missing, [])
})

test('setBlur(false) disables the filter on all sources', async () => {
  const { m, fake } = setup()
  fake.filters['RTMP 2'].Blur = true
  await m.setBlur(true)
  await m.setBlur(false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
  assert.equal(m.blurOn, false)
})

test('two presses while a switch is in flight give one switch', async () => {
  const { m, fake } = setup()
  fake.delayMs = 5
  await Promise.all([m.toggleBlur(), m.toggleBlur()])
  assert.equal(fake.count('SetSourceFilterEnabled'), 3) // one pass over 3 sources
  assert.equal(m.blurOn, true)
})

test('source list is read at each call; a source added mid-show is switched', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  fake.scenes['RTMP All'].push(SRC('RTMP 3'))
  fake.filters['RTMP 3'] = { Blur: true }
  await m.setBlur(false)
  assert.equal(fake.filters['RTMP 3'].Blur, false)
})

test('a source without the filter is named, not skipped silently', async () => {
  const { m, fake } = setup()
  delete fake.filters['REC 1']
  const r = await m.setBlur(true)
  assert.deepEqual(r.missing, ['REC 1'])
  assert.equal(fake.filters['RTMP 1'].Blur, true)
})

test('transition to another scene ends manual blur only after the transition-ended event', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  // transition in progress: program scene event may fire, but no blur change yet
  fake.program = 'Scene B'
  m.programSceneName = 'Scene B'
  assert.equal(m.blurOn, true)
  assert.equal(fake.enabled()['RTMP 1'], true)
  fake.emit('SceneTransitionEnded', { transitionName: 'Fade' })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('transition ending on the same scene keeps blur', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  fake.emit('SceneTransitionEnded', { transitionName: 'Fade' })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(m.blurOn, true)
})

test('blur_setup twice creates each filter once', async () => {
  const { m, fake } = setup()
  fake.filters = {}
  const first = await m.blurSetup()
  const second = await m.blurSetup()
  assert.deepEqual(first.created.sort(), ['REC 1', 'RTMP 1', 'RTMP 2'])
  assert.deepEqual(second.created, [])
  assert.equal(fake.count('CreateSourceFilter'), 3)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('blur_setup uses the configured resolution and reports items without a bounding box', async () => {
  const { m, fake } = setup({ blur_width: 64, blur_height: 36 })
  fake.filters = {}
  fake.scenes['Scene B'] = [{ ...SRC('RTMP 2'), sceneItemTransform: { boundsType: 'OBS_BOUNDS_NONE' } }]
  const r = await m.blurSetup()
  const create = fake.log.find(([q]) => q === 'CreateSourceFilter')[1]
  assert.equal(create.filterKind, 'scale_filter')
  assert.equal(create.filterSettings.resolution, '64x36')
  assert.deepEqual(r.noBounds, [{ scene: 'Scene B', source: 'RTMP 2' }])
})

test('blur_setup refuses while the stream is active and changes nothing', async () => {
  const { m, fake } = setup()
  fake.streaming = true
  fake.filters = {}
  const r = await m.blurSetup()
  assert.ok(r.refused)
  assert.equal(fake.count('CreateSourceFilter'), 0)
})

test('state file: saved on for the current scene is restored; otherwise everything is turned off', async () => {
  const a = setup()
  await a.m.setBlur(true)
  const saved = JSON.parse(fs.readFileSync(a.stateFile, 'utf8'))
  assert.deepEqual(saved, { on: true, scene: 'Scene A' })

  // restart with saved on, same scene -> on
  const b = setup()
  fs.writeFileSync(b.stateFile, JSON.stringify(saved))
  b.fake.filters['RTMP 2'].Blur = true // stray filter from a crash
  await b.m.setBlur(false) // sanity: manual path works
  fs.writeFileSync(b.stateFile, JSON.stringify(saved))
  await b.m.reconcileBlur()
  assert.deepEqual(b.fake.enabled(), { 'RTMP 1': true, 'RTMP 2': false, 'REC 1': false })

  // saved on for another scene -> off
  const c = setup()
  fs.writeFileSync(c.stateFile, JSON.stringify({ on: true, scene: 'Scene B' }))
  c.fake.filters['RTMP 2'].Blur = true
  await c.m.reconcileBlur()
  assert.deepEqual(c.fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('two presses while an OFF switch is in flight give one switch (stay off)', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  fake.delayMs = 5
  const before = fake.count('SetSourceFilterEnabled')
  // second press lands mid-switch, after the source list came back
  const second = new Promise(r => setTimeout(r, 7)).then(() => m.toggleBlur())
  await Promise.all([m.toggleBlur(), second])
  assert.equal(fake.count('SetSourceFilterEnabled') - before, 3) // one pass over 3 sources
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('a press after an ON switch completes toggles back off', async () => {
  const { m, fake } = setup()
  await m.toggleBlur()
  await m.toggleBlur()
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('OFF with a failing source list rejects, stays on, and can be retried', async () => {
  const { m, fake, stateFile } = setup()
  await m.setBlur(true)
  fake.failIf = (req, d) => req === 'GetSceneItemList' && d.sceneName === 'RTMP All'
  await assert.rejects(m.setBlur(false))
  assert.equal(m.blurOn, true)
  assert.equal(fake.enabled()['RTMP 1'], true)
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).on, true)
  fake.failIf = null
  await m.toggleBlur()
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
})

test('transition-ended with a failing source list does not claim blur is off', async () => {
  const { m, fake } = setup()
  await m.setBlur(true)
  fake.program = 'Scene B'
  fake.failIf = (req, d) => req === 'GetSceneItemList' && d.sceneName === 'RTMP All'
  fake.emit('SceneTransitionEnded', {})
  await new Promise(r => setTimeout(r, 20))
  assert.equal(m.blurOn, true)
  assert.equal(fake.enabled()['RTMP 1'], true)
})

test('ON failing part-way rolls back: nothing left enabled, not reported on', async () => {
  const { m, fake, stateFile } = setup()
  fake.scenes['Scene A'].push(SRC('RTMP 2'), SRC('REC 1'))
  fake.failIf = (req, d) => req === 'SetSourceFilterEnabled' && d.sourceName === 'REC 1' && d.filterEnabled
  await assert.rejects(m.setBlur(true))
  fake.failIf = null
  assert.equal(m.blurOn, false)
  assert.deepEqual(fake.enabled(), { 'RTMP 1': false, 'RTMP 2': false, 'REC 1': false })
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).on, false)
})

test('reconcile on connect with a failing source list rejects instead of reporting off', async () => {
  const { m, fake } = setup()
  fake.filters['RTMP 1'].Blur = true
  fake.failIf = (req, d) => req === 'GetSceneItemList' && d.sceneName === 'RTMP All'
  await assert.rejects(m.reconcileBlur())
  assert.equal(fake.enabled()['RTMP 1'], true)
})

test('two presses while an ON switch is in flight (second lands mid-switch) give one switch', async () => {
  const { m, fake } = setup()
  fake.delayMs = 5
  const second = new Promise(r => setTimeout(r, 7)).then(() => m.toggleBlur())
  await Promise.all([m.toggleBlur(), second])
  assert.equal(fake.count('SetSourceFilterEnabled'), 3)
  assert.equal(m.blurOn, true)
})

#!/usr/bin/env node
// Hub check for #9 (copyright cover): the real CoverWatcher and ObsManager against a real OBS, polling the fake
// cover endpoint (fake-cover.cjs) served by this process. Needs the hub, so it is not a CI test.
// Environment: README.md.
//
// It reuses hub-check-blur.cjs for the picture measure and the restore. It never starts a stream or recording,
// never talks to Discord or the real endpoint, and reads no config.yaml.
'use strict'

const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ObsManager } = require('./obs.cjs')
const { CoverWatcher } = require('./cover.cjs')
const { FakeCover } = require('./fake-cover.cjs')
const {
  snapshotFilters, restoreState, listMediaSources, enabledBlurSources, currentScenes, measureScene, measureUntil,
  main, envNumber, BLUR_RATIO, RESTORE_TOLERANCE
} = require('./hub-check-blur.cjs')

const RTMP_ALL_SCENE = 'RTMP All'
const SWITCH_DEADLINE_MS = 15000 // #9: the cover switches within 15 s
const MIN_SHARPNESS = 1

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() >= deadline) return false
    await sleep(100)
  }
}

async function snapshotAudio(client, sources) {
  const out = []
  for (const inputName of sources) {
    const { inputVolumeDb } = await client.call('GetInputVolume', { inputName })
    const { inputMuted } = await client.call('GetInputMute', { inputName })
    out.push([inputName, inputVolumeDb, inputMuted])
  }
  return out
}

// client: a connected obs-websocket client (or a fake). Returns { checks: [{name, ok, detail}], passed }.
async function runCheck(client, { env = process.env, log = console.log } = {}) {
  const checks = []
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok, detail })
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
    return ok
  }
  const pollSecs = envNumber(env.HUB_CHECK_POLL_SECS, 5)
  const shotDir = env.HUB_CHECK_SHOT_DIR

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-check-cover-'))
  const endpoint = new FakeCover(crypto.randomUUID())
  const posts = []
  let manager = null, watcher = null, recorded = null
  let sources = [], reportedCreated = []
  try {
    const stream = await client.call('GetStreamStatus')
    const record = await client.call('GetRecordStatus')
    if (!check('not streaming or recording', !stream.outputActive && !record.outputActive,
      `stream ${stream.outputActive ? 'active' : 'off'}, recording ${record.outputActive ? 'active' : 'off'}`)) return

    const config = {
      blur_state_file: path.join(dir, 'blur-state.json'), tt_transition_direction: 'none', transition_advance_enabled: false,
      unison_cover_url: await endpoint.listen(), unison_cover_token: endpoint.token, cover_poll_secs: pollSecs
    }
    const nconf = { get: (key) => config[key] }

    const scenes = await currentScenes(client)
    sources = await listMediaSources(client, RTMP_ALL_SCENE)
    const inScene = async (scene) => {
      const media = new Set(await listMediaSources(client, scene))
      return sources.filter((s) => media.has(s)).sort()
    }
    const expectedA = await inScene(scenes.program)
    // A second scene showing other sources, to see the blur follow the program.
    let sceneB = null, expectedB = []
    const names = env.HUB_CHECK_SECOND_SCENE
      ? [env.HUB_CHECK_SECOND_SCENE]
      : [scenes.preview, ...(await client.call('GetSceneList')).scenes.map((s) => s.sceneName)]
    for (const name of names) {
      if (!name || name === scenes.program || name === RTMP_ALL_SCENE || /^DSK\b/i.test(name)) continue
      const list = await inScene(name)
      if (list.length > 0 && !same(list, expectedA)) { sceneB = name; expectedB = list; break }
    }
    recorded = { scenes, filters: await snapshotFilters(client, sources) }
    const audio = await snapshotAudio(client, sources)
    const startSharpness = await measureScene(client, scenes.program)
    if (!check('recorded scenes, filters, audio and starting picture',
      expectedA.length > 0 && sceneB !== null && startSharpness >= MIN_SHARPNESS,
      `program "${scenes.program}", second scene "${sceneB}", ${sources.length} sources under "${RTMP_ALL_SCENE}", ` +
      `sharpness ${startSharpness.toFixed(2)}` +
      (sceneB === null ? ' (set HUB_CHECK_SECOND_SCENE to a scene with other RTMP sources)' : '') +
      (startSharpness < MIN_SHARPNESS ? ' (put a clip with detail in program)' : ''))) return

    const shot = async (file) => {
      if (!shotDir) return
      const { imageData } = await client.call('GetSourceScreenshot', { sourceName: scenes.program, imageFormat: 'png', imageWidth: 960, imageHeight: 540 })
      fs.writeFileSync(path.join(shotDir, file), Buffer.from(imageData.split(',')[1], 'base64'))
    }

    manager = new ObsManager(nconf, null, { client, autoConnect: false })
    manager.isConnected = true
    manager.programSceneName = scenes.program

    const setup = await manager.blurSetup()
    reportedCreated = setup.created ?? []
    const afterSetup = await snapshotFilters(client, sources)
    const missing = sources.filter((s) => !afterSetup.get(s).has('Blur'))
    if (!check('every source has the Blur filter', !setup.refused && missing.length === 0,
      setup.refused ?? `created on ${reportedCreated.length}, missing on ${missing.length}`)) return
    // Start from all off, whatever was recorded.
    await manager.setBlur(false, 'auto')
    await shot('cover-off.png')

    const blurred = async () => enabledBlurSources(await snapshotFilters(client, sources))
    const reaches = (expected, timeoutMs) => waitFor(async () => same(await blurred(), expected), timeoutMs)
    const audioSame = async () => same(await snapshotAudio(client, sources), audio)
    const programIs = async (name) => (await currentScenes(client)).program === name
    // Waits until the watcher has had two more answers (or failures), then lets the second one apply.
    const twoPolls = async () => {
      const n = endpoint.requests.length
      const polled = await waitFor(() => endpoint.requests.length >= n + 2, SWITCH_DEADLINE_MS + pollSecs * 1000)
      await sleep(500)
      return polled
    }
    const count = (re) => posts.filter((p) => re.test(p)).length

    endpoint.set({ cover: true })
    watcher = new CoverWatcher(nconf, manager, async (text) => { posts.push(text); log(`      post: ${text}`) })
    let t0 = Date.now()
    watcher.start()
    let ok = await reaches(expectedA, SWITCH_DEADLINE_MS)
    check('cover: true blurs the program sources within 15 s', ok, `${Date.now() - t0} ms, enabled [${(await blurred()).join(', ')}]`)
    const soft = await measureUntil(client, scenes.program, (v) => v <= startSharpness * BLUR_RATIO, Date.now() + 2000)
    await shot('cover-on.png')
    check('program picture is clearly less sharp', soft <= startSharpness * BLUR_RATIO,
      `${startSharpness.toFixed(2)} -> ${soft.toFixed(2)} (needs <= ${(startSharpness * BLUR_RATIO).toFixed(2)})`)
    check('program scene and audio unchanged by the cover', await programIs(scenes.program) && await audioSame())

    endpoint.down = true
    ok = await twoPolls()
    check('endpoint unreachable: blur holds, one post', ok && same(await blurred(), expectedA) && count(/unreachable/) === 1,
      `${count(/unreachable/)} post(s)`)
    endpoint.down = false
    endpoint.set({ cover: false, stale: true })
    ok = await twoPolls()
    check('stale answer: blur holds, one post', ok && same(await blurred(), expectedA) && count(/stale/) === 1,
      `${count(/stale/)} post(s)`)
    endpoint.set({ cover: true, stale: false })
    await twoPolls()

    await manager.setBlur(false)
    ok = await twoPolls()
    check('a manual off holds while the endpoint says cover', ok && same(await blurred(), []))
    await manager.releaseBlurHold()
    check('auto applies the endpoint state again', await reaches(expectedA, SWITCH_DEADLINE_MS))

    t0 = Date.now()
    await client.call('SetCurrentProgramScene', { sceneName: sceneB })
    ok = await reaches(expectedB, SWITCH_DEADLINE_MS)
    check('blur follows the program to the second scene', ok, `${Date.now() - t0} ms, enabled [${(await blurred()).join(', ')}]`)
    await manager.setBlur(false)
    await client.call('SetCurrentProgramScene', { sceneName: scenes.program })
    check('a manual off is released at the next scene', await reaches(expectedA, SWITCH_DEADLINE_MS))

    endpoint.set({ cover: false })
    t0 = Date.now()
    ok = await reaches([], SWITCH_DEADLINE_MS)
    const off = Date.now() - t0
    check('cover: false switches blur off within 15 s, scene and audio unchanged',
      ok && await programIs(scenes.program) && await audioSame(), `${off} ms`)
    const within = (v) => Math.abs(v - startSharpness) <= startSharpness * RESTORE_TOLERANCE
    const sharp = await measureUntil(client, scenes.program, within, Date.now() + 2000)
    check('program picture sharpness restored', within(sharp), `${startSharpness.toFixed(2)} -> ${sharp.toFixed(2)}`)
  } catch (err) {
    check('check ran without an exception', false, err?.message ?? String(err))
  } finally {
    watcher?.stop()
    try {
      // Waits for a switch still in flight, and leaves nothing that would blur again on the restoring scene change.
      if (watcher) { await manager.setCoverState(false); await manager.setBlur(false) }
    } catch (err) {
      log(`      cover off before restore failed: ${err?.message ?? err}`)
    }
    try {
      for (const s of await restoreState(client, { recorded, sources, reportedCreated })) check(s.name, s.ok, s.detail)
    } catch (err) {
      check('restore ran without an exception', false, err?.message ?? String(err))
    }
    await endpoint.close()
    fs.rmSync(dir, { recursive: true, force: true })
    const failed = checks.filter((c) => !c.ok).length
    log(`RESULT: ${failed === 0 ? 'PASS' : 'FAIL'} (${checks.length - failed}/${checks.length} steps)`)
    return { checks, passed: failed === 0 }
  }
}

module.exports = { runCheck }

if (require.main === module) {
  main(runCheck)
}

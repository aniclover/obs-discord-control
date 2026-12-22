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
const { addBlurFilters } = require('./hub-check-filters.cjs')
const {
  snapshotFilters, restoreState, listMediaSources, enabledBlurSources, currentScenes, measureScene, measureUntil,
  boundsProblems, blurChainProblems, main, envNumber, BLUR_RATIO, RESTORE_TOLERANCE, COVERAGE_TOLERANCE
} = require('./hub-check-blur.cjs')

const RTMP_ALL_SCENE = 'RTMP All'
const SWITCH_DEADLINE_MS = 15000 // #9: the cover switches within 15 s
const MIN_SHARPNESS = 1

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

class Interrupted extends Error {
  constructor() { super('interrupted') }
}

async function waitFor(predicate, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (signal?.aborted) throw new Interrupted()
    if (await predicate()) return true
    if (Date.now() >= deadline) return false
    await sleep(100)
  }
}

// Everything that writes to OBS before the restore goes through this: after close() (or an interruption) nothing
// new is sent, and close() resolves only when what was already sent has been answered. The bot's ObsManager
// gets botClient, so its listeners can be detached without disconnecting the shared client.
function gate(client, signal) {
  const inFlight = new Set()
  const listeners = []
  let closed = false
  const send = (request, data) => {
    if (closed || signal?.aborted) return Promise.reject(new Interrupted())
    const call = client.call(request, data)
    inFlight.add(call)
    const done = () => inFlight.delete(call)
    call.then(done, done)
    return call
  }
  const on = (event, listener) => {
    const safe = (data) => Promise.resolve(listener(data)).catch((err) => console.log(`${event} handler: ${err?.message ?? err}`))
    listeners.push([event, safe])
    client.on(event, safe)
  }
  const close = async () => {
    closed = true
    for (const [event, listener] of listeners) client.off(event, listener)
    await Promise.allSettled([...inFlight])
  }
  return { send, on, close, botClient: { call: send, on, disconnect() {} } }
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
// signal: aborting it stops the check, which then restores like after any other end.
async function runCheck(client, { env = process.env, log = console.log, signal, deadlineMs = SWITCH_DEADLINE_MS } = {}) {
  const checks = []
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok, detail })
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
    return ok
  }
  const pollSecs = envNumber(env.HUB_CHECK_POLL_SECS, 5)
  const shotDir = env.HUB_CHECK_SHOT_DIR

  const bot = gate(client, signal)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-check-cover-'))
  const endpoint = new FakeCover(crypto.randomUUID())
  const posts = []
  let manager = null, watcher = null, recorded = null
  let sources = [], createdFilters = []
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

    if (signal?.aborted) throw new Interrupted()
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
    const start = await measureScene(client, scenes.program)
    if (!check('recorded scenes, filters, audio and starting picture',
      scenes.preview !== null && expectedA.length > 0 && sceneB !== null && start.sharpness >= MIN_SHARPNESS,
      `program "${scenes.program}", second scene "${sceneB}", ${sources.length} sources under "${RTMP_ALL_SCENE}", ` +
      `sharpness ${start.sharpness.toFixed(2)}, covered ${(start.coverage * 100).toFixed(1)}%` +
      (scenes.preview === null ? ' (turn Studio Mode on)' : '') +
      (sceneB === null ? ' (set HUB_CHECK_SECOND_SCENE to a scene with other RTMP sources)' : '') +
      (start.sharpness < MIN_SHARPNESS ? ' (put a clip with detail in program)' : ''))) return
    const noBounds = await boundsProblems(client, sources)
    if (!check('every RTMP All scene item has a bounding box', noBounds.length === 0,
      noBounds.length ? noBounds.join(', ') : `${sources.length} sources in every scene`)) return

    const shot = async (file) => {
      if (!shotDir) return
      const { imageData } = await client.call('GetSourceScreenshot', { sourceName: scenes.program, imageFormat: 'png', imageWidth: 960, imageHeight: 540 })
      fs.writeFileSync(path.join(shotDir, file), Buffer.from(imageData.split(',')[1], 'base64'))
    }

    manager = new ObsManager(nconf, null, { client: bot.botClient, autoConnect: false })
    manager.isConnected = true
    manager.programSceneName = scenes.program

    const setup = await addBlurFilters(bot.botClient, sources, { created: createdFilters })
    const afterSetup = await snapshotFilters(client, sources)
    const missing = sources.filter((s) => !afterSetup.get(s).has('Blur'))
    if (!check('every source has the Blur filter', !setup.refused && missing.length === 0,
      setup.refused ?? `created ${createdFilters.length} filters, missing on ${missing.length}`)) return
    const chainProblems = await blurChainProblems(client, sources)
    if (!check('an enabled filter follows Blur on every source', chainProblems.length === 0,
      chainProblems.length ? chainProblems.join(', ') : `${sources.length} sources`)) return
    // Start from all off, whatever was recorded.
    await manager.setBlur(false, 'auto')
    await shot('cover-off.png')

    const blurred = async () => enabledBlurSources(await snapshotFilters(client, sources))
    const reaches = (expected) => waitFor(async () => same(await blurred(), expected), deadlineMs, signal)
    const audioSame = async () => same(await snapshotAudio(client, sources), audio)
    const programIs = async (name) => (await currentScenes(client)).program === name
    // Waits until the watcher has had two more answers (or failures), then lets the second one apply.
    const twoPolls = async () => {
      const n = endpoint.requests.length
      const polled = await waitFor(() => endpoint.requests.length >= n + 2, deadlineMs + pollSecs * 1000, signal)
      await sleep(500)
      return polled
    }
    const count = (re) => posts.filter((p) => re.test(p)).length

    const startWatcher = () => {
      const w = new CoverWatcher(nconf, manager, async (text) => { posts.push(text); log(`      post: ${text}`) })
      w.start()
      return w
    }
    endpoint.set({ cover: true })
    let t0 = Date.now()
    watcher = startWatcher()
    let ok = await reaches(expectedA)
    check('cover: true blurs the program sources within 15 s', ok, `${Date.now() - t0} ms, enabled [${(await blurred()).join(', ')}]`)
    const covers = (now, before) => Math.abs(now - before) <= before * COVERAGE_TOLERANCE
    const soft = await measureUntil(client, scenes.program,
      (m) => m.sharpness <= start.sharpness * BLUR_RATIO && covers(m.coverage, start.coverage), Date.now() + 2000)
    await shot('cover-on.png')
    check('program picture is clearly less sharp', soft.sharpness <= start.sharpness * BLUR_RATIO,
      `${start.sharpness.toFixed(2)} -> ${soft.sharpness.toFixed(2)} (needs <= ${(start.sharpness * BLUR_RATIO).toFixed(2)})`)
    check('program picture still fills the frame', covers(soft.coverage, start.coverage),
      `covered ${(start.coverage * 100).toFixed(1)}% -> ${(soft.coverage * 100).toFixed(1)}% (tolerance ${(COVERAGE_TOLERANCE * 100).toFixed(0)}%)`)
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
    check('auto applies the endpoint state again', await reaches(expectedA))

    // Scene steps: the watcher is stopped, so only the bot's reaction to the transition can move the blur.
    watcher.stop()
    await sleep(500) // lets an answer already on its way finish
    let ended = 0
    bot.on('SceneTransitionEnded', () => { ended++ })
    // One scene change, the way the bot's transition does it: preview, then the Studio Mode transition.
    const sceneStep = async (name, scene, before, after) => {
      const was = await blurred()
      const from = (await currentScenes(client)).program
      const endedBefore = ended
      const start = Date.now()
      await bot.send('SetCurrentPreviewScene', { sceneName: scene })
      await bot.send('TriggerStudioModeTransition')
      const changed = from !== scene && await waitFor(() => programIs(scene), deadlineMs, signal)
      const followed = changed && same(was, before) && await reaches(after)
      const ms = Date.now() - start
      // The event can trail the filters by a moment; it is reported, and the blur is what passes or fails.
      await waitFor(() => ended > endedBefore, followed ? 1000 : 0, signal)
      check(name, followed && ended > endedBefore,
        `${ms} ms, program "${from}" -> "${(await currentScenes(client)).program}", blur [${was.join(', ')}] -> ` +
        `[${(await blurred()).join(', ')}], expected [${before.join(', ')}] -> [${after.join(', ')}]` +
        (ended > endedBefore ? '' : ', no SceneTransitionEnded from OBS'))
    }
    await sceneStep('blur follows the program to the second scene', sceneB, expectedA, expectedB)
    await manager.setBlur(false)
    await sceneStep('a manual off is released at the next scene', scenes.program, [], expectedA)

    watcher = startWatcher()
    await twoPolls()
    const beforeOff = await blurred()
    endpoint.set({ cover: false })
    t0 = Date.now()
    ok = same(beforeOff, expectedA) && await reaches([])
    const off = Date.now() - t0
    check('cover: false switches blur off within 15 s, scene and audio unchanged',
      ok && await programIs(scenes.program) && await audioSame(), `${off} ms, blur before [${beforeOff.join(', ')}]`)
    const within = (v) => Math.abs(v - start.sharpness) <= start.sharpness * RESTORE_TOLERANCE
    const sharp = await measureUntil(client, scenes.program, (m) => within(m.sharpness), Date.now() + 2000)
    check('program picture sharpness restored', within(sharp.sharpness),
      `${start.sharpness.toFixed(2)} -> ${sharp.sharpness.toFixed(2)}`)
  } catch (err) {
    // An interruption can surface as any error from a wait or call it cut short.
    check('check ran without an exception', false, signal?.aborted ? 'interrupted' : err?.message ?? String(err))
  } finally {
    // The one restore path: normal end, failure and interruption. Stop the poll and detach the bot first,
    // then put the scenes back, then the filters.
    try {
      watcher?.stop()
      await bot.close()
      for (const part of [{ scenes: recorded?.scenes }, { filters: recorded?.filters }]) {
        for (const s of await restoreState(client, { recorded: part, sources, created: createdFilters })) check(s.name, s.ok, s.detail)
      }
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
  // Ctrl-C and SIGTERM stop the check, which restores OBS and exits 1. Further signals do not cut the restore short.
  const interrupt = new AbortController()
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      console.log(`      ${sig}: stopping and restoring OBS, please wait`)
      interrupt.abort()
    })
  }
  main((client) => runCheck(client, { signal: interrupt.signal }))
}

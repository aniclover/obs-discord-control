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
  snapshotFilters, listMediaSources, enabledBlurSources, currentScenes, measureScene, measureUntil,
  boundsProblems, blurChainProblems, detailKept, main, BLUR_RATIO, RESTORE_TOLERANCE, DETAIL_KEEP
} = require('./hub-check-blur.cjs')
const {
  RTMP_ALL_SCENE, snapshotSceneItems, snapshotAudio, gate, waitFor, restoreAfterRun, failDetail, envNumber
} = require('./hub-check-restore.cjs')
const SWITCH_DEADLINE_MS = 15000 // #9: the cover switches within 15 s
const NO_MUTE_WAIT_MS = 21000 // longer than the old 20 s mute wait
const AFTER_TRANSITION_MS = 1000 // the bot switches when the transition ends: watch it this long after that
const MIN_SHARPNESS = 1

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// client: a connected obs-websocket client (or a fake). Returns { checks: [{name, ok, detail}], passed }.
// signal: aborting it stops the check, which then restores like after any other end.
async function runCheck(client, { env = process.env, log = console.log, signal, deadlineMs = SWITCH_DEADLINE_MS } = {}) {
  const checks = []
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok, detail })
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
    return ok
  }
  const pollSecs = envNumber(env.HUB_CHECK_POLL_SECS, 2)
  const waitNoMuteMs = envNumber(env.HUB_CHECK_NO_MUTE_WAIT_MS, NO_MUTE_WAIT_MS)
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
      unison_cover_url: await endpoint.listen(), unison_cover_token: endpoint.token, cover_poll_secs: pollSecs,
      cover_outage_notice_secs: pollSecs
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
    const programOrder = await listMediaSources(client, scenes.program)
    const programSource = programOrder[0]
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
    const audio = await snapshotAudio(client, sources)
    recorded = {
      scenes,
      filters: await snapshotFilters(client, sources),
      sceneItems: await snapshotSceneItems(client, RTMP_ALL_SCENE),
      audio,
    }
    const recordedProgram = audio.find((a) => a.inputName === programSource)
    const programAudible = !!recordedProgram && recordedProgram.volumeMul !== 0 && recordedProgram.volumeDb > -100
    const start = await measureScene(client, scenes.program)
    if (!check('recorded scenes, filters, audio and starting picture',
      scenes.preview !== null && expectedA.length > 0 && sceneB !== null && programSource && programAudible && start.sharpness >= MIN_SHARPNESS,
      `program "${scenes.program}", second scene "${sceneB}", ${sources.length} sources under "${RTMP_ALL_SCENE}", ` +
      `sharpness ${start.sharpness.toFixed(2)}` +
      (scenes.preview === null ? ' (turn Studio Mode on)' : '') +
      (sceneB === null ? ' (set HUB_CHECK_SECOND_SCENE to a scene with other RTMP sources)' : '') +
      (programSource && programAudible ? '' : ' (make the program source audible)') +
      (start.sharpness < MIN_SHARPNESS ? ' (put a clip with detail in program)' : ''))) return
    const bounds = await boundsProblems(client, sources)
    for (const entry of bounds.notChecked) log(`NOTE  not checked: ${entry}`)
    for (const entry of bounds.warnings) log(`NOTE  look at this one: ${entry}`)
    if (!check('scene items of RTMP All sources have the right box', bounds.failed.length === 0,
      bounds.failed.length ? bounds.failed.join(', ') : `${sources.length} sources in every scene`)) return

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
    const programFader = () => client.call('GetInputVolume', { inputName: programSource })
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
    const soft = await measureUntil(client, scenes.program,
      (m) => m.sharpness <= start.sharpness * BLUR_RATIO && detailKept(m.tiles, start.tiles).ratio >= DETAIL_KEEP,
      Date.now() + 2000)
    await shot('cover-on.png')
    check('program picture is clearly less sharp', soft.sharpness <= start.sharpness * BLUR_RATIO,
      `${start.sharpness.toFixed(2)} -> ${soft.sharpness.toFixed(2)} (needs <= ${(start.sharpness * BLUR_RATIO).toFixed(2)})`)
    const kept = detailKept(soft.tiles, start.tiles)
    check('program picture still fills the frame', kept.ratio >= DETAIL_KEEP,
      `detail tiles kept ${kept.kept}/${kept.total} (needs >= ${(DETAIL_KEEP * 100).toFixed(0)}%)`)
    check('program scene and audio unchanged by the cover', await programIs(scenes.program) && await audioSame())

    const moved = await waitFor(async () => manager.muteOn || !(await audioSame()), waitNoMuteMs, signal)
    const faderAfterWait = await programFader()
    const audioAfterWait = await snapshotAudio(client, sources)
    check(`cover: true does not mute or move a fader for ${waitNoMuteMs} ms`,
      !moved && !manager.muteOn && faderAfterWait.inputVolumeMul !== 0 &&
        Math.abs(faderAfterWait.inputVolumeDb - recordedProgram.volumeDb) <= 0.05 &&
        same(audioAfterWait, audio),
      `mute ${manager.muteOn ? 'on' : 'off'}, fader ${faderAfterWait.inputVolumeDb} dB (expected ${recordedProgram.volumeDb} dB), audio ${same(audioAfterWait, audio) ? 'unchanged' : 'changed'}${moved ? ', moved during the wait' : ''}`)

    endpoint.down = true
    ok = await twoPolls()
    let faderHeld = !manager.muteOn && same(await snapshotAudio(client, sources), audio)
    check('endpoint unreachable: blur holds, no fader moves, one not-working post',
      ok && same(await blurred(), expectedA) && faderHeld && count(/cannot see/) === 1,
      `${count(/cannot see/)} post(s), blur [${(await blurred()).join(', ')}], fader ${(await programFader()).inputVolumeDb} dB`)
    endpoint.down = false
    endpoint.set({ cover: true, stale: false })
    await twoPolls() // a fresh answer says it is working again
    endpoint.set({ cover: false, stale: true })
    ok = await twoPolls()
    faderHeld = !manager.muteOn && same(await snapshotAudio(client, sources), audio)
    check('stale answer: blur holds, no fader moves, one more not-working post',
      ok && same(await blurred(), expectedA) && faderHeld && count(/cannot see/) === 2,
      `${count(/cannot see/)} post(s), blur [${(await blurred()).join(', ')}], fader ${(await programFader()).inputVolumeDb} dB`)
    endpoint.set({ cover: true, stale: false })
    await twoPolls()

    // The button (manager.setBlur) never switches the automatic blur off; /obs blur (source 'command') does.
    const holds = async (expected, holder) => (await twoPolls()) && same(await blurred(), expected) && manager.blurSource === holder
    const detail = async () => `holder ${manager.blurSource}, blur [${(await blurred()).join(', ')}]`
    await manager.setBlur(false)
    check('button off during a warning holds for this warning', await holds([], 'off'), await detail())
    endpoint.set({ cover: false })
    check('the clear reading ends it', await holds([], 'auto'), await detail())
    await manager.setBlur(true)
    const pressedOn = await reaches(expectedA)
    await manager.setBlur(false)
    check('button on and off with no warning leaves blur automatic',
      pressedOn && await reaches([]) && manager.blurSource === 'auto', await detail())
    endpoint.set({ cover: true })
    check('the next warning blurs without a scene change', await reaches(expectedA) && await programIs(scenes.program), await detail())
    await manager.setBlur(true, 'command')
    endpoint.set({ cover: false })
    check('/obs blur state:on holds through a clear reading', await holds(expectedA, 'command-on'), await detail())
    await manager.releaseBlurHold()
    check('state:auto applies the clear reading', await reaches([]) && manager.blurSource === 'auto', await detail())
    endpoint.set({ cover: true })
    check('the warning after it blurs again', await reaches(expectedA), await detail())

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
      // The bot decides when the transition ends, seconds after the program has changed for a Stinger. A blur that
      // is as expected before then proves nothing.
      const over = changed && await waitFor(() => ended > endedBefore, Math.max(0, start + deadlineMs - Date.now()), signal)
      // A blur that is to hold has no time to come right; one that is to change has the deadline.
      const reached = changed && same(was, before) && (same(before, after) ? same(await blurred(), after) : await reaches(after))
      const ms = Date.now() - start
      const followed = over && reached && !await waitFor(async () => !same(await blurred(), after), AFTER_TRANSITION_MS, signal)
      check(name, followed,
        `${ms} ms, program "${from}" -> "${(await currentScenes(client)).program}", blur [${was.join(', ')}] -> ` +
        `[${(await blurred()).join(', ')}], expected [${before.join(', ')}] -> [${after.join(', ')}]` +
        (ended > endedBefore ? '' : ', no SceneTransitionEnded from OBS'))
    }
    await sceneStep('blur follows the program to the second scene', sceneB, expectedA, expectedB)
    await manager.setBlur(false, 'command')
    await sceneStep('/obs blur state:off holds across a scene change', scenes.program, [], [])
    await manager.releaseBlurHold()
    check('state:auto applies the warning on this scene', await reaches(expectedA), await detail())

    watcher = startWatcher()
    await twoPolls()
    const beforeOff = await blurred()
    endpoint.set({ cover: false })
    t0 = Date.now()
    ok = same(beforeOff, expectedA) && await reaches([])
    const off = Date.now() - t0
    const finalFader = await programFader()
    check('cover: false switches blur off and leaves the fader alone',
      ok && !manager.muteOn && await audioSame() && await programIs(scenes.program),
      `${off} ms, blur before [${beforeOff.join(', ')}], mute ${manager.muteOn ? 'on' : 'off'}, ` +
      `fader ${finalFader.inputVolumeDb} dB (expected ${recordedProgram.volumeDb} dB)`)
    const within = (v) => Math.abs(v - start.sharpness) <= start.sharpness * RESTORE_TOLERANCE
    const sharp = await measureUntil(client, scenes.program, (m) => within(m.sharpness), Date.now() + 2000)
    check('program picture sharpness restored', within(sharp.sharpness),
      `${start.sharpness.toFixed(2)} -> ${sharp.sharpness.toFixed(2)}`)
  } catch (err) {
    // An interruption can surface as any error from a wait or call it cut short.
    check('check ran without an exception', false, failDetail(err, signal))
  } finally {
    // The one restore path: normal end, failure, Ctrl-C and a lost connection. Stop the poll and detach the bot
    // first, then put the scenes back, then the filters.
    try { watcher?.stop() } catch {}
    try { manager?.close() } catch {}
    try { await bot.close() } catch {}
    await restoreAfterRun(client, {
      parts: [
        { recorded: { scenes: recorded?.scenes } },
        { recorded: { filters: recorded?.filters }, sources, created: createdFilters },
        { recorded: { sceneItems: recorded?.sceneItems } },
        { recorded: { audio: recorded?.audio } },
      ],
      check
    })
    await endpoint.close()
    fs.rmSync(dir, { recursive: true, force: true })
    const failed = checks.filter((c) => !c.ok).length
    log(`RESULT: ${failed === 0 ? 'PASS' : 'FAIL'} (${checks.length - failed}/${checks.length} steps)`)
    return { checks, passed: failed === 0 }
  }
}

module.exports = { runCheck }

if (require.main === module) {
  main((client, options) => runCheck(client, options))
}

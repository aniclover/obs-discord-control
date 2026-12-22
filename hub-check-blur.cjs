#!/usr/bin/env node
// Hub check for #10 (blur): drives ObsManager's blur switch against a real OBS over obs-websocket and
// reads the result back, including a scene screenshot. Needs the hub, so it is not a CI test.
// Environment: README.md.
//
// It adds the Blur filters that are missing and removes them again, so no lasting collection edit is left.
// It never starts a stream or recording, never talks to Discord and reads no config.yaml.
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const { default: OBSWebSocket } = require('obs-websocket-js')
const { ObsManager } = require('./obs.cjs')
const { addBlurFilters, BLUR_FILTER_NAME, HELPER_FILTER_NAME } = require('./hub-check-filters.cjs')

const RTMP_ALL_SCENE = 'RTMP All'
const BLUR_DEADLINE_MS = 2000
const TRANSITION_DEADLINE_MS = 5000
const SHOT_WIDTH = 480
const SHOT_HEIGHT = 270
const SHOT_FRAMES = 3
const MIN_SHARPNESS = 1 // below this the picture has no detail to blur (0..255 scale)
const COVERAGE_TOLERANCE = 0.05 // blurred area covered must stay within 5% of the blur-off area

const envNumber = (value, fallback) => {
  if (value === undefined || value === null || String(value).trim() === '') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}
// Blurred sharpness must be at most this fraction of the starting one.
const BLUR_RATIO = envNumber(process.env.HUB_CHECK_BLUR_RATIO, 0.5)
// Sharpness after blur off must be within this fraction of the starting one.
const RESTORE_TOLERANCE = envNumber(process.env.HUB_CHECK_RESTORE_TOLERANCE, 0.25)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// --- sharpness -------------------------------------------------------------------------------------------

// Minimal PNG decoder: 8-bit RGB or RGBA, not interlaced (what GetSourceScreenshot returns).
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG')
  let width = 0, height = 0, channels = 0
  const idat = []
  for (let o = 8; o < buf.length;) {
    const len = buf.readUInt32BE(o)
    const type = buf.toString('ascii', o + 4, o + 8)
    const data = buf.subarray(o + 8, o + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      const depth = data[8], colorType = data[9], interlace = data[12]
      if (depth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
        throw new Error(`unsupported PNG (depth ${depth}, colour type ${colorType}, interlace ${interlace})`)
      }
      channels = colorType === 6 ? 4 : 3
    } else if (type === 'IDAT') {
      idat.push(data)
    }
    o += 12 + len
  }
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const px = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const src = y * (stride + 1) + 1
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? px[y * stride + i - channels] : 0
      const up = y > 0 ? px[(y - 1) * stride + i] : 0
      const upLeft = y > 0 && i >= channels ? px[(y - 1) * stride + i - channels] : 0
      let add = 0
      if (filter === 1) add = left
      else if (filter === 2) add = up
      else if (filter === 3) add = (left + up) >> 1
      else if (filter === 4) {
        const p = left + up - upLeft
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft)
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
      }
      px[y * stride + i] = (raw[src + i] + add) & 255
    }
  }
  const luma = new Float64Array(width * height)
  for (let i = 0; i < width * height; i++) {
    luma[i] = (px[i * channels] + px[i * channels + 1] + px[i * channels + 2]) / 3
  }
  return { width, height, luma }
}

// Fraction of the frame inside the bounding box of non-black pixels: a thumbnail on an empty frame is small.
function coveredArea(png) {
  const { width, height, luma } = decodePng(png)
  let minX = width, minY = height, maxX = -1, maxY = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (luma[y * width + x] > 0) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < 0) return 0
  return ((maxX - minX + 1) * (maxY - minY + 1)) / (width * height)
}

// Mean absolute difference between neighbouring pixels (horizontal and vertical), 0..255.
function sharpness(png) {
  const { width, height, luma } = decodePng(png)
  let sum = 0, n = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x + 1 < width) { sum += Math.abs(luma[y * width + x] - luma[y * width + x + 1]); n++ }
      if (y + 1 < height) { sum += Math.abs(luma[y * width + x] - luma[(y + 1) * width + x]); n++ }
    }
  }
  return n === 0 ? 0 : sum / n
}

async function measureScene(client, sceneName, frames = SHOT_FRAMES) {
  let sharp = 0, covered = 0
  for (let i = 0; i < frames; i++) {
    const { imageData } = await client.call('GetSourceScreenshot', {
      sourceName: sceneName, imageFormat: 'png', imageWidth: SHOT_WIDTH, imageHeight: SHOT_HEIGHT
    })
    const png = Buffer.from(imageData.replace(/^data:image\/\w+;base64,/, ''), 'base64')
    sharp += sharpness(png)
    covered += coveredArea(png)
    if (i + 1 < frames) await sleep(100)
  }
  return { sharpness: sharp / frames, coverage: covered / frames }
}

const covers = (now, before) => Math.abs(now - before) <= before * COVERAGE_TOLERANCE

// Poll until predicate(measure) holds or the deadline passes. Returns the last measure.
async function measureUntil(client, sceneName, predicate, deadline) {
  let value = await measureScene(client, sceneName, 1)
  while (!predicate(value) && Date.now() < deadline) {
    await sleep(100)
    value = await measureScene(client, sceneName, 1)
  }
  return value
}

// --- OBS state -------------------------------------------------------------------------------------------

async function listMediaSources(client, sceneName) {
  const { sceneItems } = await client.call('GetSceneItemList', { sceneName })
  return [...new Set(sceneItems.filter((s) => s.inputKind === 'ffmpeg_source').map((s) => s.sourceName))]
}

// Every filter of every source: name -> enabled.
async function snapshotFilters(client, sources) {
  const snapshot = new Map()
  for (const name of sources) {
    const { filters } = await client.call('GetSourceFilterList', { sourceName: name })
    snapshot.set(name, new Map(filters.map((f) => [f.filterName, f.filterEnabled])))
  }
  return snapshot
}

function enabledBlurSources(snapshot) {
  return [...snapshot].filter(([, filters]) => filters.get(BLUR_FILTER_NAME) === true).map(([name]) => name).sort()
}

async function currentScenes(client) {
  const program = (await client.call('GetCurrentProgramScene')).currentProgramSceneName
  let preview = null
  try {
    preview = (await client.call('GetCurrentPreviewScene')).currentPreviewSceneName
  } catch {
    // Studio Mode off: no preview scene.
  }
  return { program, preview }
}

// Every scene item that shows a source under RTMP All needs a bounding box, or Blur shrinks it to a thumbnail.
async function boundsProblems(client, sources) {
  const listed = new Set(sources)
  const { scenes } = await client.call('GetSceneList')
  const problems = []
  for (const { sceneName } of scenes) {
    const { sceneItems } = await client.call('GetSceneItemList', { sceneName })
    for (const item of sceneItems) {
      if (listed.has(item.sourceName) && item.sceneItemTransform?.boundsType === 'OBS_BOUNDS_NONE') {
        problems.push(`${sceneName} / ${item.sourceName}`)
      }
    }
  }
  return problems
}

// Blur only shows when another enabled filter comes after it in the source's filter list.
async function blurChainProblems(client, sources) {
  const problems = []
  for (const sourceName of sources) {
    const { filters } = await client.call('GetSourceFilterList', { sourceName })
    const blur = filters.find((f) => f.filterName === BLUR_FILTER_NAME)
    const follows = blur && filters.some((f) =>
      f.filterName !== BLUR_FILTER_NAME && f.filterEnabled === true && f.filterIndex > blur.filterIndex)
    if (!follows) problems.push(sourceName)
  }
  return problems
}

// One Studio Mode transition to the program scene, after its items changed: Program keeps an older copy until then.
async function studioTransition(client, sceneName, timeoutMs = TRANSITION_DEADLINE_MS) {
  const now = await currentScenes(client)
  if (now.preview === null) throw new Error('Studio Mode is off')
  if (now.preview !== sceneName) await client.call('SetCurrentPreviewScene', { sceneName })
  let cleanup = () => {}
  const ended = new Promise((resolve, reject) => {
    const onEnded = () => { cleanup(); resolve() }
    cleanup = () => { clearTimeout(timer); client.off('SceneTransitionEnded', onEnded) }
    const timer = setTimeout(() => { cleanup(); reject(new Error('no SceneTransitionEnded from OBS')) }, timeoutMs)
    client.on('SceneTransitionEnded', onEnded)
  })
  try {
    await client.call('TriggerStudioModeTransition')
    await ended
  } catch (err) {
    cleanup()
    throw err
  }
}

// Scenes that hold the downstream keyers: HUB_CHECK_DSK_SCENES (comma list), else every scene named "DSK ...".
async function findDskScenes(client, env) {
  const configured = (env.HUB_CHECK_DSK_SCENES ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (configured.length > 0) return configured
  const { scenes } = await client.call('GetSceneList')
  return scenes.map((s) => s.sceneName).filter((name) => /^DSK\b/i.test(name))
}

async function dskBlurProblems(client, dskScenes) {
  const problems = []
  for (const scene of dskScenes) {
    const { sceneItems } = await client.call('GetSceneItemList', { sceneName: scene })
    for (const name of new Set(sceneItems.map((i) => i.sourceName))) {
      const { filters } = await client.call('GetSourceFilterList', { sourceName: name })
      if (filters.some((f) => f.filterName === BLUR_FILTER_NAME && f.filterEnabled)) {
        problems.push(`${scene} / ${name}`)
      }
    }
  }
  return problems
}

const RETRIES = 3
const RETRY_MS = 200
async function retry(fn) {
  let last
  for (let i = 0; i < RETRIES; i++) {
    try { return await fn() } catch (err) { last = err; await sleep(RETRY_MS) }
  }
  throw last
}

// Restore one source: remove the filters the check created, and put every recorded filter's enabled flag back.
// Filters that were neither recorded nor created are left alone. Reads and writes are retried; when the read
// keeps failing the write is still attempted blind.
// Returns a problem string, or null when the source is verified restored.
async function restoreSource(client, source, recordedFilters, createdFilters = new Set()) {
  const recorded = recordedFilters.get(source) ?? new Map()
  const names = [BLUR_FILTER_NAME, HELPER_FILTER_NAME]
  const write = async (current) => {
    for (const name of names) {
      const target = recorded.get(name) // undefined | boolean
      if (createdFilters.has(name)) {
        if (current === undefined || current.has(name)) {
          try {
            await retry(() => client.call('RemoveSourceFilter', { sourceName: source, filterName: name }))
          } catch (err) {
            if (current !== undefined || err?.code !== 600) throw err
          }
        }
      } else if (target !== undefined) {
        if (current === undefined || current.get(name) !== target) {
          await retry(() => client.call('SetSourceFilterEnabled', { sourceName: source, filterName: name, filterEnabled: target }))
        }
      }
    }
  }
  const read = async () => {
    const { filters } = await retry(() => client.call('GetSourceFilterList', { sourceName: source }))
    return new Map(filters.map((f) => [f.filterName, f.filterEnabled]))
  }
  const problemWith = (current) => {
    for (const name of names) {
      if (createdFilters.has(name)) {
        if (current.has(name)) return `${name} still present`
      } else {
        const target = recorded.get(name)
        if (target !== undefined && current.get(name) !== target) {
          return `${name} is ${current.has(name) ? current.get(name) : 'absent'}, expected ${target}`
        }
      }
    }
    return null
  }
  const problems = []
  let current
  try {
    current = await read()
  } catch (err) {
    problems.push(`read failed: ${err?.message ?? err}`)
  }
  try {
    await write(current) // current undefined (unread): write blind
  } catch (err) {
    problems.push(`write failed: ${err?.message ?? err}`)
  }
  try {
    const problem = problemWith(await read())
    if (problem) problems.push(problem)
  } catch (err) {
    problems.push(`not verified: ${err?.message ?? err}`)
  }
  // A failed first read is fine if the blind write and the verifying read both worked.
  const verified = problems.every((p) => p.startsWith('read failed'))
  return verified ? null : problems.join('; ')
}

// Undo everything: restore the filters of every source one by one (a failure on one never skips the others),
// then put the program and preview scenes back.
async function restoreState(client, { recorded, sources, created = [] }) {
  const steps = []
  const step = (name, ok, detail = '') => steps.push({ name, ok, detail })

  if (recorded?.filters) {
    const failed = []
    for (const source of sources) {
      const createdFilters = new Set(created.filter((c) => c.sourceName === source).map((c) => c.filterName))
      let problem
      try {
        problem = await restoreSource(client, source, recorded.filters, createdFilters)
      } catch (err) {
        problem = err?.message ?? String(err)
      }
      if (problem) {
        failed.push(source)
        step(`filters restored on ${source}`, false, problem)
      }
    }
    step('filters created by the check removed, recorded filters restored', failed.length === 0,
      failed.length ? `left unrestored: ${failed.join(', ')}` : `${sources.length} sources (${created.length} filters created)`)
  }

  if (recorded?.scenes) {
    try {
      const now = await currentScenes(client)
      if (now.program !== recorded.scenes.program) await client.call('SetCurrentProgramScene', { sceneName: recorded.scenes.program })
      if (recorded.scenes.preview && now.preview !== recorded.scenes.preview) await client.call('SetCurrentPreviewScene', { sceneName: recorded.scenes.preview })
      const after = await currentScenes(client)
      step('program and preview scenes restored',
        after.program === recorded.scenes.program && after.preview === recorded.scenes.preview,
        `program "${after.program}", preview "${after.preview}"`)
    } catch (err) {
      step('program and preview scenes restored', false, err?.message ?? String(err))
    }
  }
  return steps
}

// --- the check -------------------------------------------------------------------------------------------

// client: a connected obs-websocket client (or a fake). Returns { checks: [{name, ok, detail}] }.
async function runCheck(client, { env = process.env, log = console.log, stateFile } = {}) {
  const checks = []
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok, detail })
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
    return ok
  }

  const ownStateFile = !stateFile
  stateFile = stateFile ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-check-blur-')), 'blur-state.json')
  const config = { blur_state_file: stateFile, tt_transition_direction: 'none', transition_advance_enabled: false }
  const manager = new ObsManager({ get: (key) => config[key] }, null, { client, autoConnect: false })
  manager.isConnected = true

  let recorded = null
  let sources = []
  let createdFilters = []
  try {
    // 1. Refuse while streaming or recording.
    const stream = await client.call('GetStreamStatus')
    const record = await client.call('GetRecordStatus')
    if (!check('not streaming or recording', !stream.outputActive && !record.outputActive,
      `stream ${stream.outputActive ? 'active' : 'off'}, recording ${record.outputActive ? 'active' : 'off'}`)) return

    // 2. Record scenes and every filter under RTMP All.
    const scenes = await currentScenes(client)
    manager.programSceneName = scenes.program
    sources = await listMediaSources(client, RTMP_ALL_SCENE)
    const filters = await snapshotFilters(client, sources)
    recorded = { scenes, filters }
    const dskScenes = await findDskScenes(client, env)
    const programSources = new Set(await listMediaSources(client, scenes.program))
    const expectedOn = sources.filter((s) => programSources.has(s)).sort()
    const start = await measureScene(client, scenes.program)
    const recordedOk = check('recorded scenes, filters and starting picture',
      sources.length > 0 && expectedOn.length > 0 && dskScenes.length > 0 && scenes.preview !== null && start.sharpness >= MIN_SHARPNESS,
      `program "${scenes.program}", preview "${scenes.preview}", ${sources.length} sources under "${RTMP_ALL_SCENE}", ` +
      `${expectedOn.length} in program, DSK scenes [${dskScenes.join(', ')}], sharpness ${start.sharpness.toFixed(2)}, ` +
      `covered ${(start.coverage * 100).toFixed(1)}%` +
      (scenes.preview === null ? ' (turn Studio Mode on)' : '') +
      (dskScenes.length === 0 ? ' (set HUB_CHECK_DSK_SCENES)' : '') +
      (start.sharpness < MIN_SHARPNESS ? ' (put a clip with detail in program)' : ''))
    if (!recordedOk) return

    // 3. Every scene item showing a listed source needs bounds; then add the missing filters.
    const noBounds = await boundsProblems(client, sources)
    if (!check('every RTMP All scene item has a bounding box', noBounds.length === 0,
      noBounds.length ? noBounds.join(', ') : `${sources.length} sources in every scene`)) return

    const setup = await addBlurFilters(client, sources, { created: createdFilters })
    const afterSetup = await snapshotFilters(client, sources)
    const missingBlur = sources.filter((s) => !afterSetup.get(s).has(BLUR_FILTER_NAME))
    const setupOn = enabledBlurSources(afterSetup).filter((s) => !(filters.get(s).get(BLUR_FILTER_NAME) === true))
    const createdBlur = createdFilters.filter((c) => c.filterName === BLUR_FILTER_NAME).length
    const createdHelper = createdFilters.filter((c) => c.filterName === HELPER_FILTER_NAME).length
    if (!check('setup created the Blur filter, disabled, on every source', !setup.refused && missingBlur.length === 0 && setupOn.length === 0,
      setup.refused ?? `created Blur on ${createdBlur}, helper on ${createdHelper}, missing on ${missingBlur.length}, newly enabled ${setupOn.length}`)) return

    const chainProblems = await blurChainProblems(client, sources)
    if (!check('an enabled filter follows Blur on every source', chainProblems.length === 0,
      chainProblems.length ? chainProblems.join(', ') : `${sources.length} sources`)) return

    // 4. Blur on.
    const t0 = Date.now()
    const on = await manager.setBlur(true)
    const elapsed = Date.now() - t0
    check('setBlur(true) finished within 2 s', elapsed <= BLUR_DEADLINE_MS && on.missing.length === 0,
      `${elapsed} ms${on.missing.length ? `, no filter on ${on.missing.join(', ')}` : ''}`)

    const afterOn = await snapshotFilters(client, sources)
    const actualOn = enabledBlurSources(afterOn)
    check('Blur enabled on the program sources only', JSON.stringify(actualOn) === JSON.stringify(expectedOn),
      `enabled [${actualOn.join(', ')}], expected [${expectedOn.join(', ')}]`)

    const nowScenes = await currentScenes(client)
    check('program scene name unchanged', nowScenes.program === scenes.program, `"${nowScenes.program}"`)

    const dskProblems = await dskBlurProblems(client, dskScenes)
    check('no DSK source has Blur enabled', dskProblems.length === 0,
      dskProblems.length ? dskProblems.join(', ') : `scenes [${dskScenes.join(', ')}]`)

    // One Studio Mode transition to the scene after its items changed, before judging the picture.
    try {
      await studioTransition(client, scenes.program)
      check('Studio Mode transition to the program scene', true, `"${scenes.program}"`)
    } catch (err) {
      check('Studio Mode transition to the program scene', false, err?.message ?? String(err))
      return
    }

    const blurred = await measureUntil(client, scenes.program,
      (m) => m.sharpness <= start.sharpness * BLUR_RATIO && covers(m.coverage, start.coverage), Date.now() + BLUR_DEADLINE_MS)
    check('program picture is clearly less sharp', blurred.sharpness <= start.sharpness * BLUR_RATIO,
      `${start.sharpness.toFixed(2)} -> ${blurred.sharpness.toFixed(2)} (needs <= ${(start.sharpness * BLUR_RATIO).toFixed(2)}), ${Date.now() - t0} ms after the switch`)
    check('program picture still fills the frame', covers(blurred.coverage, start.coverage),
      `covered ${(start.coverage * 100).toFixed(1)}% -> ${(blurred.coverage * 100).toFixed(1)}% (tolerance ${(COVERAGE_TOLERANCE * 100).toFixed(0)}%)`)

    // 5. Blur off.
    await manager.setBlur(false)
    const afterOff = enabledBlurSources(await snapshotFilters(client, sources))
    check('setBlur(false) disabled every Blur filter', afterOff.length === 0, afterOff.length ? `still on: ${afterOff.join(', ')}` : '')
    const within = (v) => Math.abs(v - start.sharpness) <= start.sharpness * RESTORE_TOLERANCE
    const off = await measureUntil(client, scenes.program, (m) => within(m.sharpness), Date.now() + BLUR_DEADLINE_MS)
    check('program picture sharpness restored', within(off.sharpness),
      `${start.sharpness.toFixed(2)} -> ${off.sharpness.toFixed(2)} (tolerance ${(RESTORE_TOLERANCE * 100).toFixed(0)}%)`)
  } catch (err) {
    check('check ran without an exception', false, err?.message ?? String(err))
  } finally {
    // 6. Remove what was created, restore what was recorded.
    try {
      for (const s of await restoreState(client, { recorded, sources, created: createdFilters })) check(s.name, s.ok, s.detail)
    } catch (err) {
      check('restore ran without an exception', false, err?.message ?? String(err))
    }
    if (ownStateFile) fs.rmSync(path.dirname(stateFile), { recursive: true, force: true })
    log('NOTE  look at the Program pane: the picture was judged from a scene screenshot after a Studio Mode transition; Program itself was not measured')
    const failed = checks.filter((c) => !c.ok).length
    log(`RESULT: ${failed === 0 ? 'PASS' : 'FAIL'} (${checks.length - failed}/${checks.length} steps)`)
    // Returning here also covers the early returns above, which must still end in a RESULT line.
    return { checks, passed: failed === 0 }
  }
}

async function main(run = runCheck) {
  const address = process.env.OBS_HUB_WS_ADDRESS
  if (!address) {
    console.log('FAIL  configuration  — OBS_HUB_WS_ADDRESS is required (see README.md)')
    process.exit(2)
  }
  const client = new OBSWebSocket()
  try {
    await client.connect(address, process.env.OBS_HUB_WS_PASSWORD)
  } catch (err) {
    console.log(`FAIL  connected over obs-websocket  — ${err?.message ?? err}`)
    console.log('RESULT: FAIL (0/1 steps)')
    process.exit(1)
  }
  let passed = false
  try {
    passed = (await run(client))?.passed === true
  } finally {
    try { await client.disconnect() } catch {}
  }
  process.exitCode = passed ? 0 : 1
  process.stdout.write('', () => process.exit(process.exitCode))
  setTimeout(() => process.exit(process.exitCode), 5000).unref()
}

module.exports = { runCheck, decodePng, sharpness, coveredArea, snapshotFilters, restoreState, findDskScenes,
  listMediaSources, enabledBlurSources, currentScenes, measureScene, measureUntil, boundsProblems, blurChainProblems,
  studioTransition, main, envNumber, BLUR_RATIO, RESTORE_TOLERANCE, COVERAGE_TOLERANCE }

if (require.main === module) {
  main()
}

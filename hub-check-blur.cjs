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
const { addBlurFilters } = require('./hub-check-filters.cjs')

const RTMP_ALL_SCENE = 'RTMP All'
const BLUR_FILTER_NAME = 'Blur'
const BLUR_DEADLINE_MS = 2000
const SHOT_WIDTH = 480
const SHOT_HEIGHT = 270
const SHOT_FRAMES = 3
const MIN_SHARPNESS = 1 // below this the picture has no detail to blur (0..255 scale)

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
  let total = 0
  for (let i = 0; i < frames; i++) {
    const { imageData } = await client.call('GetSourceScreenshot', {
      sourceName: sceneName, imageFormat: 'png', imageWidth: SHOT_WIDTH, imageHeight: SHOT_HEIGHT
    })
    total += sharpness(Buffer.from(imageData.replace(/^data:image\/\w+;base64,/, ''), 'base64'))
    if (i + 1 < frames) await sleep(100)
  }
  return total / frames
}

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

// Restore one source: the only filter this check touches is "Blur", so that is the only one restored.
// Recorded without Blur: remove it (the check created it). Recorded with Blur: put its enabled flag back.
// Reads and writes are retried; when the read keeps failing the write is still attempted blind.
// Returns a problem string, or null when the source is verified restored.
async function restoreSource(client, source, recordedFilters) {
  const want = recordedFilters.get(source)?.get(BLUR_FILTER_NAME) // undefined | boolean
  const write = async (current) => {
    if (want === undefined) {
      if (current !== 'absent') await retry(() => client.call('RemoveSourceFilter', { sourceName: source, filterName: BLUR_FILTER_NAME }))
    } else if (current !== want) {
      await retry(() => client.call('SetSourceFilterEnabled', { sourceName: source, filterName: BLUR_FILTER_NAME, filterEnabled: want }))
    }
  }
  const readBlur = async () => {
    const { filters } = await retry(() => client.call('GetSourceFilterList', { sourceName: source }))
    const blur = filters.find((f) => f.filterName === BLUR_FILTER_NAME)
    return blur ? blur.filterEnabled : 'absent'
  }
  const problems = []
  let current
  try {
    current = await readBlur()
  } catch (err) {
    problems.push(`read failed: ${err?.message ?? err}`)
  }
  try {
    await write(current) // current undefined (unread): write blind
  } catch (err) {
    problems.push(`write failed: ${err?.message ?? err}`)
  }
  try {
    const after = await readBlur()
    const ok = want === undefined ? after === 'absent' : after === want
    if (!ok) problems.push(`Blur is ${after}, expected ${want === undefined ? 'absent' : want}`)
  } catch (err) {
    problems.push(`not verified: ${err?.message ?? err}`)
  }
  // A failed first read is fine if the blind write and the verifying read both worked.
  const verified = problems.every((p) => p.startsWith('read failed'))
  return verified ? null : problems.join('; ')
}

// Undo everything: restore the Blur filter of every source one by one (a failure on one never skips the
// others), then put the program and preview scenes back.
async function restoreState(client, { recorded, sources, reportedCreated }) {
  const steps = []
  const step = (name, ok, detail = '') => steps.push({ name, ok, detail })

  if (recorded?.filters) {
    const failed = []
    for (const source of sources) {
      let problem
      try {
        problem = await restoreSource(client, source, recorded.filters)
      } catch (err) {
        problem = err?.message ?? String(err)
      }
      if (problem) {
        failed.push(source)
        step(`filters restored on ${source}`, false, problem)
      }
    }
    step('filters created by the check removed, recorded filters restored', failed.length === 0,
      failed.length ? `left unrestored: ${failed.join(', ')}` : `${sources.length} sources (setup reported ${reportedCreated.length} created)`)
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
  let reportedCreated = []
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
    const startSharpness = await measureScene(client, scenes.program)
    const recordedOk = check('recorded scenes, filters and starting picture',
      sources.length > 0 && expectedOn.length > 0 && dskScenes.length > 0 && startSharpness >= MIN_SHARPNESS,
      `program "${scenes.program}", preview "${scenes.preview}", ${sources.length} sources under "${RTMP_ALL_SCENE}", ` +
      `${expectedOn.length} in program, DSK scenes [${dskScenes.join(', ')}], sharpness ${startSharpness.toFixed(2)}` +
      (dskScenes.length === 0 ? ' (set HUB_CHECK_DSK_SCENES)' : '') +
      (startSharpness < MIN_SHARPNESS ? ' (put a clip with detail in program)' : ''))
    if (!recordedOk) return

    // 3. Add the missing filters. Whatever is added is removed at the end.
    const setup = await addBlurFilters(client, sources)
    reportedCreated = setup.created
    const afterSetup = await snapshotFilters(client, sources)
    const missingBlur = sources.filter((s) => !afterSetup.get(s).has(BLUR_FILTER_NAME))
    const setupOn = enabledBlurSources(afterSetup).filter((s) => !(filters.get(s).get(BLUR_FILTER_NAME) === true))
    if (!check('setup created the Blur filter, disabled, on every source', !setup.refused && missingBlur.length === 0 && setupOn.length === 0,
      setup.refused ?? `created on ${reportedCreated.length}, missing on ${missingBlur.length}, newly enabled ${setupOn.length}`)) return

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

    const blurredSharpness = await measureUntil(client, scenes.program, (v) => v <= startSharpness * BLUR_RATIO, t0 + BLUR_DEADLINE_MS)
    check('program picture is clearly less sharp', blurredSharpness <= startSharpness * BLUR_RATIO,
      `${startSharpness.toFixed(2)} -> ${blurredSharpness.toFixed(2)} (needs <= ${(startSharpness * BLUR_RATIO).toFixed(2)}), ${Date.now() - t0} ms after the switch`)

    // 5. Blur off.
    await manager.setBlur(false)
    const afterOff = enabledBlurSources(await snapshotFilters(client, sources))
    check('setBlur(false) disabled every Blur filter', afterOff.length === 0, afterOff.length ? `still on: ${afterOff.join(', ')}` : '')
    const within = (v) => Math.abs(v - startSharpness) <= startSharpness * RESTORE_TOLERANCE
    const offSharpness = await measureUntil(client, scenes.program, within, Date.now() + BLUR_DEADLINE_MS)
    check('program picture sharpness restored', within(offSharpness),
      `${startSharpness.toFixed(2)} -> ${offSharpness.toFixed(2)} (tolerance ${(RESTORE_TOLERANCE * 100).toFixed(0)}%)`)
  } catch (err) {
    check('check ran without an exception', false, err?.message ?? String(err))
  } finally {
    // 6. Remove what was created, restore what was recorded.
    try {
      for (const s of await restoreState(client, { recorded, sources, reportedCreated })) check(s.name, s.ok, s.detail)
    } catch (err) {
      check('restore ran without an exception', false, err?.message ?? String(err))
    }
    if (ownStateFile) fs.rmSync(path.dirname(stateFile), { recursive: true, force: true })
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

module.exports = { runCheck, decodePng, sharpness, snapshotFilters, restoreState, findDskScenes,
  listMediaSources, enabledBlurSources, currentScenes, measureScene, measureUntil, main, envNumber, BLUR_RATIO, RESTORE_TOLERANCE }

if (require.main === module) {
  main()
}

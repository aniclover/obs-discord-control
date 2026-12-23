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
const REQUEST_TIMEOUT_MS = 5000
const SHOT_WIDTH = 480
const SHOT_HEIGHT = 270
const SHOT_FRAMES = 3
const MIN_SHARPNESS = 1 // below this the picture has no detail to blur (0..255 scale)
const TILE_COLS = 16
const TILE_ROWS = 9
const DETAIL_RANGE = 8 // a tile has detail at this luma range (0..255)
const NOT_FLAT_RANGE = 1
const DETAIL_KEEP = 0.95 // at least this share of the blur-off detail tiles must still have detail

// Filter kinds without video rendering: OBS built-in audio-only filters (output_flags OBS_SOURCE_AUDIO) and
// filters that only pass frames through (`vst_filter`, `async_delay_filter` has filter_video but no video_render).
// They do not come after Blur in the picture chain.
const NON_RENDERING_FILTER_KINDS = new Set([
  'basic_eq_filter', 'compressor_filter', 'expander_filter', 'gain_filter',
  'invert_polarity_filter', 'limiter_filter', 'noise_gate_filter',
  'noise_suppress_filter', 'noise_suppress_filter_v2', 'upward_compressor_filter',
  'vst_filter', 'async_delay_filter',
])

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

class Interrupted extends Error {
  constructor() { super('interrupted') }
}

function failDetail(err, signal) {
  if (err?.connectionLost || signal?.reason?.connectionLost) return 'connection lost'
  if (signal?.aborted) return 'interrupted'
  return err?.message ?? String(err)
}

function requestTimeout(value) {
  const parsed = envNumber(value, REQUEST_TIMEOUT_MS)
  return parsed > 0 ? parsed : REQUEST_TIMEOUT_MS
}

function connectWithLimit(connect, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const done = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      fn(value)
    }
    const onAbort = () => done(reject, new Interrupted())
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    timer = setTimeout(() => done(reject,
      Object.assign(new Error(`connection timed out after ${timeoutMs} ms`), { connectionLost: true })), timeoutMs)
    Promise.resolve().then(connect).then(
      (value) => done(resolve, value),
      (err) => done(reject, err)
    )
  })
}

// --- PNG and picture measure ------------------------------------------------------------------------------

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
    const alpha = channels === 4 ? px[i * channels + 3] / 255 : 1
    luma[i] = ((px[i * channels] + px[i * channels + 1] + px[i * channels + 2]) / 3) * alpha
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

// Luma range of each 16x9 tile.
function tileRanges(png) {
  const { width, height, luma } = decodePng(png)
  const ranges = new Float64Array(TILE_COLS * TILE_ROWS)
  for (let row = 0; row < TILE_ROWS; row++) {
    const y0 = Math.floor(row * height / TILE_ROWS)
    const y1 = Math.floor((row + 1) * height / TILE_ROWS)
    for (let col = 0; col < TILE_COLS; col++) {
      const x0 = Math.floor(col * width / TILE_COLS)
      const x1 = Math.floor((col + 1) * width / TILE_COLS)
      let min = Infinity, max = -Infinity
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const v = luma[y * width + x]
          if (v < min) min = v
          if (v > max) max = v
        }
      }
      ranges[row * TILE_COLS + col] = x1 > x0 && y1 > y0 ? max - min : 0
    }
  }
  return ranges
}

// How many of the blur-off detail tiles still have any detail with blur on.
function detailKept(nowTiles, beforeTiles) {
  let total = 0, kept = 0
  for (let i = 0; i < beforeTiles.length; i++) {
    if (beforeTiles[i] >= DETAIL_RANGE) {
      total++
      if (nowTiles[i] >= NOT_FLAT_RANGE) kept++
    }
  }
  return { total, kept, ratio: total === 0 ? 0 : kept / total }
}

async function measureScene(client, sceneName, frames = SHOT_FRAMES) {
  let sharp = 0
  const tiles = new Float64Array(TILE_COLS * TILE_ROWS)
  for (let i = 0; i < frames; i++) {
    const { imageData } = await client.call('GetSourceScreenshot', {
      sourceName: sceneName, imageFormat: 'png', imageWidth: SHOT_WIDTH, imageHeight: SHOT_HEIGHT
    })
    const png = Buffer.from(imageData.replace(/^data:image\/\w+;base64,/, ''), 'base64')
    sharp += sharpness(png)
    const ranges = tileRanges(png)
    for (let t = 0; t < tiles.length; t++) tiles[t] += ranges[t] / frames
    if (i + 1 < frames) await sleep(100)
  }
  return { sharpness: sharp / frames, tiles }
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

// --- shared check plumbing --------------------------------------------------------------------------------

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
  // The bot manager must never reconnect through this shared client: its timer gets a rejecting connect().
  const botClient = {
    call: send, on, disconnect() {},
    connect: () => Promise.reject(new Error('hub check client is not reconnectable')),
  }
  return { send, on, close, botClient }
}

// A client whose pending calls reject when the connection closes or a request goes unanswered, with one
// explicit reconnect attempt. onLost runs once on the first loss, so checks end their waits through the
// same signal as Ctrl-C. Writes unanswered at a timeout are kept: their state in OBS is unknown.
function connectionClient(client, { reconnect, onLost, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const limit = requestTimeout(timeoutMs)
  let closed = null
  let reconnectTried = false
  const waiters = new Set()
  const timedOut = []
  const lose = (message, timedOutLoss = false) => {
    if (closed) return
    closed = Object.assign(new Error(message), { connectionLost: true })
    for (const waiter of waiters) {
      if (timedOutLoss && waiter.write) timedOut.push(waiter.write)
      waiter.reject(closed)
    }
    waiters.clear()
    onLost?.()
  }
  client.on('ConnectionClosed', () => lose('connection closed'))
  const call = (request, data) => {
    if (closed) return Promise.reject(closed)
    return new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      const waiter = { write: request.startsWith('Get') ? null : { request, data }, reject: null }
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        waiters.delete(waiter)
        fn(value)
      }
      waiter.reject = (err) => finish(reject, err)
      waiters.add(waiter)
      timer = setTimeout(() => lose(`connection lost (request timed out after ${limit} ms)`, true), limit)
      Promise.resolve().then(() => client.call(request, data)).then(
        (value) => finish(resolve, value),
        (err) => finish(reject, err)
      )
    })
  }
  const reconnectOnce = async () => {
    if (!closed || reconnectTried) return false
    reconnectTried = true
    try {
      await connectWithLimit(reconnect, limit)
      closed = null
      return true
    } catch (err) {
      throw Object.assign(new Error(`connection lost and reconnect failed: ${err?.message ?? err}`), { connectionLost: true })
    }
  }
  const canReconnect = () => !!closed && !reconnectTried
  const on = (event, listener) => client.on(event, listener)
  const off = (event, listener) => client.off(event, listener)
  return {
    call, on, off, reconnectOnce, canReconnect, timedOutWrites: () => timedOut.slice(), disconnect() {}
  }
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

// The enabled state of every scene item under "RTMP All": another client may change it during a run.
async function snapshotSceneItems(client, sceneName = RTMP_ALL_SCENE) {
  const { sceneItems } = await client.call('GetSceneItemList', { sceneName })
  return {
    sceneName,
    items: sceneItems.map((i) => ({
      sceneItemId: i.sceneItemId, sourceName: i.sourceName, sceneItemEnabled: i.sceneItemEnabled
    }))
  }
}

async function currentScenes(client) {
  const program = (await client.call('GetCurrentProgramScene')).currentProgramSceneName
  let preview = null
  try {
    preview = (await client.call('GetCurrentPreviewScene')).currentPreviewSceneName
  } catch (err) {
    if (err?.connectionLost || err instanceof Interrupted) throw err
    // Studio Mode off: no preview scene.
  }
  return { program, preview }
}

function itemRect(t) {
  const scaleX = Number.isFinite(t.scaleX) ? t.scaleX : 1
  const scaleY = Number.isFinite(t.scaleY) ? t.scaleY : 1
  const width = Number.isFinite(t.width) ? t.width : (Number.isFinite(t.sourceWidth) ? t.sourceWidth : 0) * scaleX
  const height = Number.isFinite(t.height) ? t.height : (Number.isFinite(t.sourceHeight) ? t.sourceHeight : 0) * scaleY
  const posX = Number.isFinite(t.positionX) ? t.positionX : 0
  const posY = Number.isFinite(t.positionY) ? t.positionY : 0
  const a = Number.isFinite(t.alignment) ? t.alignment : 0
  let x1, x2, y1, y2
  if (a & 1) { x1 = posX; x2 = posX + width }
  else if (a & 2) { x2 = posX; x1 = posX - width }
  else { x1 = posX - width / 2; x2 = posX + width / 2 }
  if (a & 4) { y1 = posY; y2 = posY + height }
  else if (a & 8) { y2 = posY; y1 = posY - height }
  else { y1 = posY - height / 2; y2 = posY + height / 2 }
  return {
    left: Math.min(x1, x2), right: Math.max(x1, x2),
    top: Math.min(y1, y2), bottom: Math.max(y1, y2), width, height
  }
}

function whollyOutsideCanvas(t, baseWidth, baseHeight) {
  if (!(baseWidth > 0 && baseHeight > 0)) return false
  const rotation = Number.isFinite(t.rotation) ? t.rotation : 0
  // Ruling: a rotated item is treated as on the canvas; no corner maths.
  if (rotation % 360 !== 0) return false
  const { left, right, top, bottom, width, height } = itemRect(t)
  if (width === 0 && height === 0) {
    // An idle async source has no picture size yet; decide by the item's anchor position.
    const posX = Number.isFinite(t.positionX) ? t.positionX : 0
    const posY = Number.isFinite(t.positionY) ? t.positionY : 0
    return posX < 0 || posX > baseWidth || posY < 0 || posY > baseHeight
  }
  return right <= 0 || left >= baseWidth || bottom <= 0 || top >= baseHeight
}

const isCropped = (t) =>
  (t.cropLeft ?? 0) > 0 || (t.cropRight ?? 0) > 0 || (t.cropTop ?? 0) > 0 || (t.cropBottom ?? 0) > 0

// Every enabled on-canvas scene item that shows a source under RTMP All needs a bounding box, or Blur
// shrinks it to a thumbnail. Under "RTMP All" itself the items stay at scale 0 with no box (the scene only
// feeds the audio meters); an item there that is visible fails. Disabled and wholly-off-canvas items are
// listed as not checked; enabled cropped items without bounds are a warning. Groups are read too.
async function boundsProblems(client, sources) {
  const listed = new Set(sources)
  const { baseWidth, baseHeight } = await client.call('GetVideoSettings')
  const { scenes } = await client.call('GetSceneList')
  const { groups } = await client.call('GetGroupList')
  const groupNames = groups.map((g) => typeof g === 'string' ? g : g.groupName)
  const targets = [
    ...scenes.map((s) => [s.sceneName, 'GetSceneItemList']),
    ...groupNames.map((name) => [name, 'GetGroupSceneItemList']),
  ]
  const out = { failed: [], notChecked: [], warnings: [] }
  for (const [sceneName, request] of targets) {
    const { sceneItems } = await client.call(request, { sceneName })
    for (const item of sceneItems) {
      if (!listed.has(item.sourceName)) continue
      const where = `${sceneName} / ${item.sourceName}`
      if (sceneName === RTMP_ALL_SCENE) {
        const t = item.sceneItemTransform ?? {}
        if (!Number.isFinite(t.scaleX) || !Number.isFinite(t.scaleY)) {
          out.failed.push(`${where} (unreadable scale in ${RTMP_ALL_SCENE})`)
          continue
        }
        if (typeof t.boundsType !== 'string' || t.boundsType === '') {
          out.failed.push(`${where} (unreadable bounds in ${RTMP_ALL_SCENE})`)
          continue
        }
        if (t.scaleX !== 0 || t.scaleY !== 0) {
          out.failed.push(`${where} (visible in ${RTMP_ALL_SCENE})`)
          continue
        }
        if (t.boundsType !== 'OBS_BOUNDS_NONE') {
          if (!Number.isFinite(t.boundsWidth) || !Number.isFinite(t.boundsHeight) ||
            t.boundsWidth < 0 || t.boundsHeight < 0) {
            out.failed.push(`${where} (unreadable bounds size in ${RTMP_ALL_SCENE})`)
            continue
          }
          if (t.boundsWidth > 0 || t.boundsHeight > 0) {
            out.failed.push(`${where} (visible in ${RTMP_ALL_SCENE})`)
            continue
          }
        }
        continue
      }
      if (item.sceneItemEnabled === false) { out.notChecked.push(`${where} (disabled)`); continue }
      if (!item.sceneItemTransform || typeof item.sceneItemTransform !== 'object') {
        out.failed.push(`${where} (unreadable transform)`)
        continue
      }
      const t = item.sceneItemTransform
      if (typeof t.boundsType !== 'string' || t.boundsType === '') {
        out.failed.push(`${where} (unreadable bounds type)`)
        continue
      }
      if (t.boundsType !== 'OBS_BOUNDS_NONE') continue
      if (!Number.isFinite(t.scaleX) || !Number.isFinite(t.scaleY)) {
        out.failed.push(`${where} (unreadable scale)`)
        continue
      }
      if (t.scaleX === 0 || t.scaleY === 0) { out.failed.push(`${where} (scale 0)`); continue }
      const rect = itemRect(t)
      const idle = rect.width === 0 && rect.height === 0
      if (whollyOutsideCanvas(t, baseWidth, baseHeight)) {
        out.notChecked.push(`${where} (outside the canvas${idle ? ', no picture size yet' : ''})`)
        continue
      }
      if (isCropped(t)) { out.warnings.push(`${where} (cropped)`); continue }
      out.failed.push(where)
    }
  }
  return out
}

// Blur only shows when another enabled video filter comes after it in the source's filter list.
async function blurChainProblems(client, sources) {
  const problems = []
  for (const sourceName of sources) {
    const { filters } = await client.call('GetSourceFilterList', { sourceName })
    const blur = filters.find((f) => f.filterName === BLUR_FILTER_NAME)
    const follows = blur && filters.some((f) =>
      f.filterName !== BLUR_FILTER_NAME && f.filterEnabled === true &&
      !NON_RENDERING_FILTER_KINDS.has(f.filterKind) && f.filterIndex > blur.filterIndex)
    if (!follows) problems.push(sourceName)
  }
  return problems
}

// One Studio Mode transition to the program scene, after its items changed: Program keeps an older copy until then.
async function studioTransition(client, sceneName, timeoutMs = TRANSITION_DEADLINE_MS, signal) {
  if (signal?.aborted) throw new Interrupted()
  const now = await currentScenes(client)
  if (now.preview === null) throw new Error('Studio Mode is off')
  if (now.preview !== sceneName) await client.call('SetCurrentPreviewScene', { sceneName })
  let cleanup = () => {}
  const ended = new Promise((resolve, reject) => {
    const done = (err) => { cleanup(); if (err) reject(err); else resolve() }
    const onEnded = () => done()
    const onClosed = () => done(Object.assign(new Error('connection closed'), { connectionLost: true }))
    const onAbort = () => done(new Interrupted())
    cleanup = () => {
      clearTimeout(timer)
      client.off('SceneTransitionEnded', onEnded)
      client.off('ConnectionClosed', onClosed)
      signal?.removeEventListener?.('abort', onAbort)
    }
    const timer = setTimeout(() => done(new Error('no SceneTransitionEnded from OBS')), timeoutMs)
    client.on('SceneTransitionEnded', onEnded)
    client.on('ConnectionClosed', onClosed)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
  // The transition request is awaited first: an abort, close or timeout can reject this before it is awaited.
  ended.catch(() => {})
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
    try { return await fn() } catch (err) {
      last = err
      if (err?.connectionLost || err instanceof Interrupted) break
      await sleep(RETRY_MS)
    }
  }
  throw last
}

const FILTER_WRITES = new Set(['CreateSourceFilter', 'RemoveSourceFilter', 'SetSourceFilterEnabled', 'SetSourceFilterIndex'])
const SCENE_WRITES = new Set(['TriggerStudioModeTransition', 'SetCurrentProgramScene', 'SetCurrentPreviewScene'])
const SCENE_ITEM_WRITES = new Set(['SetSceneItemEnabled'])
const AUDIO_WRITES = new Set(['SetInputVolume', 'SetInputMute'])

function describeWrite({ request, data = {} }) {
  const source = data.sourceName ?? data.sceneName ?? data.inputName
  if (data.filterName) return `${request} "${data.filterName}"${source !== undefined ? ` on "${source}"` : ''}`
  if (source !== undefined) return `${request} "${source}"`
  return request
}

// Restore one source: remove the filters the check created, and put Blur's recorded enabled flag back.
// Filters that were neither recorded nor created are left alone. Each filter is tried on its own; reads and
// writes are retried, and when the read keeps failing the writes are still attempted blind. A timed-out write
// is undone blindly too: its change may still land in OBS after the read.
// Returns { problem, left } where left names the filters still changed on this source.
async function restoreSource(client, source, recordedFilters, createdFilters = new Set(),
  { forceRemove = new Set(), forceWrite = new Set() } = {}) {
  const recorded = recordedFilters.get(source) ?? new Map()
  const targets = []
  if (createdFilters.has(BLUR_FILTER_NAME) || recorded.has(BLUR_FILTER_NAME)) targets.push(BLUR_FILTER_NAME)
  if (createdFilters.has(HELPER_FILTER_NAME)) targets.push(HELPER_FILTER_NAME)
  const problems = []
  const left = new Set()
  const read = async () => {
    const { filters } = await retry(() => client.call('GetSourceFilterList', { sourceName: source }))
    return new Map(filters.map((f) => [f.filterName, f.filterEnabled]))
  }
  const writeOne = async (name, current) => {
    if (createdFilters.has(name)) {
      const missing = current === undefined || !current.has(name)
      if (current === undefined || current.has(name) || forceRemove.has(name)) {
        try {
          await retry(() => client.call('RemoveSourceFilter', { sourceName: source, filterName: name }))
        } catch (err) {
          if (!(missing && err?.code === 600)) {
            problems.push(`${name} remove failed: ${err?.message ?? err}`)
            left.add(name)
          }
        }
      }
    } else {
      const target = recorded.get(name)
      if (target !== undefined && (current === undefined || current.get(name) !== target || forceWrite.has(name))) {
        try {
          await retry(() => client.call('SetSourceFilterEnabled', { sourceName: source, filterName: name, filterEnabled: target }))
        } catch (err) {
          problems.push(`${name} restore failed: ${err?.message ?? err}`)
          left.add(name)
        }
      }
    }
  }
  const verify = (current) => {
    for (const name of targets) {
      if (createdFilters.has(name)) {
        if (current.has(name)) {
          problems.push(`${name} still present`)
          left.add(name)
        }
      } else {
        const target = recorded.get(name)
        if (target !== undefined && current.get(name) !== target) {
          problems.push(`${name} is ${current.has(name) ? current.get(name) : 'absent'}, expected ${target}`)
          left.add(name)
        }
      }
    }
  }
  let current
  try {
    current = await read()
  } catch (err) {
    problems.push(`read failed: ${err?.message ?? err}`)
  }
  for (const name of targets) await writeOne(name, current)
  try {
    verify(await read())
  } catch (err) {
    problems.push(`not verified: ${err?.message ?? err}`)
    for (const name of targets) left.add(name)
  }
  // A failed first read is fine if the blind writes and the verifying read both worked.
  const verified = problems.every((p) => p.startsWith('read failed'))
  return { problem: verified ? null : problems.join('; '), left: [...left] }
}

// Undo everything: restore the filters of every source one by one (a failure on one never skips the others),
// then put the program and preview scenes back. A failure leaves an explicit list of what is still changed.
// A write that timed out may still land after the restore reads OBS: undo it blindly and never call the
// affected restore clean.
async function restoreState(client, { recorded, sources, created = [], timedOut = [] }) {
  const steps = []
  const step = (name, ok, detail = '') => steps.push({ name, ok, detail })
  const left = []
  const anyTimedOut = timedOut.length > 0
  const filterTimedOut = timedOut.filter((w) => FILTER_WRITES.has(w.request))
  const sceneTimedOut = timedOut.filter((w) => SCENE_WRITES.has(w.request))
  const sceneItemTimedOut = timedOut.filter((w) => SCENE_ITEM_WRITES.has(w.request))
  const audioTimedOut = timedOut.filter((w) => AUDIO_WRITES.has(w.request))

  if (recorded?.filters) {
    const failed = []
    for (const source of sources) {
      const sourceTimedOut = filterTimedOut.filter((w) => w.data?.sourceName === source)
      const createdNames = created.filter((c) => c.sourceName === source).map((c) => c.filterName)
      for (const w of sourceTimedOut) {
        if (w.request === 'CreateSourceFilter' && w.data?.filterName) createdNames.push(w.data.filterName)
      }
      const createdFilters = new Set(createdNames)
      const forceRemove = new Set(sourceTimedOut
        .filter((w) => w.request === 'CreateSourceFilter' || w.request === 'RemoveSourceFilter')
        .map((w) => w.data?.filterName).filter(Boolean))
      const forceWrite = new Set(sourceTimedOut.filter((w) => w.request === 'SetSourceFilterEnabled')
        .map((w) => w.data?.filterName).filter(Boolean))
      let result
      try {
        result = await restoreSource(client, source, recorded.filters, createdFilters, { forceRemove, forceWrite })
      } catch (err) {
        result = { problem: err?.message ?? String(err), left: [...createdFilters] }
      }
      if (result.problem) {
        failed.push(source)
        step(`filters restored on ${source}`, false, result.problem)
        for (const name of result.left) left.push(`source "${source}" filter "${name}"`)
      }
    }
    const detail = failed.length ? `left unrestored: ${failed.join(', ')}`
      : anyTimedOut ? 'a timed-out write may still take effect: check it'
        : `${sources.length} sources (${created.length} filters created)`
    step('filters created by the check removed, recorded filters restored', failed.length === 0 && !anyTimedOut, detail)
  }

  if (recorded?.scenes) {
    const forceScenes = sceneTimedOut.length > 0
    try {
      const now = await retry(() => currentScenes(client))
      if (forceScenes || now.program !== recorded.scenes.program) {
        await retry(() => client.call('SetCurrentProgramScene', { sceneName: recorded.scenes.program }))
      }
      if (recorded.scenes.preview && (forceScenes || now.preview !== recorded.scenes.preview)) {
        await retry(() => client.call('SetCurrentPreviewScene', { sceneName: recorded.scenes.preview }))
      }
      const after = await retry(() => currentScenes(client))
      const scenesOk = after.program === recorded.scenes.program && after.preview === recorded.scenes.preview
      const ok = scenesOk && !anyTimedOut
      step('program and preview scenes restored', ok,
        `program "${after.program}", preview "${after.preview}"` +
        (scenesOk && anyTimedOut ? ', a timed-out write may still take effect: check it' : ''))
      if (!scenesOk) {
        if (after.program !== recorded.scenes.program) {
          left.push(`scene program "${after.program}" (expected "${recorded.scenes.program}")`)
        }
        if (after.preview !== recorded.scenes.preview) {
          left.push(`scene preview "${after.preview}" (expected "${recorded.scenes.preview}")`)
        }
      }
    } catch (err) {
      step('program and preview scenes restored', false, err?.message ?? String(err))
      left.push(`scene program "${recorded.scenes.program}" (not verified)`)
      if (recorded.scenes.preview) left.push(`scene preview "${recorded.scenes.preview}" (not verified)`)
    }
  }

  if (recorded?.sceneItems) {
    const { sceneName, items } = recorded.sceneItems
    const force = sceneItemTimedOut.length > 0
    const problems = []
    const leftItems = new Map()
    const label = (item) => `${sceneName} item "${item.sourceName}"`
    const read = async () => {
      const { sceneItems } = await retry(() => client.call('GetSceneItemList', { sceneName }))
      return new Map(sceneItems.map((i) => [i.sceneItemId, i.sceneItemEnabled]))
    }
    let current
    try {
      current = await read()
    } catch (err) {
      problems.push(`read failed: ${err?.message ?? err}`)
    }
    for (const item of items) {
      if (!force && current !== undefined && current.get(item.sceneItemId) === item.sceneItemEnabled) continue
      try {
        await retry(() => client.call('SetSceneItemEnabled', {
          sceneName, sceneItemId: item.sceneItemId, sceneItemEnabled: item.sceneItemEnabled
        }))
      } catch (err) {
        problems.push(`${label(item)} set failed: ${err?.message ?? err}`)
        if (!leftItems.has(item.sceneItemId)) leftItems.set(item.sceneItemId, `${label(item)} (enabled ${item.sceneItemEnabled}, not set)`)
      }
    }
    try {
      const after = await read()
      for (const item of items) {
        if (after.get(item.sceneItemId) !== item.sceneItemEnabled) {
          const now = after.has(item.sceneItemId) ? (after.get(item.sceneItemId) ? 'enabled' : 'disabled') : 'absent'
          const want = item.sceneItemEnabled ? 'enabled' : 'disabled'
          problems.push(`${label(item)} is ${now}, expected ${want}`)
          leftItems.set(item.sceneItemId, `${label(item)} (${now}, expected ${want})`)
        }
      }
    } catch (err) {
      problems.push(`not verified: ${err?.message ?? err}`)
      for (const item of items) {
        if (!leftItems.has(item.sceneItemId)) leftItems.set(item.sceneItemId, `${label(item)} (not verified)`)
      }
    }
    // A failed first read is fine if the blind writes and the verifying read both worked.
    const verified = problems.every((p) => p.startsWith('read failed'))
    const detail = !verified ? problems.join('; ')
      : anyTimedOut ? 'a timed-out write may still take effect: check it'
        : `${items.length} items in "${sceneName}"`
    step(`${sceneName} scene items restored`, verified && !anyTimedOut, detail)
    for (const entry of leftItems.values()) left.push(entry)
  }

  if (recorded?.audio) {
    const force = audioTimedOut.length > 0
    const problems = []
    const leftAudio = new Map()
    const read = async (inputName) => {
      const volume = await retry(() => client.call('GetInputVolume', { inputName }))
      const mute = await retry(() => client.call('GetInputMute', { inputName }))
      return { volumeDb: volume.inputVolumeDb, volumeMul: volume.inputVolumeMul, muted: mute.inputMuted }
    }
    const silent = (item) => item.volumeMul === 0 || item.volumeDb <= -100
    for (const item of recorded.audio) {
      const { inputName } = item
      let current
      try {
        current = await read(inputName)
      } catch (err) {
        problems.push(`read failed: ${inputName}: ${err?.message ?? err}`)
      }
      const wantSilent = silent(item)
      const faderDiffers = !current || (wantSilent ? current.volumeMul !== 0 : Math.abs(current.volumeDb - item.volumeDb) > 0.05)
      if (force || faderDiffers) {
        try {
          if (wantSilent) await retry(() => client.call('SetInputVolume', { inputName, inputVolumeMul: 0 }))
          else await retry(() => client.call('SetInputVolume', { inputName, inputVolumeDb: item.volumeDb }))
        } catch (err) {
          problems.push(`${inputName} fader restore failed: ${err?.message ?? err}`)
          if (!leftAudio.has(inputName)) leftAudio.set(inputName, `${inputName} fader (not set)`)
        }
      }
      if (force || !current || current.muted !== item.muted) {
        try {
          await retry(() => client.call('SetInputMute', { inputName, inputMuted: item.muted }))
        } catch (err) {
          problems.push(`${inputName} OBS mute restore failed: ${err?.message ?? err}`)
          if (!leftAudio.has(inputName)) leftAudio.set(inputName, `${inputName} OBS mute (not set)`)
        }
      }
    }
    try {
      for (const item of recorded.audio) {
        const got = await read(item.inputName)
        const wantSilent = silent(item)
        const faderOk = wantSilent ? got.volumeMul === 0 : Math.abs(got.volumeDb - item.volumeDb) <= 0.05
        if (!faderOk) {
          problems.push(`${item.inputName} fader ${got.volumeDb} dB / mul ${got.volumeMul}, expected ${item.volumeDb} dB / mul ${item.volumeMul}`)
          leftAudio.set(item.inputName, `${item.inputName} fader (${got.volumeDb} dB)`)
        }
        if (got.muted !== item.muted) {
          problems.push(`${item.inputName} OBS mute ${got.muted}, expected ${item.muted}`)
          leftAudio.set(item.inputName, `${item.inputName} OBS mute (${got.muted})`)
        }
      }
    } catch (err) {
      problems.push(`not verified: ${err?.message ?? err}`)
      for (const item of recorded.audio) {
        if (!leftAudio.has(item.inputName)) leftAudio.set(item.inputName, `${item.inputName} (not verified)`)
      }
    }
    // A failed first read is fine if the blind writes and the verifying read both worked.
    const verified = problems.every((p) => p.startsWith('read failed'))
    const detail = !verified ? problems.join('; ')
      : anyTimedOut ? 'a timed-out write may still take effect: check it'
        : `${recorded.audio.length} inputs`
    step('faders and OBS mute restored', verified && !anyTimedOut, detail)
    for (const entry of leftAudio.values()) left.push(entry)
  }

  if (left.length > 0) step('still changed in OBS', false, left.join('; '))
  return steps
}

// One restore path for both checks: reconnect once after a lost connection, then restore every part and report.
// If the connection drops during the restore and the reconnect was not used yet, reconnect and run the restore again.
async function restoreOnce(client, parts, timedOut = []) {
  const steps = []
  for (const part of parts) {
    try {
      steps.push(...await restoreState(client, { ...part, timedOut }))
    } catch (err) {
      steps.push({ name: 'restore ran without an exception', ok: false, detail: err?.message ?? String(err) })
    }
  }
  return steps
}

async function restoreAfterRun(client, { parts, check }) {
  const readTimedOut = () => client?.timedOutWrites?.() ?? []
  let timedOut = readTimedOut()
  if (client?.reconnectOnce) {
    try { await client.reconnectOnce() } catch {}
  }
  let steps = await restoreOnce(client, parts, timedOut)
  if (client?.canReconnect?.()) {
    try {
      timedOut = readTimedOut()
      if (await client.reconnectOnce()) steps = await restoreOnce(client, parts, timedOut)
    } catch {}
  }
  timedOut = readTimedOut()
  for (const s of steps) {
    if (timedOut.length > 0 && s.ok && /restored/.test(s.name)) {
      s.ok = false
      s.detail = `${s.detail}${s.detail ? '; ' : ''}a timed-out write may still take effect: check it`
    }
  }
  for (const s of steps) check(s.name, s.ok, s.detail)
  for (const w of timedOut) check(describeWrite(w), false, 'may still take effect: check it')
}

// --- the check -------------------------------------------------------------------------------------------

// client: a connected obs-websocket client (or a fake). Returns { checks: [{name, ok, detail}] }.
async function runCheck(client, { env = process.env, log = console.log, stateFile, signal } = {}) {
  const checks = []
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok, detail })
    log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
    return ok
  }

  const bot = gate(client, signal)
  const checkClient = {
    call: bot.send,
    on: (event, listener) => client.on(event, listener),
    off: (event, listener) => client.off(event, listener),
  }

  const ownStateFile = !stateFile
  stateFile = stateFile ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-check-blur-')), 'blur-state.json')
  const config = { blur_state_file: stateFile, tt_transition_direction: 'none', transition_advance_enabled: false }
  const manager = new ObsManager({ get: (key) => config[key] }, null, { client: bot.botClient, autoConnect: false })
  manager.isConnected = true

  let recorded = null
  let sources = []
  const createdFilters = []
  let judgedPicture = false
  try {
    // 1. Refuse while streaming or recording.
    const stream = await checkClient.call('GetStreamStatus')
    const record = await checkClient.call('GetRecordStatus')
    if (!check('not streaming or recording', !stream.outputActive && !record.outputActive,
      `stream ${stream.outputActive ? 'active' : 'off'}, recording ${record.outputActive ? 'active' : 'off'}`)) return

    // 2. Record scenes, every filter and the scene items under RTMP All.
    const scenes = await currentScenes(checkClient)
    manager.programSceneName = scenes.program
    sources = await listMediaSources(checkClient, RTMP_ALL_SCENE)
    const filters = await snapshotFilters(checkClient, sources)
    const sceneItems = await snapshotSceneItems(checkClient, RTMP_ALL_SCENE)
    recorded = { scenes, filters, sceneItems }
    const dskScenes = await findDskScenes(checkClient, env)
    const programSources = new Set(await listMediaSources(checkClient, scenes.program))
    const expectedOn = sources.filter((s) => programSources.has(s)).sort()
    const start = await measureScene(checkClient, scenes.program)
    const recordedOk = check('recorded scenes, filters and starting picture',
      sources.length > 0 && expectedOn.length > 0 && dskScenes.length > 0 && scenes.preview !== null && start.sharpness >= MIN_SHARPNESS,
      `program "${scenes.program}", preview "${scenes.preview}", ${sources.length} sources under "${RTMP_ALL_SCENE}", ` +
      `${expectedOn.length} in program, DSK scenes [${dskScenes.join(', ')}], sharpness ${start.sharpness.toFixed(2)}` +
      (scenes.preview === null ? ' (turn Studio Mode on)' : '') +
      (dskScenes.length === 0 ? ' (set HUB_CHECK_DSK_SCENES)' : '') +
      (start.sharpness < MIN_SHARPNESS ? ' (put a clip with detail in program)' : ''))
    if (!recordedOk) return

    // 3. Every scene item showing a listed source needs bounds; then add the missing filters.
    const bounds = await boundsProblems(checkClient, sources)
    for (const entry of bounds.notChecked) log(`NOTE  not checked: ${entry}`)
    for (const entry of bounds.warnings) log(`NOTE  look at this one: ${entry}`)
    if (!check('scene items of RTMP All sources have the right box', bounds.failed.length === 0,
      bounds.failed.length ? bounds.failed.join(', ') : `${sources.length} sources in every scene`)) return

    const setup = await addBlurFilters(checkClient, sources, { created: createdFilters })
    const afterSetup = await snapshotFilters(checkClient, sources)
    const missingBlur = sources.filter((s) => !afterSetup.get(s).has(BLUR_FILTER_NAME))
    const setupOn = enabledBlurSources(afterSetup).filter((s) => !(filters.get(s).get(BLUR_FILTER_NAME) === true))
    const createdBlur = createdFilters.filter((c) => c.filterName === BLUR_FILTER_NAME).length
    const createdHelper = createdFilters.filter((c) => c.filterName === HELPER_FILTER_NAME).length
    if (!check('setup created the Blur filter, disabled, on every source', !setup.refused && missingBlur.length === 0 && setupOn.length === 0,
      setup.refused ?? `created Blur on ${createdBlur}, helper on ${createdHelper}, missing on ${missingBlur.length}, newly enabled ${setupOn.length}`)) return

    const chainProblems = await blurChainProblems(checkClient, sources)
    if (!check('an enabled filter follows Blur on every source', chainProblems.length === 0,
      chainProblems.length ? chainProblems.join(', ') : `${sources.length} sources`)) return

    // 4. Blur on.
    const t0 = Date.now()
    const on = await manager.setBlur(true)
    const elapsed = Date.now() - t0
    check('setBlur(true) finished within 2 s', elapsed <= BLUR_DEADLINE_MS && on.missing.length === 0,
      `${elapsed} ms${on.missing.length ? `, no filter on ${on.missing.join(', ')}` : ''}`)

    const afterOn = await snapshotFilters(checkClient, sources)
    const actualOn = enabledBlurSources(afterOn)
    check('Blur enabled on the program sources only', JSON.stringify(actualOn) === JSON.stringify(expectedOn),
      `enabled [${actualOn.join(', ')}], expected [${expectedOn.join(', ')}]`)

    const nowScenes = await currentScenes(checkClient)
    check('program scene name unchanged', nowScenes.program === scenes.program, `"${nowScenes.program}"`)

    const dskProblems = await dskBlurProblems(checkClient, dskScenes)
    check('no DSK source has Blur enabled', dskProblems.length === 0,
      dskProblems.length ? dskProblems.join(', ') : `scenes [${dskScenes.join(', ')}]`)

    // One Studio Mode transition to the scene after its items changed, before judging the picture.
    try {
      await studioTransition(checkClient, scenes.program, TRANSITION_DEADLINE_MS, signal)
      check('Studio Mode transition to the program scene', true, `"${scenes.program}"`)
    } catch (err) {
      check('Studio Mode transition to the program scene', false, failDetail(err, signal))
      return
    }

    const blurred = await measureUntil(checkClient, scenes.program,
      (m) => m.sharpness <= start.sharpness * BLUR_RATIO && detailKept(m.tiles, start.tiles).ratio >= DETAIL_KEEP,
      Date.now() + BLUR_DEADLINE_MS)
    judgedPicture = true
    check('program picture is clearly less sharp', blurred.sharpness <= start.sharpness * BLUR_RATIO,
      `${start.sharpness.toFixed(2)} -> ${blurred.sharpness.toFixed(2)} (needs <= ${(start.sharpness * BLUR_RATIO).toFixed(2)}), ${Date.now() - t0} ms after the switch`)
    const kept = detailKept(blurred.tiles, start.tiles)
    check('program picture still fills the frame', kept.ratio >= DETAIL_KEEP,
      `detail tiles kept ${kept.kept}/${kept.total} (needs >= ${(DETAIL_KEEP * 100).toFixed(0)}%)`)

    // 5. Blur off.
    await manager.setBlur(false)
    const afterOff = enabledBlurSources(await snapshotFilters(checkClient, sources))
    check('setBlur(false) disabled every Blur filter', afterOff.length === 0, afterOff.length ? `still on: ${afterOff.join(', ')}` : '')
    const within = (v) => Math.abs(v - start.sharpness) <= start.sharpness * RESTORE_TOLERANCE
    const off = await measureUntil(checkClient, scenes.program, (m) => within(m.sharpness), Date.now() + BLUR_DEADLINE_MS)
    check('program picture sharpness restored', within(off.sharpness),
      `${start.sharpness.toFixed(2)} -> ${off.sharpness.toFixed(2)} (tolerance ${(RESTORE_TOLERANCE * 100).toFixed(0)}%)`)
  } catch (err) {
    check('check ran without an exception', false, failDetail(err, signal))
  } finally {
    // 6. Remove what was created, restore what was recorded. Restore comes first.
    try { manager.close() } catch {}
    try { await bot.close() } catch {}
    await restoreAfterRun(client, { parts: [{ recorded, sources, created: createdFilters }], check })
    if (ownStateFile) fs.rmSync(path.dirname(stateFile), { recursive: true, force: true })
    if (judgedPicture) {
      log('NOTE  look at the Program pane: the picture was judged from a scene screenshot after a Studio Mode transition; Program itself was not measured')
    }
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
  const interrupt = new AbortController()
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      console.log(`      ${sig}: stopping and restoring OBS, please wait`)
      interrupt.abort()
    })
  }
  const password = process.env.OBS_HUB_WS_PASSWORD
  const raw = new OBSWebSocket()
  const connect = () => raw.connect(address, password)
  const timeoutMs = requestTimeout(process.env.HUB_CHECK_REQUEST_TIMEOUT_MS)
  try {
    await connectWithLimit(connect, timeoutMs, interrupt.signal)
  } catch (err) {
    console.log(`FAIL  connected over obs-websocket  — ${failDetail(err, interrupt.signal)}`)
    console.log('RESULT: FAIL (0/1 steps)')
    process.exit(1)
  }
  // A lost connection ends the check's waits through the same signal as Ctrl-C, then finally restores.
  const client = connectionClient(raw, {
    reconnect: connect,
    onLost: () => interrupt.abort(Object.assign(new Error('connection lost'), { connectionLost: true })),
    timeoutMs,
  })
  let passed = false
  try {
    passed = (await run(client, { signal: interrupt.signal }))?.passed === true
  } finally {
    try { await Promise.race([raw.disconnect(), sleep(timeoutMs)]) } catch {}
  }
  process.exitCode = passed ? 0 : 1
  process.stdout.write('', () => process.exit(process.exitCode))
  setTimeout(() => process.exit(process.exitCode), 5000).unref()
}

module.exports = { runCheck, decodePng, sharpness, tileRanges, detailKept, snapshotFilters, snapshotSceneItems, restoreState,
  restoreAfterRun, findDskScenes, listMediaSources, enabledBlurSources, currentScenes, measureScene, measureUntil,
  boundsProblems, blurChainProblems, studioTransition, gate, waitFor, connectionClient, Interrupted, failDetail, main,
  envNumber, BLUR_RATIO, RESTORE_TOLERANCE, DETAIL_KEEP, DETAIL_RANGE }

if (require.main === module) {
  main()
}

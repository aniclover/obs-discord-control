// Shared restore and connection plumbing for the hub checks (blur, cover and crossfade).
// Every write a check makes is recorded first; restore puts it back, reads it back and names what is left.
'use strict'

const { BLUR_FILTER_NAME, HELPER_FILTER_NAME } = require('./hub-check-filters.cjs')

const RTMP_ALL_SCENE = 'RTMP All'
const REQUEST_TIMEOUT_MS = 5000
const RETRIES = 3
const RETRY_MS = 200
// OBS's own cursor (GetCurrentSceneTransitionCursor) survives a reconnect and is 1.0 when inactive.
// A scene transition override does not follow the selected transition's cursor, so the transition-ended event
// is waited for first, with the whole remaining deadline.
const TRANSITION_EVENT_WAIT_MS = 8000
const TRANSITION_END_WAIT_MS = 30000
const TRANSITION_POLL_MS = 50

const envNumber = (value, fallback) => {
  if (value === undefined || value === null || String(value).trim() === '') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

class Interrupted extends Error {
  constructor() { super('interrupted') }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(new Interrupted()); return }
  const onAbort = () => {
    clearTimeout(timer)
    reject(new Interrupted())
  }
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort)
    resolve()
  }, ms)
  signal?.addEventListener('abort', onAbort, { once: true })
})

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

async function waitFor(predicate, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (signal?.aborted) throw new Interrupted()
    if (await predicate()) return true
    if (Date.now() >= deadline) return false
    await sleep(100, signal)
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
  const wrappers = new Map()
  const on = (event, listener) => {
    const safe = (data) => Promise.resolve(listener(data)).catch((err) => console.log(`${event} handler: ${err?.message ?? err}`))
    let perListener = wrappers.get(listener)
    if (!perListener) { perListener = new Map(); wrappers.set(listener, perListener) }
    perListener.set(event, safe)
    listeners.push([event, safe])
    client.on(event, safe)
  }
  const off = (event, listener) => {
    const perListener = wrappers.get(listener)
    const safe = perListener?.get(event)
    if (!safe) return
    perListener.delete(event)
    if (perListener.size === 0) wrappers.delete(listener)
    const at = listeners.findIndex(([e, l]) => e === event && l === safe)
    if (at >= 0) listeners.splice(at, 1)
    client.off(event, safe)
  }
  const close = async () => {
    closed = true
    for (const [event, listener] of listeners) client.off(event, listener)
    listeners.length = 0
    wrappers.clear()
    await Promise.allSettled([...inFlight])
  }
  // The bot manager must never reconnect through this shared client: its timer gets a rejecting connect().
  const botClient = {
    call: send, on, off, disconnect() {},
    connect: () => Promise.reject(new Error('hub check client is not reconnectable')),
  }
  return { send, on, off, close, botClient }
}

// A client whose pending calls reject when the connection closes or a request goes unanswered, with one
// explicit reconnect attempt. onLost runs once on the first loss, so checks end their waits through the
// same signal as Ctrl-C. Writes unanswered at a timeout are kept: their state in OBS is unknown.
function connectionClient(client, { reconnect, onLost, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const limit = requestTimeout(timeoutMs)
  let closed = null
  let reconnectTried = false
  let transitionActive = false
  // A transition was running when the connection dropped: its end event can be missed while disconnected,
  // so after 20 s of silence the cursor check decides instead of failing the scenes as still running.
  let carried = false
  let transitionEvents = 0
  const waiters = new Set()
  const timedOut = []
  client.on?.('SceneTransitionStarted', () => { carried = false; transitionActive = true; transitionEvents++ })
  client.on?.('SceneTransitionEnded', () => { carried = false; transitionActive = false; transitionEvents++ })
  const lose = (message, timedOutLoss = false) => {
    if (closed) return
    closed = Object.assign(new Error(message), { connectionLost: true })
    carried = transitionActive
    for (const waiter of waiters) {
      if (timedOutLoss && waiter.write) timedOut.push(waiter.write)
      waiter.reject(closed)
    }
    waiters.clear()
    onLost?.()
  }
  client.on?.('ConnectionClosed', () => lose('connection closed'))
  const runRequest = (run, write, signal, onSuccess, onError) => {
    if (closed) return Promise.reject(closed)
    return new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      const waiter = { write, reject: null }
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        waiters.delete(waiter)
        fn(value)
      }
      const onAbort = () => finish(reject, new Interrupted())
      waiter.reject = (err) => finish(reject, err)
      if (signal?.aborted) { onAbort(); return }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      waiters.add(waiter)
      timer = setTimeout(() => lose(`connection lost (request timed out after ${limit} ms)`, true), limit)
      Promise.resolve().then(run).then(
        (value) => { onSuccess?.(value); finish(resolve, value) },
        (err) => { onError?.(err); finish(reject, err) }
      )
    })
  }
  const call = (request, data) => {
    const isTrigger = request === 'TriggerStudioModeTransition'
    const wasActive = transitionActive
    const before = transitionEvents
    if (isTrigger) transitionActive = true
    return runRequest(() => client.call(request, data),
      request.startsWith('Get') ? null : { request, data }, null,
      () => { if (isTrigger && transitionEvents === before) transitionActive = true },
      () => { if (isTrigger && transitionEvents === before && !wasActive) transitionActive = false })
  }
  const reidentify = (data, signal) => runRequest(() => client.reidentify(data), null, signal)
  const waitForTransition = (timeoutMs = TRANSITION_EVENT_WAIT_MS) => {
    if (!transitionActive) return Promise.resolve(true)
    return new Promise((resolve) => {
      let done = false
      const finish = (ended) => {
        if (done) return
        done = true
        clearTimeout(timer)
        client.off?.('SceneTransitionEnded', onEnd)
        client.off?.('ConnectionClosed', onClosed)
        resolve(ended)
      }
      const onEnd = () => finish(true)
      const onClosed = () => finish(false)
      const missed = carried
      const timer = setTimeout(() => {
        transitionActive = false
        carried = false
        finish(missed)
      }, missed ? Math.min(20000, timeoutMs) : timeoutMs)
      client.on?.('SceneTransitionEnded', onEnd)
      client.on?.('ConnectionClosed', onClosed)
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
  const on = (event, listener) => client.on?.(event, listener)
  const off = (event, listener) => client.off?.(event, listener)
  return {
    call, reidentify, waitForTransition, on, off, reconnectOnce, canReconnect,
    timedOutWrites: () => timedOut.slice(), disconnect() {}
  }
}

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

async function transitionCursor(client) {
  const out = await retry(() => client.call('GetCurrentSceneTransitionCursor'))
  const cursor = out?.transitionCursor
  return typeof cursor === 'number' ? cursor : 1
}

async function waitForOBSIdle(client, timeoutMs = TRANSITION_END_WAIT_MS) {
  const deadline = Date.now() + timeoutMs
  if (typeof client.waitForTransition === 'function') {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    let ended = false
    try { ended = await client.waitForTransition(remaining) } catch { ended = false }
    if (!ended) return false
  }
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    let cursor
    try {
      cursor = await transitionCursor(client)
    } catch (err) {
      if (err?.connectionLost || err instanceof Interrupted) throw err
      cursor = 1
    }
    if (cursor >= 1) return true
    await sleep(Math.min(TRANSITION_POLL_MS, Math.max(0, deadline - Date.now())))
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

// The enabled state of every scene item under "RTMP All": another client may change it during a run.
async function snapshotSceneItems(client, sceneName = RTMP_ALL_SCENE) {
  const { sceneItems } = await client.call('GetSceneItemList', { sceneName })
  return {
    sceneName,
    items: sceneItems.map((i) => ({
      sceneItemId: i.sceneItemId,
      ...(i.sourceName !== undefined ? { sourceName: i.sourceName } : {}),
      sceneItemEnabled: i.sceneItemEnabled
    }))
  }
}

async function snapshotAudio(client, sources) {
  const out = []
  for (const inputName of sources) {
    const volume = await client.call('GetInputVolume', { inputName })
    const mute = await client.call('GetInputMute', { inputName })
    out.push({ inputName, volumeDb: volume.inputVolumeDb, volumeMul: volume.inputVolumeMul, muted: mute.inputMuted })
  }
  return out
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

const sceneItemLabel = (sceneName, item) => item.sourceName !== undefined
  ? `${sceneName} item "${item.sourceName}"`
  : `${sceneName} item ${item.sceneItemId}`

async function restoreSceneItems(client, sceneName, items, { force = false, verify = true } = {}) {
  const problems = []
  const leftItems = new Map()
  const label = (item) => sceneItemLabel(sceneName, item)
  const read = async () => {
    const { sceneItems } = await retry(() => client.call('GetSceneItemList', { sceneName }))
    return new Map(sceneItems.map((i) => [i.sceneItemId, i.sceneItemEnabled]))
  }
  let current
  if (verify) {
    try {
      current = await read()
    } catch (err) {
      problems.push(`read failed: ${err?.message ?? err}`)
    }
  }
  for (const item of items) {
    if (verify && !force && current !== undefined && current.get(item.sceneItemId) === item.sceneItemEnabled) continue
    try {
      await retry(() => client.call('SetSceneItemEnabled', {
        sceneName, sceneItemId: item.sceneItemId, sceneItemEnabled: item.sceneItemEnabled
      }))
    } catch (err) {
      problems.push(`${label(item)}: ${err?.message ?? err}`)
      if (!leftItems.has(item.sceneItemId)) {
        leftItems.set(item.sceneItemId, `${label(item)} (enabled ${item.sceneItemEnabled}, not set)`)
      }
    }
  }
  if (verify) {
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
  }
  return { problems, left: [...leftItems.values()] }
}

const silent = (item) => item.volumeMul === 0 || item.volumeDb <= -100

function compareAudio(entries, current) {
  const mismatches = []
  for (const item of entries) {
    const got = current.get(item.inputName)
    if (!got) {
      mismatches.push(`${item.inputName}: no reading`)
      continue
    }
    const faderOk = silent(item) ? got.volumeMul === 0 : Math.abs(got.volumeDb - item.volumeDb) <= 0.05
    if (!faderOk) {
      mismatches.push(`${item.inputName}: fader ${got.volumeDb} dB / mul ${got.volumeMul}, expected ${item.volumeDb} dB / mul ${item.volumeMul}`)
    }
    if (got.muted !== item.muted) {
      mismatches.push(`${item.inputName}: mute ${got.muted}, expected ${item.muted}`)
    }
  }
  return mismatches
}

async function restoreAudio(client, entries, { force = false, verify = true } = {}) {
  const problems = []
  const leftAudio = new Map()
  const read = async (inputName) => {
    const volume = await retry(() => client.call('GetInputVolume', { inputName }))
    const mute = await retry(() => client.call('GetInputMute', { inputName }))
    return { volumeDb: volume.inputVolumeDb, volumeMul: volume.inputVolumeMul, muted: mute.inputMuted }
  }
  for (const item of entries) {
    const { inputName } = item
    let current
    if (verify) {
      try {
        current = await read(inputName)
      } catch (err) {
        problems.push(`read failed: ${inputName}: ${err?.message ?? err}`)
      }
    }
    const wantSilent = silent(item)
    const faderDiffers = !verify || !current ||
      (wantSilent ? current.volumeMul !== 0 : Math.abs(current.volumeDb - item.volumeDb) > 0.05)
    if (force || faderDiffers) {
      try {
        if (wantSilent) await retry(() => client.call('SetInputVolume', { inputName, inputVolumeMul: 0 }))
        else await retry(() => client.call('SetInputVolume', { inputName, inputVolumeDb: item.volumeDb }))
      } catch (err) {
        problems.push(`${inputName}: ${err?.message ?? err}`)
        if (!leftAudio.has(inputName)) leftAudio.set(inputName, `${inputName} fader (not set)`)
      }
    }
    if (!verify || force || !current || current.muted !== item.muted) {
      try {
        await retry(() => client.call('SetInputMute', { inputName, inputMuted: item.muted }))
      } catch (err) {
        problems.push(`${inputName}: ${err?.message ?? err}`)
        if (!leftAudio.has(inputName)) leftAudio.set(inputName, `${inputName} OBS mute (not set)`)
      }
    }
  }
  if (verify) {
    try {
      const current = new Map()
      for (const item of entries) current.set(item.inputName, await read(item.inputName))
      const mismatches = compareAudio(entries, current)
      for (const mismatch of mismatches) problems.push(mismatch)
      for (const item of entries) {
        const got = current.get(item.inputName)
        const faderOk = silent(item) ? got.volumeMul === 0 : Math.abs(got.volumeDb - item.volumeDb) <= 0.05
        if (!faderOk) leftAudio.set(item.inputName, `${item.inputName} fader (${got.volumeDb} dB)`)
        else if (got.muted !== item.muted) leftAudio.set(item.inputName, `${item.inputName} OBS mute (${got.muted})`)
      }
    } catch (err) {
      problems.push(`not verified: ${err?.message ?? err}`)
      for (const item of entries) {
        if (!leftAudio.has(item.inputName)) leftAudio.set(item.inputName, `${item.inputName} (not verified)`)
      }
    }
  }
  return { problems, left: [...leftAudio.values()] }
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
// then put the program and preview scenes back, the RTMP All scene items and the audio levels. A failure leaves
// an explicit list of what is still changed. A write that timed out may still land after the restore reads
// OBS: undo filters, items and audio blindly; scenes are only rewritten when they differ, and no affected
// restore is called clean.
async function restoreState(client, { recorded, sources, created = [], timedOut = [], transitionWaitMs = TRANSITION_END_WAIT_MS }) {
  const steps = []
  const step = (name, ok, detail = '') => steps.push({ name, ok, detail })
  const left = []
  const anyTimedOut = timedOut.length > 0
  const filterTimedOut = timedOut.filter((w) => FILTER_WRITES.has(w.request))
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
    const want = recorded.scenes
    const byHand = `set program "${want.program}"${want.preview ? ` and preview "${want.preview}"` : ''} by hand`
    const failScenes = (detail) => {
      step('program and preview scenes restored', false, detail)
      left.push(`scene program "${want.program}" (set by hand)`)
      if (want.preview) left.push(`scene preview "${want.preview}" (set by hand)`)
    }
    try {
      if (!await waitForOBSIdle(client, transitionWaitMs)) {
        failScenes(`transition still running after ${transitionWaitMs} ms; ${byHand}`)
      } else {
        let now = await retry(() => currentScenes(client))
        let programSettled = true
        if (now.program !== want.program) {
          await retry(() => client.call('SetCurrentProgramScene', { sceneName: want.program }))
          programSettled = await waitForOBSIdle(client, transitionWaitMs)
        }
        if (!programSettled) {
          failScenes(`transition still running after ${transitionWaitMs} ms; ${byHand}`)
        } else {
          now = await retry(() => currentScenes(client))
          if (want.preview && now.preview !== want.preview) {
            await retry(() => client.call('SetCurrentPreviewScene', { sceneName: want.preview }))
          }
          const after = await retry(() => currentScenes(client))
          const scenesOk = after.program === want.program && (!want.preview || after.preview === want.preview)
          const ok = scenesOk && !anyTimedOut
          step('program and preview scenes restored', ok,
            `program "${after.program}", preview "${after.preview}"` +
            (scenesOk && anyTimedOut ? ', a timed-out write may still take effect: check it' : ''))
          if (!scenesOk) {
            if (after.program !== want.program) {
              left.push(`scene program "${after.program}" (expected "${want.program}")`)
            }
            if (want.preview && after.preview !== want.preview) {
              left.push(`scene preview "${after.preview}" (expected "${want.preview}")`)
            }
          }
        }
      }
    } catch (err) {
      step('program and preview scenes restored', false, err?.message ?? String(err))
      left.push(`scene program "${want.program}" (not verified)`)
      if (want.preview) left.push(`scene preview "${want.preview}" (not verified)`)
    }
  }

  if (recorded?.sceneItems) {
    const { sceneName, items } = recorded.sceneItems
    const force = sceneItemTimedOut.length > 0
    let result
    try {
      result = await restoreSceneItems(client, sceneName, items, { force, verify: true })
    } catch (err) {
      result = { problems: [err?.message ?? String(err)], left: items.map((item) => `${sceneItemLabel(sceneName, item)} (not verified)`) }
    }
    const verified = result.problems.every((p) => p.startsWith('read failed'))
    const detail = !verified ? result.problems.join('; ')
      : anyTimedOut ? 'a timed-out write may still take effect: check it'
        : `${items.length} items in "${sceneName}"`
    step(`${sceneName} scene items restored`, verified && !anyTimedOut, detail)
    for (const entry of result.left) left.push(entry)
  }

  if (recorded?.audio) {
    const force = audioTimedOut.length > 0
    let result
    try {
      result = await restoreAudio(client, recorded.audio, { force, verify: true })
    } catch (err) {
      result = { problems: [err?.message ?? String(err)], left: recorded.audio.map((item) => `${item.inputName} (not verified)`) }
    }
    const verified = result.problems.every((p) => p.startsWith('read failed'))
    const detail = !verified ? result.problems.join('; ')
      : anyTimedOut ? 'a timed-out write may still take effect: check it'
        : `${recorded.audio.length} inputs`
    step('faders and OBS mute restored', verified && !anyTimedOut, detail)
    for (const entry of result.left) left.push(entry)
  }

  if (left.length > 0) step('still changed in OBS', false, left.join('; '))
  return steps
}

// One restore path for the checks: reconnect once after a lost connection, then restore every part and report.
// A part is either recorded state for restoreState, or { restore: (client, timedOut) => steps } for check-specific
// state such as media playback. If the connection drops during the restore and the reconnect was not used yet,
// reconnect and run the restore again.
async function restoreOnce(client, parts, timedOut = []) {
  const steps = []
  for (const part of parts) {
    try {
      if (typeof part.restore === 'function') {
        const out = await part.restore(client, timedOut)
        steps.push(...(Array.isArray(out) ? out : [out]))
      } else {
        steps.push(...await restoreState(client, { ...part, timedOut }))
      }
    } catch (err) {
      steps.push({ name: part.name ?? 'restore ran without an exception', ok: false, detail: err?.message ?? String(err) })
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

module.exports = {
  RTMP_ALL_SCENE, REQUEST_TIMEOUT_MS, envNumber, Interrupted, sleep, failDetail, requestTimeout,
  connectWithLimit, waitFor, gate, connectionClient, retry, currentScenes, snapshotSceneItems, snapshotAudio,
  restoreSceneItems, restoreAudio, compareAudio, describeWrite, restoreState, restoreOnce, restoreAfterRun,
  FILTER_WRITES, SCENE_WRITES, SCENE_ITEM_WRITES, AUDIO_WRITES
}

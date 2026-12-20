// A fake obs-websocket v5 server: a local WebSocket that speaks the real
// Hello (op 0) / Identify (op 1) / Identified (op 2) / Event (op 5) /
// Request (op 6) / RequestResponse (op 7) protocol (both the obswebsocket.json
// and obswebsocket.msgpack subprotocols; obs-websocket-js uses msgpack on Node), backed by a tiny in-memory
// model of scenes, inputs and media state. Everything here is synthetic.
const { WebSocketServer } = require('ws')
const { encode, decode } = require('@msgpack/msgpack')

const OP = { Hello: 0, Identify: 1, Identified: 2, Event: 5, Request: 6, RequestResponse: 7 }

class RequestError extends Error {
  constructor(code, comment) {
    super(comment)
    this.code = code
  }
}

function defaultModel() {
  return {
    program: 'Scene A',
    preview: 'Scene B',
    studioMode: true,
    // `items` are scene items; only ffmpeg_source items are treated as media sources by the bot
    scenes: [
      { sceneName: 'RTMP All', items: [
        { sceneItemId: 1, sourceName: 'stream-a', inputKind: 'ffmpeg_source', enabled: true },
        { sceneItemId: 2, sourceName: 'stream-b', inputKind: 'ffmpeg_source', enabled: true },
        { sceneItemId: 3, sourceName: 'stream-c', inputKind: 'ffmpeg_source', enabled: true },
      ] },
      { sceneName: 'Scene A', items: [
        { sceneItemId: 10, sourceName: 'stream-a', inputKind: 'ffmpeg_source', enabled: true },
        { sceneItemId: 11, sourceName: 'overlay', inputKind: 'browser_source', enabled: true },
      ] },
      { sceneName: 'Scene B', items: [
        { sceneItemId: 20, sourceName: 'stream-b', inputKind: 'ffmpeg_source', enabled: true },
      ] },
      { sceneName: 'Scene C', items: [
        { sceneItemId: 30, sourceName: 'stream-c', inputKind: 'ffmpeg_source', enabled: true },
      ] },
    ],
    inputs: {
      'stream-a': { volumeDb: -6, muted: false, settings: { is_local_file: false, input: 'rtmp://example.invalid/live/a' }, mediaState: 'OBS_MEDIA_STATE_PLAYING', transform: { sourceWidth: 1920, sourceHeight: 1080 } },
      'stream-b': { volumeDb: -12, muted: false, settings: { is_local_file: false, input: 'rtmp://example.invalid/live/b' }, mediaState: 'OBS_MEDIA_STATE_PAUSED', transform: { sourceWidth: 1000, sourceHeight: 500 } },
      'stream-c': { volumeDb: -20, muted: true, settings: { is_local_file: true, local_file: '/synthetic/c.mp4' }, mediaState: 'OBS_MEDIA_STATE_STOPPED', transform: { sourceWidth: 1900, sourceHeight: 1000 } },
      overlay: { volumeDb: 0, muted: false, settings: {}, mediaState: 'OBS_MEDIA_STATE_NONE', transform: { sourceWidth: 100, sourceHeight: 100 } },
    },
  }
}

function send(ws, message) {
  ws.send(ws.protocol === 'obswebsocket.msgpack' ? encode(message) : JSON.stringify(message))
}

class FakeObsServer {
  constructor(overrides = {}) {
    this.model = Object.assign(defaultModel(), overrides)
    /** Every request received, in order: { requestType, requestData } */
    this.requests = []
    /** Number of completed Identify handshakes (one per successful connection). */
    this.identifyCount = 0
    this.port = null
    this.#failures = new Map()
    this.#clients = new Set()
  }

  #wss = null
  #failures
  #clients

  get url() {
    return `ws://127.0.0.1:${this.port}`
  }

  /** Requests of one type, optionally filtered by a data predicate. */
  requestsOf(type, predicate = () => true) {
    return this.requests.filter((r) => r.requestType === type && predicate(r.requestData ?? {}))
  }

  /** Make a request type fail with an obs-websocket error code (e.g. 506 = not in studio mode). */
  failRequest(type, code, comment = 'synthetic failure') {
    this.#failures.set(type, { code, comment })
  }

  start(port = this.port ?? 0) {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: '127.0.0.1',
        port,
        // obs-websocket-js offers a subprotocol and requires the server to echo one back
        handleProtocols: (protocols) => {
          for (const wanted of ['obswebsocket.msgpack', 'obswebsocket.json']) if (protocols.has(wanted)) return wanted
          return false
        },
      })
      wss.once('error', reject)
      wss.once('listening', () => {
        this.#wss = wss
        this.port = wss.address().port
        wss.on('connection', (ws) => this.#onConnection(ws))
        resolve(this.port)
      })
    })
  }

  /** Close the listening socket and kill every client connection. */
  async stop() {
    const wss = this.#wss
    this.#wss = null
    this.dropClients()
    if (wss) await new Promise((resolve) => wss.close(resolve))
  }

  /** Simulate OBS going away mid-session: kill all client sockets but keep listening. */
  dropClients() {
    for (const ws of this.#clients) ws.terminate()
    this.#clients.clear()
  }

  get clientCount() {
    return this.#clients.size
  }

  /** Push an event (op 5) to every identified client. */
  emitEvent(eventType, eventData = {}) {
    for (const ws of this.#clients) send(ws, { op: OP.Event, d: { eventType, eventIntent: 1, eventData } })
  }

  scene(name) {
    return this.model.scenes.find((s) => s.sceneName === name)
  }

  input(name) {
    return this.model.inputs[name]
  }

  #onConnection(ws) {
    send(ws, { op: OP.Hello, d: { obsWebSocketVersion: '5.5.0', rpcVersion: 1 } }) // no `authentication`: no password
    ws.on('message', (raw) => {
      const msg = ws.protocol === 'obswebsocket.msgpack' ? decode(raw) : JSON.parse(raw.toString())
      if (msg.op === OP.Identify) {
        this.#clients.add(ws)
        this.identifyCount++
        send(ws, { op: OP.Identified, d: { negotiatedRpcVersion: 1 } })
      } else if (msg.op === OP.Request) {
        this.#onRequest(ws, msg.d)
      }
    })
    ws.on('close', () => this.#clients.delete(ws))
    ws.on('error', () => {})
  }

  #onRequest(ws, { requestType, requestId, requestData }) {
    this.requests.push({ requestType, requestData })
    let status = { result: true, code: 100 }
    let responseData
    try {
      const failure = this.#failures.get(requestType)
      if (failure) throw new RequestError(failure.code, failure.comment)
      responseData = this.#handle(requestType, requestData ?? {})
    } catch (err) {
      if (!(err instanceof RequestError)) throw err
      status = { result: false, code: err.code, comment: err.message }
    }
    send(ws, { op: OP.RequestResponse, d: { requestType, requestId, requestStatus: status, responseData } })
  }

  #sceneOrThrow(name) {
    const scene = this.scene(name)
    if (!scene) throw new RequestError(600, `No scene named ${name}`)
    return scene
  }

  #inputOrThrow(name) {
    const input = this.input(name)
    if (!input) throw new RequestError(600, `No input named ${name}`)
    return input
  }

  #handle(type, data) {
    const m = this.model
    switch (type) {
      case 'GetSceneList':
        return {
          currentProgramSceneName: m.program,
          currentPreviewSceneName: m.studioMode ? m.preview : null,
          scenes: m.scenes.map((s, sceneIndex) => ({ sceneIndex, sceneName: s.sceneName })),
        }
      case 'GetCurrentProgramScene':
        return { sceneName: m.program, currentProgramSceneName: m.program }
      case 'GetCurrentPreviewScene':
        if (!m.studioMode) throw new RequestError(506, 'Studio mode is not active')
        return { sceneName: m.preview, currentPreviewSceneName: m.preview }
      case 'SetCurrentPreviewScene':
        this.#sceneOrThrow(data.sceneName)
        m.preview = data.sceneName
        this.emitEvent('CurrentPreviewSceneChanged', { sceneName: m.preview })
        return undefined
      case 'TriggerStudioModeTransition':
        m.program = m.preview
        this.emitEvent('CurrentProgramSceneChanged', { sceneName: m.program })
        return undefined
      case 'GetSceneItemList':
        return {
          sceneItems: this.#sceneOrThrow(data.sceneName).items.map((i) => ({
            sceneItemId: i.sceneItemId, sourceName: i.sourceName, inputKind: i.inputKind, sceneItemEnabled: i.enabled,
          })),
        }
      case 'SetSceneItemEnabled': {
        const item = this.#sceneOrThrow(data.sceneName).items.find((i) => i.sceneItemId === data.sceneItemId)
        if (!item) throw new RequestError(600, 'No such scene item')
        item.enabled = data.sceneItemEnabled
        return undefined
      }
      case 'GetSceneItemTransform': {
        const item = this.#sceneOrThrow(data.sceneName).items.find((i) => i.sceneItemId === data.sceneItemId)
        if (!item) throw new RequestError(600, 'No such scene item')
        return { sceneItemTransform: { ...this.#inputOrThrow(item.sourceName).transform } }
      }
      case 'SetSceneItemTransform': {
        const item = this.#sceneOrThrow(data.sceneName).items.find((i) => i.sceneItemId === data.sceneItemId)
        if (!item) throw new RequestError(600, 'No such scene item')
        Object.assign(this.#inputOrThrow(item.sourceName).transform, data.sceneItemTransform)
        return undefined
      }
      case 'GetInputVolume': {
        const db = this.#inputOrThrow(data.inputName).volumeDb
        return { inputVolumeDb: db, inputVolumeMul: Math.pow(10, db / 20) }
      }
      case 'SetInputVolume': {
        const input = this.#inputOrThrow(data.inputName)
        input.volumeDb = data.inputVolumeDb
        this.emitEvent('InputVolumeChanged', { inputName: data.inputName, inputVolumeDb: input.volumeDb, inputVolumeMul: Math.pow(10, input.volumeDb / 20) })
        return undefined
      }
      case 'GetInputMute':
        return { inputMuted: this.#inputOrThrow(data.inputName).muted }
      case 'SetInputMute': {
        const input = this.#inputOrThrow(data.inputName)
        input.muted = data.inputMuted
        this.emitEvent('InputMuteStateChanged', { inputName: data.inputName, inputMuted: input.muted })
        return undefined
      }
      case 'GetInputSettings':
        return { inputSettings: { ...this.#inputOrThrow(data.inputName).settings }, inputKind: 'ffmpeg_source' }
      case 'SetInputSettings':
        Object.assign(this.#inputOrThrow(data.inputName).settings, data.inputSettings)
        return undefined
      case 'GetMediaInputStatus':
        return { mediaState: this.#inputOrThrow(data.inputName).mediaState }
      case 'TriggerMediaInputAction': {
        const input = this.#inputOrThrow(data.inputName)
        const next = {
          OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY: 'OBS_MEDIA_STATE_PLAYING',
          OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE: 'OBS_MEDIA_STATE_PAUSED',
          OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART: 'OBS_MEDIA_STATE_PLAYING',
        }[data.mediaAction]
        if (next) input.mediaState = next
        return undefined
      }
      case 'TriggerHotkeyByKeySequence':
        return undefined
      default:
        throw new RequestError(204, `Unknown request type ${type}`)
    }
  }
}

module.exports = { FakeObsServer }

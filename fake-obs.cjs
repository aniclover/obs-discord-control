// Fake OBS client shared by the unit tests: scenes with items, per-source filters, stream/record status,
// scene screenshots, events. No network.
// Also models audio inputs (volume, mute, settings, media state) and scene-item transforms. test/fakes/obs-server.cjs
// serves this same model over a real obs-websocket v5 socket, so there is one fake OBS, not two.
const { EventEmitter } = require('node:events')
const zlib = require('node:zlib')

const SRC = (name) => ({ sourceName: name, inputKind: 'ffmpeg_source', sceneItemId: 1, sceneItemEnabled: true,
  sceneItemTransform: { boundsType: 'OBS_BOUNDS_STRETCH' } })

/** 8-bit grayscale-as-RGB PNG from a (x, y) => 0..255 function. */
function encodePng(width, height, pixel) {
  const raw = Buffer.alloc(height * (1 + width * 3))
  let o = 0
  for (let y = 0; y < height; y++) {
    raw[o++] = 0
    for (let x = 0; x < width; x++) {
      const v = pixel(x, y)
      raw[o++] = v; raw[o++] = v; raw[o++] = v
    }
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])), 0)
    return Buffer.concat([head, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ])
}

/** An ffmpeg input as the audio tests see it. */
const INPUT = (volumeDb, extra = {}) => ({
  volumeDb, muted: false, mediaState: 'OBS_MEDIA_STATE_PLAYING',
  settings: { is_local_file: false }, transform: { sourceWidth: 1920, sourceHeight: 1080 }, ...extra })

const SILENT_DB = -100 // obs-websocket reports a fader at -inf as -100 dB and rejects anything lower

const SHARP_PNG = encodePng(32, 18, (x, y) => ((x + y) % 2 ? 255 : 0))
const SOFT_PNG = encodePng(32, 18, (x) => Math.round(x * 4))
const dataUri = (png) => 'data:image/png;base64,' + png.toString('base64')

class FakeObs extends EventEmitter {
  constructor() {
    super()
    this.scenes = {
      'RTMP All': [SRC('RTMP 1'), SRC('RTMP 2'), SRC('REC 1')],
      'Scene A': [SRC('RTMP 1'), { sourceName: 'Header', inputKind: 'image_source', sceneItemEnabled: true }],
      'Scene B': [SRC('RTMP 2')],
      'DSK 1': [{ sourceName: 'Header', inputKind: 'image_source', sceneItemEnabled: true }],
    }
    // Distinct scene item ids within each scene, so SetSceneItemEnabled/Transform can find their item.
    for (const items of Object.values(this.scenes)) items.forEach((item, i) => { item.sceneItemId = i + 1 })
    this.program = 'Scene A'
    this.preview = 'Scene B'
    this.studioMode = true
    this.inputs = {
      'RTMP 1': INPUT(-6),
      'RTMP 2': INPUT(-12, { mediaState: 'OBS_MEDIA_STATE_PAUSED', transform: { sourceWidth: 1000, sourceHeight: 500 } }),
      'REC 1': INPUT(-20, { mediaState: 'OBS_MEDIA_STATE_STOPPED', settings: { is_local_file: true, local_file: '/synthetic/rec1.mp4' } }),
    }
    this.streaming = false
    this.recording = false
    this.filters = { 'RTMP 1': { Blur: false }, 'RTMP 2': { Blur: false }, 'REC 1': { Blur: false } }
    this.log = []
    this.delayMs = 0
    this.mediaDelayMs = 0
    this.failIf = null // (req, data) => true makes that call throw a non-"missing" OBS error
  }
  async call(req, data = {}) {
    this.log.push([req, data])
    if (this.delayMs) await new Promise(r => setTimeout(r, this.delayMs))
    if (this.failIf && this.failIf(req, data)) {
      throw Object.assign(new Error('500 request failed'), { code: 500 })
    }
    switch (req) {
      case 'GetSceneItemList': return { sceneItems: structuredClone(this.scenes[data.sceneName]) } // fresh objects, as over the wire
      case 'GetSceneList': return { scenes: Object.keys(this.scenes).map(sceneName => ({ sceneName })) }
      case 'GetCurrentProgramScene': return { currentProgramSceneName: this.program }
      case 'GetCurrentPreviewScene':
        if (!this.studioMode) throw Object.assign(new Error('506 studio mode is not active'), { code: 506 })
        return { currentPreviewSceneName: this.preview }
      case 'SetCurrentProgramScene': this.program = data.sceneName; return {}
      case 'SetCurrentPreviewScene':
        this.#scene(data.sceneName)
        this.preview = data.sceneName
        this.#event('CurrentPreviewSceneChanged', { sceneName: this.preview })
        return {}
      case 'TriggerStudioModeTransition':
        this.program = this.preview
        this.#event('CurrentProgramSceneChanged', { sceneName: this.program })
        return {}
      case 'SetSceneItemEnabled': this.#item(data).sceneItemEnabled = data.sceneItemEnabled; return {}
      case 'GetSceneItemId': {
        const item = this.#scene(data.sceneName).find(i => i.sourceName === data.sourceName)
        if (!item) throw this.#notFound('scene item')
        return { sceneItemId: item.sceneItemId }
      }
      case 'GetSceneItemTransform': {
        // An item that is not an audio input carries its own transform.
        const item = this.#item(data)
        return { sceneItemTransform: { ...(item.transform ?? this.#input(item.sourceName).transform) } }
      }
      case 'SetSceneItemTransform':
        Object.assign(this.#input(this.#item(data).sourceName).transform, data.sceneItemTransform)
        return {}
      case 'GetInputVolume': {
        const db = this.#input(data.inputName).volumeDb
        return { inputVolumeDb: db, inputVolumeMul: db <= SILENT_DB ? 0 : Math.pow(10, db / 20) }
      }
      case 'SetInputVolume': {
        const input = this.#input(data.inputName)
        // Mul 0 is -inf (reported as -100 dB); a dB value below -100 is out of range, as in obs-websocket
        const db = data.inputVolumeMul === 0 ? SILENT_DB : data.inputVolumeDb
        if (!(db >= SILENT_DB && db <= 26)) throw Object.assign(new Error('300 volume out of range'), { code: 300 })
        input.volumeDb = db
        this.#event('InputVolumeChanged', { inputName: data.inputName, inputVolumeDb: db, inputVolumeMul: db <= SILENT_DB ? 0 : Math.pow(10, db / 20) })
        return {}
      }
      case 'GetInputMute': return { inputMuted: this.#input(data.inputName).muted }
      case 'SetInputMute':
        this.#input(data.inputName).muted = data.inputMuted
        this.#event('InputMuteStateChanged', { inputName: data.inputName, inputMuted: data.inputMuted })
        return {}
      case 'GetInputSettings': return { inputSettings: { ...this.#input(data.inputName).settings }, inputKind: 'ffmpeg_source' }
      case 'SetInputSettings': Object.assign(this.#input(data.inputName).settings, data.inputSettings); return {}
      case 'GetMediaInputStatus': return { mediaState: this.#input(data.inputName).mediaState }
      case 'TriggerMediaInputAction': {
        const next = {
          OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY: 'OBS_MEDIA_STATE_PLAYING',
          OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PAUSE: 'OBS_MEDIA_STATE_PAUSED',
          OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART: 'OBS_MEDIA_STATE_PLAYING',
        }[data.mediaAction]
        if (!next) return {}
        const input = this.#input(data.inputName)
        const apply = () => {
          input.mediaState = next
          this.#event('MediaInputActionTriggered', { inputName: data.inputName, mediaAction: data.mediaAction })
        }
        // OBS queues the action: with mediaDelayMs the request is accepted while the state is still the old one.
        if (this.mediaDelayMs) setTimeout(apply, this.mediaDelayMs)
        else apply()
        return {}
      }
      case 'GetCurrentSceneTransition': return { transitionName: 'Fade', transitionFixed: false, transitionDuration: 50 }
      case 'GetStreamStatus': return { outputActive: this.streaming }
      case 'GetRecordStatus': return { outputActive: this.recording }
      case 'GetSourceFilterList':
        return { filters: Object.entries(this.filters[data.sourceName] || {}).map(([filterName, filterEnabled], filterIndex) =>
          ({ filterName, filterEnabled, filterIndex, filterKind: 'scale_filter', filterSettings: {} })) }
      case 'CreateSourceFilter':
        this.filters[data.sourceName] ??= {}
        this.filters[data.sourceName][data.filterName] = true
        return {}
      case 'RemoveSourceFilter':
        delete this.filters[data.sourceName]?.[data.filterName]
        return {}
      case 'SetSourceFilterEnabled': {
        const f = this.filters[data.sourceName]
        if (!f || !(data.filterName in f)) throw Object.assign(new Error('600 filter not found'), { code: 600 })
        f[data.filterName] = data.filterEnabled
        return {}
      }
      case 'SetSourceFilterIndex': {
        const f = this.filters[data.sourceName]
        if (!f || !(data.filterName in f)) throw Object.assign(new Error('600 filter not found'), { code: 600 })
        const entries = Object.entries(f)
        const [entry] = entries.splice(entries.findIndex(([name]) => name === data.filterName), 1)
        entries.splice(Math.min(data.filterIndex, entries.length), 0, entry)
        this.filters[data.sourceName] = Object.fromEntries(entries)
        return {}
      }
      case 'GetSourceScreenshot': {
        const blurred = (this.scenes[data.sourceName] || []).some(i => this.filters[i.sourceName]?.Blur)
        return { imageData: dataUri(blurred ? SOFT_PNG : SHARP_PNG) }
      }
      default: return {}
    }
  }
  /** Notifies the websocket server wrapper; deliberately not an event ObsManager listens to. */
  #event(eventType, eventData) { this.emit('obsEvent', eventType, eventData) }
  #notFound(what) { return Object.assign(new Error(`600 ${what} not found`), { code: 600 }) }
  #scene(name) { if (!this.scenes[name]) throw this.#notFound(`scene ${name}`); return this.scenes[name] }
  #input(name) { if (!this.inputs[name]) throw this.#notFound(`input ${name}`); return this.inputs[name] }
  #item({ sceneName, sceneItemId }) {
    const item = this.#scene(sceneName).find(i => i.sceneItemId === sceneItemId)
    if (!item) throw this.#notFound('scene item')
    return item
  }
  count(req) { return this.log.filter(([r]) => r === req).length }
  enabled() { return Object.fromEntries(Object.entries(this.filters).map(([k, v]) => [k, v.Blur])) }
}

module.exports = { FakeObs, SRC, INPUT, SILENT_DB, encodePng, dataUri, SHARP_PNG, SOFT_PNG }

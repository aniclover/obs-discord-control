// Fake OBS client shared by the unit tests: scenes with items, per-source filters, stream/record status,
// scene screenshots, events. No network.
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
    this.program = 'Scene A'
    this.preview = 'Scene B'
    this.streaming = false
    this.recording = false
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
      case 'GetCurrentPreviewScene': return { currentPreviewSceneName: this.preview }
      case 'SetCurrentProgramScene': this.program = data.sceneName; return {}
      case 'SetCurrentPreviewScene': this.preview = data.sceneName; return {}
      case 'GetInputVolume': return { inputVolumeDb: -10 }
      case 'GetInputMute': return { inputMuted: false }
      case 'GetInputSettings': return { inputSettings: { is_local_file: false } }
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
      case 'GetSourceScreenshot': {
        const blurred = (this.scenes[data.sourceName] || []).some(i => this.filters[i.sourceName]?.Blur)
        return { imageData: dataUri(blurred ? SOFT_PNG : SHARP_PNG) }
      }
      default: return {}
    }
  }
  count(req) { return this.log.filter(([r]) => r === req).length }
  enabled() { return Object.fromEntries(Object.entries(this.filters).map(([k, v]) => [k, v.Blur])) }
}

module.exports = { FakeObs, SRC, encodePng, dataUri, SHARP_PNG, SOFT_PNG }

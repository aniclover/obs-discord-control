// Polls the app's cover endpoint and hands its answer to the blur switch (ObsManager.setCoverState).
// The cover never touches OBS itself: it only calls setBlur through the manager.

const DEFAULT_TIMEOUT_SECS = 1.5
const DEFAULT_OUTAGE_NOTICE_SECS = 30
const BACKOFF_MAX_MS = 10000
// The endpoint's text is posted only if it is a timestamp: a wrong URL could echo the request headers back.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})?$/

function formatDuration(ms) {
  const secs = Math.max(0, Math.floor(ms / 1000))
  if (secs < 60) return `${secs} s`
  const mins = Math.floor(secs / 60)
  const rest = secs % 60
  if (mins < 60) return rest ? `${mins} min ${rest} s` : `${mins} min`
  const hours = Math.floor(mins / 60)
  const restMins = mins % 60
  return restMins ? `${hours} h ${restMins} min` : `${hours} h`
}

function staleSince(checkedAt) {
  if (!TIMESTAMP.test(checkedAt)) return 'unknown'
  const ms = Date.parse(checkedAt)
  if (!Number.isFinite(ms)) return 'unknown'
  return `<t:${Math.floor(ms / 1000)}:t>`
}

module.exports.CoverWatcher = class {
  #url
  #token
  #intervalMs
  #timeoutMs
  #outageNoticeMs = DEFAULT_OUTAGE_NOTICE_SECS * 1000
  #obs
  #post
  #timer = null
  #outageTimer = null
  #running = false
  #started = false
  #noticePosted = false
  #lastGoodAt = Date.now()
  #failures = 0
  #lastBlur = false
  #lastMute = false

  /**
   * @param nconf config with unison_cover_url, unison_cover_token, cover_poll_secs (default 2),
   *   cover_outage_notice_secs (default 30)
   * @param obs ObsManager
   * @param post async (text) => void; posts a line in the control channel
   */
  constructor(nconf, obs, post) {
    this.#url = nconf.get('unison_cover_url') || null
    this.#token = nconf.get('unison_cover_token') || ''
    this.#intervalMs = (Number(nconf.get('cover_poll_secs')) || 2) * 1000
    this.#timeoutMs = (Number(nconf.get('cover_timeout_secs')) || DEFAULT_TIMEOUT_SECS) * 1000
    const rawOutageNotice = nconf.get('cover_outage_notice_secs')
    const outageNotice = rawOutageNotice === null || rawOutageNotice === undefined || String(rawOutageNotice).trim() === ''
      ? DEFAULT_OUTAGE_NOTICE_SECS : Number(rawOutageNotice)
    if (Number.isFinite(outageNotice) && outageNotice >= 0) this.#outageNoticeMs = outageNotice * 1000
    this.#obs = obs
    this.#post = post
    this.#lastBlur = obs.blurOn
    this.#lastMute = obs.muteOn
    obs.coverConfigured = !!this.#url
  }

  get enabled() { return !!this.#url }

  start() {
    if (!this.#url || this.#running) return
    this.#running = true
    this.#started = true
    this.#failures = 0
    this.#noticePosted = false
    clearTimeout(this.#outageTimer)
    this.#outageTimer = null
    this.#lastGoodAt = Date.now()
    const loop = async () => {
      await this.poll()
      if (this.#running) this.#timer = setTimeout(loop, this.#delayMs())
    }
    loop()
  }

  #delayMs() {
    if (this.#failures === 0) return this.#intervalMs
    return Math.max(this.#intervalMs, Math.min(BACKOFF_MAX_MS, this.#intervalMs * 2 ** this.#failures))
  }

  stop() {
    this.#running = false
    clearTimeout(this.#timer)
    clearTimeout(this.#outageTimer)
    this.#outageTimer = null
    this.#obs.noteCoverUnavailable?.()
  }

  async #say(text) {
    try { await this.#post(text) } catch (err) { console.log('Cover post failed: '+err) }
  }

  #armOutageNotice() {
    if (this.#outageTimer || this.#noticePosted) return
    const remaining = Math.max(0, this.#lastGoodAt + this.#outageNoticeMs - Date.now())
    this.#outageTimer = setTimeout(() => {
      this.#outageTimer = null
      this.#postOutageNotice()
    }, remaining)
  }

  async #postOutageNotice() {
    if (this.#started && !this.#running) return
    if (this.#noticePosted) return
    this.#noticePosted = true
    const lasted = formatDuration(Date.now() - this.#lastGoodAt)
    await this.#say(`⚠️ The copyright watch is not working (no answer for ${lasted}). Blur and Mute stay as they are. Watch YouTube Studio yourself and use the buttons. I will post here when it is back.`)
  }

  /** One poll. Never throws. */
  async poll() {
    if (!this.#url) return
    // Failure text is fixed or a status code: never an error message, which can echo the token.
    let body
    let failure = null
    try {
      const res = await fetch(this.#url, {
        headers: { Authorization: `Bearer ${this.#token}` },
        signal: AbortSignal.timeout(this.#timeoutMs)
      })
      if (!res.ok) {
        failure = `HTTP ${res.status}`
      } else {
        body = await res.json()
        if (typeof body?.cover !== 'boolean') failure = 'unexpected answer'
      }
    } catch (err) {
      failure = err?.name === 'TimeoutError' ? 'timed out' : 'no answer'
    }
    if (this.#started && !this.#running) return // stopped mid-poll: act on nothing
    if (failure) {
      this.#failures++
      this.#obs.noteCoverUnavailable?.()
      console.log('Cover poll failed: '+failure)
      if (!this.#noticePosted) this.#armOutageNotice()
      return
    }
    this.#failures = 0

    if (body.stale) {
      this.#obs.noteCoverUnavailable?.()
      clearTimeout(this.#outageTimer)
      this.#outageTimer = null
      if (!this.#noticePosted) {
        this.#noticePosted = true
        await this.#say(`⚠️ The copyright watch is not working (no fresh reading from YouTube since ${staleSince(body.checkedAt)}). Blur and Mute stay as they are. Watch YouTube Studio yourself and use the buttons. I will post here when it is back.`)
      }
      return
    }

    clearTimeout(this.#outageTimer)
    this.#outageTimer = null
    const now = Date.now()
    if (this.#noticePosted) {
      this.#noticePosted = false
      const lasted = formatDuration(now - this.#lastGoodAt)
      this.#lastGoodAt = now
      await this.#say(`✅ The copyright watch is working again, after ${lasted}.`)
    } else {
      this.#lastGoodAt = now
    }

    try {
      await this.#obs.setCoverState(body.cover)
      const blurChanged = this.#obs.blurOn !== this.#lastBlur && this.#obs.blurSource === 'auto'
      const muteChanged = this.#obs.muteOn !== this.#lastMute && this.#obs.muteSource === 'auto'
      if (blurChanged) {
        await this.#say(`Blur turned ${this.#obs.blurOn ? 'on' : 'off'} by the copyright watch.`)
      }
      if (muteChanged) {
        const unsure = this.#obs.muteUnconfirmed ? ' The faders are not confirmed yet: check the levels.' : ''
        await this.#say(`Mute turned ${this.#obs.muteOn ? 'on' : 'off'} by the copyright watch.${unsure}`)
      }
      this.#lastBlur = this.#obs.blurOn
      this.#lastMute = this.#obs.muteOn
    } catch (err) {
      console.log('Cover switch failed, will retry on the next poll: '+err)
    }
  }
}

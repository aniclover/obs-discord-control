// Polls the app's cover endpoint and hands its answer to the blur switch (ObsManager.setCoverState).
// The cover never touches OBS itself: it only calls setBlur through the manager.

const fs = require('node:fs')

const DEFAULT_TIMEOUT_SECS = 1.5
const DEFAULT_OUTAGE_NOTICE_SECS = 30
const BACKOFF_MAX_MS = 10000
const FLAP_WINDOW_MS = 5 * 60 * 1000
const OFF_TEXT = 'ℹ️ The copyright watch is off now: there is no stream to watch.'
// The endpoint's text is posted only if it is a timestamp: a wrong URL could echo the request headers back.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})?$/

function timestampMs(value) {
  if (!TIMESTAMP.test(value)) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function staleSince(checkedAt) {
  const ms = timestampMs(checkedAt)
  return ms === null ? 'unknown' : `<t:${Math.floor(ms / 1000)}:t>`
}

function formatDuration(ms) {
  const secs = Math.max(0, Math.round(ms / 1000))
  if (secs < 60) return `${secs} s`
  const mins = Math.floor(secs / 60)
  const rest = secs % 60
  if (mins < 60) return rest ? `${mins} min ${rest} s` : `${mins} min`
  const hours = Math.floor(mins / 60)
  const restMins = mins % 60
  return restMins ? `${hours} h ${restMins} min` : `${hours} h`
}

module.exports.CoverWatcher = class {
  #url
  #token
  #intervalMs
  #timeoutMs
  #outageNoticeMs = DEFAULT_OUTAGE_NOTICE_SECS * 1000
  #stateFile
  #obs
  #post
  #timer = null
  #outageTimer = null
  #running = false
  #started = false
  #failures = 0
  #lastBlur = false
  #lastMute = false
  #postQueue = Promise.resolve()
  #outageSince = null
  #logical = 'good' // 'good' | 'outage' | 'off'
  #outageCause = null // 'noanswer' | 'stale'
  #staleCheckedAt = null
  #channelNotWorking = false // Discord accepted a not-working line and it has not ended
  #noticeSending = false
  #owedNotice = null
  #recoveryLengthMs = null
  #recoveredAt = null

  /**
   * @param nconf config with unison_cover_url, unison_cover_token, cover_poll_secs (default 2),
   *   cover_outage_notice_secs (default 30), blur_state_file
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
    this.#stateFile = nconf.get('blur_state_file') || 'blur-state.json'
    this.#obs = obs
    this.#post = post
    this.#lastBlur = obs.blurOn
    this.#lastMute = obs.muteOn
    obs.coverConfigured = !!this.#url
    const saved = this.#loadCoverOutage()
    if (saved) {
      this.#channelNotWorking = true
      this.#outageSince = saved.since
      this.#logical = 'outage'
    }
  }

  get enabled() { return !!this.#url }

  start() {
    if (!this.#url || this.#running) return
    this.#running = true
    this.#started = true
    this.#failures = 0
    if (this.#outageSince === null) this.#outageSince = Date.now()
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
    this.#clearOutageTimer()
    this.#obs.noteCoverUnavailable?.()
  }

  #stopped() {
    return this.#started && !this.#running
  }

  #clearOutageTimer() {
    clearTimeout(this.#outageTimer)
    this.#outageTimer = null
  }

  #loadCoverOutage() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.#stateFile, 'utf8'))
      const since = saved?.coverOutage?.since
      return Number.isFinite(since) ? { since } : null
    } catch (err) {
      return null
    }
  }

  #saveCoverOutage() {
    try {
      let state = {}
      try { state = JSON.parse(fs.readFileSync(this.#stateFile, 'utf8')) } catch (err) {}
      if (this.#channelNotWorking) state.coverOutage = { since: this.#outageSince }
      else delete state.coverOutage
      fs.writeFileSync(this.#stateFile, JSON.stringify(state))
    } catch (err) {
      console.log('Could not save cover state: '+err)
    }
  }

  #enqueuePost(text, after = null) {
    const run = this.#postQueue.then(async () => {
      let ok = false
      try {
        await this.#post(text)
        ok = true
      } catch (err) {
        console.log('Cover post failed: '+err)
      }
      if (after) after(ok)
      return ok
    })
    this.#postQueue = run.then(() => {})
    return run
  }

  #notWorkingText() {
    const bracket = this.#outageCause === 'stale'
      ? `no fresh reading from YouTube since ${staleSince(this.#staleCheckedAt)}`
      : `no answer for ${formatDuration(this.#outageNoticeMs)}`
    return `⚠️ The copyright watch is not working (${bracket}). Blur and Mute stay as they are. Watch YouTube Studio yourself and use the buttons. I will post here when it is back.`
  }

  #stalePostsAtOnce() {
    if (this.#outageCause !== 'stale') return false
    if (timestampMs(this.#staleCheckedAt) === null) return false
    if (this.#recoveredAt !== null && Date.now() - this.#recoveredAt < FLAP_WINDOW_MS) return false
    return true
  }

  #armOutageNotice() {
    if (this.#outageTimer) return
    const due = this.#outageSince + this.#outageNoticeMs
    this.#outageTimer = setTimeout(() => {
      this.#outageTimer = null
      if (this.#stopped()) return
      this.#syncNotice(true)
    }, Math.max(0, due - Date.now()))
  }

  #sendNotice(text) {
    this.#noticeSending = true
    this.#enqueuePost(text, ok => {
      this.#noticeSending = false
      if (ok) {
        this.#owedNotice = null
        this.#channelNotWorking = true
        this.#saveCoverOutage()
        this.#syncNotice()
      } else if (this.#logical === 'outage') {
        this.#owedNotice = text
      } else {
        this.#owedNotice = null
        if (!this.#channelNotWorking && this.#logical === 'good') {
          this.#recoveryLengthMs = null
          this.#outageSince = Date.now()
        }
      }
    })
  }

  #sendRecovery() {
    this.#noticeSending = true
    const text = `✅ The copyright watch is working again, after ${formatDuration(this.#recoveryLengthMs)}.`
    this.#enqueuePost(text, ok => {
      this.#noticeSending = false
      if (ok) {
        this.#channelNotWorking = false
        this.#recoveryLengthMs = null
        this.#recoveredAt = Date.now()
        this.#outageSince = Date.now()
        this.#saveCoverOutage()
        this.#syncNotice()
      }
    })
  }

  #sendOff() {
    this.#noticeSending = true
    this.#enqueuePost(OFF_TEXT, ok => {
      this.#noticeSending = false
      if (ok) {
        this.#channelNotWorking = false
        this.#recoveryLengthMs = null
        this.#outageSince = Date.now()
        this.#saveCoverOutage()
        this.#syncNotice()
      }
    })
  }

  #syncNotice(force = false) {
    if (this.#stopped()) return
    if (this.#noticeSending) return
    if (this.#channelNotWorking) {
      if (this.#logical === 'good') {
        if (this.#recoveryLengthMs === null) this.#recoveryLengthMs = Math.max(0, Date.now() - this.#outageSince)
        this.#sendRecovery()
      } else if (this.#logical === 'off') {
        this.#sendOff()
      }
      return
    }
    if (this.#logical !== 'outage') return
    if (this.#owedNotice) {
      this.#clearOutageTimer()
      this.#sendNotice(this.#owedNotice)
      return
    }
    if (this.#stalePostsAtOnce() || force) {
      this.#clearOutageTimer()
      this.#sendNotice(this.#notWorkingText())
      return
    }
    this.#armOutageNotice()
  }

  /** One poll. Never throws. */
  async poll() {
    if (!this.#url) return
    if (this.#outageSince === null) this.#outageSince = Date.now()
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
        if (body?.active !== false && typeof body?.cover !== 'boolean') failure = 'unexpected answer'
      }
    } catch (err) {
      failure = err?.name === 'TimeoutError' ? 'timed out' : 'no answer'
    }
    if (this.#stopped()) return // stopped mid-poll: act on nothing
    if (failure) {
      this.#failures++
      this.#obs.noteCoverUnavailable?.()
      console.log('Cover poll failed: '+failure)
      this.#logical = 'outage'
      this.#outageCause = 'noanswer'
      this.#staleCheckedAt = null
      this.#recoveryLengthMs = null
      this.#syncNotice()
      return
    }
    this.#failures = 0

    if (body.active === false) {
      this.#obs.noteCoverUnavailable?.()
      this.#clearOutageTimer()
      this.#logical = 'off'
      this.#outageCause = null
      this.#staleCheckedAt = null
      this.#owedNotice = null
      this.#recoveryLengthMs = null
      if (!this.#channelNotWorking) this.#outageSince = Date.now()
      this.#syncNotice()
      return
    }

    if (body.stale) {
      this.#obs.noteCoverUnavailable?.()
      this.#logical = 'outage'
      this.#outageCause = 'stale'
      this.#staleCheckedAt = body.checkedAt
      this.#recoveryLengthMs = null
      this.#clearOutageTimer()
      this.#syncNotice()
      return
    }

    const now = Date.now()
    this.#logical = 'good'
    this.#outageCause = null
    this.#staleCheckedAt = null
    this.#owedNotice = null
    this.#clearOutageTimer()
    if (this.#channelNotWorking || this.#noticeSending) {
      if (this.#recoveryLengthMs === null) this.#recoveryLengthMs = Math.max(0, now - this.#outageSince)
    } else {
      this.#recoveryLengthMs = null
      this.#outageSince = now
    }

    let blurLine = null
    let muteLine = null
    try {
      await this.#obs.setCoverState(body.cover)
      if (this.#obs.blurOn !== this.#lastBlur && this.#obs.blurSource === 'auto') {
        blurLine = `Blur turned ${this.#obs.blurOn ? 'on' : 'off'} by the copyright watch.`
      }
      if (this.#obs.muteOn !== this.#lastMute && this.#obs.muteSource === 'auto') {
        const unsure = this.#obs.muteUnconfirmed ? ' The faders are not confirmed yet: check the levels.' : ''
        muteLine = `Mute turned ${this.#obs.muteOn ? 'on' : 'off'} by the copyright watch.${unsure}`
      }
      this.#lastBlur = this.#obs.blurOn
      this.#lastMute = this.#obs.muteOn
    } catch (err) {
      console.log('Cover switch failed, will retry on the next poll: '+err)
    }
    if (this.#stopped()) return
    this.#syncNotice()
    if (blurLine) this.#enqueuePost(blurLine)
    if (muteLine) this.#enqueuePost(muteLine)
  }
}

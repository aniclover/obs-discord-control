// Polls the app's cover endpoint and hands its answer to the blur switch (ObsManager.setCoverState).
// The cover never touches OBS itself: it only calls setBlur through the manager.

const fs = require('node:fs')
const { saveStateFile } = require('./obs.cjs')

const DEFAULT_TIMEOUT_SECS = 1.5
const DEFAULT_OUTAGE_NOTICE_SECS = 90
const BACKOFF_MAX_MS = 10000
const FLAP_WINDOW_MS = 5 * 60 * 1000
const REMIND_MS = 30 * 60 * 1000
const BLIND_TEXT = '⚠️ The copyright watch cannot see YouTube. The blur stays as it is. Watch the stream for a suspension yourselves and act by hand until I say the watch is back.'
const BACK_TEXT = 'The copyright watch can see YouTube again.'
const OFF_TEXT = 'ℹ️ The copyright watch is off now: there is no stream to watch.'
// The endpoint's text is posted only if it is a timestamp: a wrong URL could echo the request headers back.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})?$/

function timestampMs(value) {
  if (!TIMESTAMP.test(value)) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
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
  #postQueue = Promise.resolve()
  #outageSince = null
  #logical = 'good' // 'good' | 'outage' | 'off'
  #outageCause = null // 'noanswer' | 'stale'
  #watching = true // false only after a fresh answer of active: false. Without one, nobody knows whether the watch works
  #postedAt = null // when the blind text last went out
  #staleCheckedAt = null
  #channelNotWorking = false // Discord accepted a not-working line and it has not ended
  #noticeSending = false
  #owedNotice = false
  #recoveredAt = null

  /**
   * @param nconf config with unison_cover_url, unison_cover_token, cover_poll_secs (default 2),
   *   cover_outage_notice_secs (default 90), blur_state_file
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
    obs.coverConfigured = !!this.#url
    const saved = this.#loadCoverOutage()
    if (saved) {
      this.#channelNotWorking = true
      this.#outageSince = saved.since
      this.#postedAt = saved.postedAt ?? Date.now()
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
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null
      const since = saved.coverOutage?.since
      return Number.isFinite(since) ? { since, postedAt: saved.coverOutage.postedAt } : null
    } catch (err) {
      return null
    }
  }

  #saveCoverOutage() {
    saveStateFile(this.#stateFile, {
      coverOutage: this.#channelNotWorking ? { since: this.#outageSince, postedAt: this.#postedAt } : undefined,
    }, 'cover')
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
        this.#owedNotice = false
        this.#channelNotWorking = true
        this.#postedAt = Date.now()
        this.#saveCoverOutage()
        this.#syncNotice()
      } else if (this.#logical === 'outage') {
        this.#owedNotice = true
      } else {
        this.#owedNotice = false
        if (!this.#channelNotWorking && this.#logical === 'good') {
          this.#outageSince = Date.now()
        }
      }
    })
  }

  #sendRecovery() {
    this.#noticeSending = true
    this.#enqueuePost(BACK_TEXT, ok => {
      this.#noticeSending = false
      if (ok) {
        this.#channelNotWorking = false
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
        this.#sendRecovery()
      } else if (this.#logical === 'off') {
        this.#sendOff()
      } else if (Date.now() - this.#postedAt >= REMIND_MS) {
        this.#sendNotice(BLIND_TEXT) // again, for operators whose shift started later
      }
      return
    }
    if (this.#logical !== 'outage' || !this.#watching) return
    if (this.#owedNotice) {
      this.#clearOutageTimer()
      this.#sendNotice(BLIND_TEXT)
      return
    }
    if (this.#stalePostsAtOnce() || force) {
      this.#clearOutageTimer()
      this.#sendNotice(BLIND_TEXT)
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
        headers: {
          Authorization: `Bearer ${this.#token}`,
          // A bot that asks on time but has lost OBS can blur nothing.
          'X-OBS-Connected': this.#obs.isConnected ? 'yes' : 'no',
        },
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
      console.log('Cover poll failed: '+failure)
      this.#logical = 'outage'
      this.#outageCause = 'noanswer'
      this.#staleCheckedAt = null
      // With no stream watched, time without an answer is not blind time.
      if (!this.#watching) this.#outageSince = Date.now()
      this.#syncNotice()
      return
    }
    this.#failures = 0
    this.#watching = body.active !== false

    if (body.active === false) {
      this.#obs.setCoverIdle?.()
      this.#clearOutageTimer()
      this.#logical = 'off'
      this.#outageCause = null
      this.#staleCheckedAt = null
      this.#owedNotice = false
      if (!this.#channelNotWorking) this.#outageSince = Date.now()
      this.#syncNotice()
      return
    }

    if (body.stale) {
      this.#logical = 'outage'
      this.#outageCause = 'stale'
      this.#staleCheckedAt = body.checkedAt
      this.#clearOutageTimer()
      this.#syncNotice()
      return
    }

    const now = Date.now()
    this.#logical = 'good'
    this.#outageCause = null
    this.#staleCheckedAt = null
    this.#owedNotice = false
    this.#clearOutageTimer()
    if (this.#channelNotWorking || this.#noticeSending) {
    } else {
      this.#outageSince = now
    }

    let blurLine = null
    try {
      await this.#obs.setCoverState(body.cover, body.since)
      if (this.#obs.blurOn !== this.#lastBlur && this.#obs.blurByWatch) {
        blurLine = `Blur turned ${this.#obs.blurOn ? 'on' : 'off'} by the copyright watch.`
      }
      this.#lastBlur = this.#obs.blurOn
    } catch (err) {
      console.log('Cover switch failed, will retry on the next poll: '+err)
    }
    if (this.#stopped()) return
    this.#syncNotice()
    if (blurLine) this.#enqueuePost(blurLine)
  }
}

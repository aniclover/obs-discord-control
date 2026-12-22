// Polls the app's cover endpoint and hands its answer to the blur switch (ObsManager.setCoverState).
// The cover never touches OBS itself: it only calls setBlur through the manager.

const DEFAULT_TIMEOUT_SECS = 4
// The endpoint's text is posted only if it is a timestamp: a wrong URL could echo the request headers back.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})?$/

module.exports.CoverWatcher = class {
  #url
  #token
  #intervalMs
  #timeoutMs
  #obs
  #post
  #timer = null
  #running = false
  #started = false
  #stale = false
  #outage = false

  /**
   * @param nconf config with unison_cover_url, unison_cover_token, cover_poll_secs (default 5)
   * @param obs ObsManager
   * @param post async (text) => void; posts a line in the control channel
   */
  constructor(nconf, obs, post) {
    this.#url = nconf.get('unison_cover_url') || null
    this.#token = nconf.get('unison_cover_token') || ''
    this.#intervalMs = (Number(nconf.get('cover_poll_secs')) || 5) * 1000
    this.#timeoutMs = (Number(nconf.get('cover_timeout_secs')) || DEFAULT_TIMEOUT_SECS) * 1000
    this.#obs = obs
    this.#post = post
    obs.coverConfigured = !!this.#url
  }

  get enabled() { return !!this.#url }

  start() {
    if (!this.#url || this.#running) return
    this.#running = true
    this.#started = true
    const loop = async () => {
      await this.poll()
      if (this.#running) this.#timer = setTimeout(loop, this.#intervalMs)
    }
    loop()
  }

  stop() {
    this.#running = false
    clearTimeout(this.#timer)
  }

  async #say(text) {
    try { await this.#post(text) } catch (err) { console.log('Cover post failed: '+err) }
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
      console.log('Cover poll failed: '+failure)
      if (!this.#outage) {
        this.#outage = true
        await this.#say(`Copyright watch unreachable (${failure}); blur stays as it is.`)
      }
      return
    }
    this.#outage = false

    if (body.stale) {
      if (!this.#stale) {
        this.#stale = true
        await this.#say(`Copyright watch stale since ${TIMESTAMP.test(body.checkedAt) ? body.checkedAt : 'unknown'}; blur stays as it is.`)
      }
      return
    }
    this.#stale = false

    try {
      const before = this.#obs.blurOn
      await this.#obs.setCoverState(body.cover)
      if (this.#obs.blurOn !== before) {
        await this.#say(`Blur turned ${this.#obs.blurOn ? 'on' : 'off'} by the copyright watch.`)
      }
    } catch (err) {
      console.log('Cover switch failed, will retry on the next poll: '+err)
    }
  }
}

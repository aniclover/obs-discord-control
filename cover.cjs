// Polls the app's cover endpoint and hands its answer to the blur switch (ObsManager.setCoverState).
// The cover never touches OBS itself: it only calls setBlur through the manager.

const REQUEST_TIMEOUT_MS = 4000

module.exports.CoverWatcher = class {
  #url
  #token
  #intervalMs
  #obs
  #post
  #timer = null
  #running = false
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
    this.#obs = obs
    this.#post = post
    obs.coverConfigured = !!this.#url
  }

  get enabled() { return !!this.#url }

  start() {
    if (!this.#url || this.#running) return
    this.#running = true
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
    let body
    try {
      const res = await fetch(this.#url, {
        headers: { Authorization: `Bearer ${this.#token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      body = await res.json()
      if (typeof body.cover !== 'boolean') throw new Error('unexpected answer')
    } catch (err) {
      console.log('Cover poll failed: '+err.message)
      if (!this.#outage) {
        this.#outage = true
        await this.#say(`Copyright watch unreachable (${err.message}); blur stays as it is.`)
      }
      return
    }
    this.#outage = false

    if (body.stale) {
      if (!this.#stale) {
        this.#stale = true
        await this.#say(`Copyright watch stale since ${body.checkedAt ?? 'unknown'}; blur stays as it is.`)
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

// A fake SRS HTTP API: serves GET /api/v1/streams/ with a configurable body.
const http = require('node:http')

class FakeSrsServer {
  /** Number of requests served for the streams endpoint. */
  hits = 0
  /** Paths requested, in order. */
  paths = []
  #status = 200
  #body = { code: 0, server: 'synthetic', streams: [] }
  #server = null

  /** Streams as the SRS API reports them (see makeStream). */
  setStreams(streams) {
    this.#status = 200
    this.#body = { code: 0, server: 'synthetic', streams }
  }

  /** Respond with an arbitrary status and JSON body instead. */
  setRawResponse(status, body) {
    this.#status = status
    this.#body = body
  }

  get host() {
    return `127.0.0.1:${this.port}`
  }

  start(port = this.port ?? 0) {
    this.#server = http.createServer((req, res) => {
      this.hits++
      this.paths.push(req.url)
      if (req.method !== 'GET' || !req.url.startsWith('/api/v1/streams')) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(this.#status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(this.#body))
    })
    return new Promise((resolve) => {
      this.#server.listen(port, '127.0.0.1', () => {
        this.port = this.#server.address().port
        resolve(this.port)
      })
    })
  }

  async stop() {
    const server = this.#server
    this.#server = null
    if (!server) return
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

/** One entry of the SRS `streams` array, with only the fields the bot reads. */
function makeStream(app, name, active = true) {
  return { id: `${app}-${name}`, name, app, publish: { active, cid: 'synthetic' }, clients: 1 }
}

module.exports = { FakeSrsServer, makeStream }

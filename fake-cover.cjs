// Fake cover endpoint answering the contract {cover, since, checkedAt, stale}.
// Used by cover.test.cjs; run it directly (node fake-cover.cjs [port]) to drive a bot by hand.
const http = require('node:http')

class FakeCover {
  constructor(token = 'test-token') {
    this.token = token
    this.state = { cover: false, since: '2026-01-01T00:00:00Z', checkedAt: '2026-01-01T00:00:05Z', stale: false }
    this.down = false      // true: drop connections (outage)
    this.requests = []     // {url, auth}
    this.server = http.createServer((req, res) => {
      this.requests.push({ url: req.url, auth: req.headers.authorization })
      if (this.down) return req.socket.destroy()
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        res.writeHead(401).end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(this.state))
    })
  }
  set(patch) { Object.assign(this.state, patch) }
  async listen(port = 0) {
    await new Promise(r => this.server.listen(port, '127.0.0.1', r))
    this.url = `http://127.0.0.1:${this.server.address().port}/api/cover.json`
    return this.url
  }
  close() { this.server.closeAllConnections?.(); return new Promise(r => this.server.close(r)) }
}

module.exports = { FakeCover }

if (require.main === module) {
  const f = new FakeCover()
  f.listen(Number(process.argv[2]) || 0).then(url => console.log(`fake cover endpoint at ${url} (bearer test-token)`))
}

// Serves the repo's one fake OBS (../../fake-obs.cjs) over a real obs-websocket v5 socket: a local WebSocket
// speaking Hello (op 0) / Identify (op 1) / Identified (op 2) / Event (op 5) / Request (op 6) /
// RequestResponse (op 7), on both the obswebsocket.msgpack and obswebsocket.json subprotocols
// (obs-websocket-js uses msgpack on Node). All scene/input state lives in the FakeObs model, so the unit tests
// that inject FakeObs as a client and the tests that connect over the wire see the same OBS.
const { WebSocketServer } = require('ws')
const { encode, decode } = require('@msgpack/msgpack')
const { FakeObs } = require('../../fake-obs.cjs')

// Outside: a high-volume event goes only to a client that asked for it by its bit (obs-websocket protocol.md).
const HIGH_VOLUME = { InputVolumeMeters: 1 << 16 }

const OP = { Hello: 0, Identify: 1, Identified: 2, Event: 5, Request: 6, RequestResponse: 7 }

function send(ws, message) {
  ws.send(ws.protocol === 'obswebsocket.msgpack' ? encode(message) : JSON.stringify(message))
}

class FakeObsServer {
  /** Every request received over the socket, in order: { requestType, requestData } */
  requests = []
  /** Number of completed Identify handshakes (one per successful connection). */
  identifyCount = 0
  port = null
  /** When true, accept connections but never answer the handshake or any request. */
  frozen = false
  /** Delay before sending Hello on each new connection, to slow a reconnect handshake. */
  helloDelayMs = 0
  /** Test hook: leave a Reidentify (op 3) unanswered and call onReid instead. */
  noReidentify = false
  onReid = null
  #wss = null
  /** eventSubscriptions of every Identify, in order (undefined when the client named none). */
  identifySubscriptions = []
  #subscriptions = new WeakMap()
  #clients = new Set()
  #failures = new Map()

  /** @param {FakeObs} [obs] the model to serve; a fresh FakeObs by default */
  constructor(obs = new FakeObs()) {
    this.obs = obs
    obs.on('obsEvent', (type, data) => this.emitEvent(type, data))
  }

  get url() {
    return `ws://127.0.0.1:${this.port}`
  }

  get clientCount() {
    return this.#clients.size
  }

  /** Requests of one type, optionally filtered by a data predicate. */
  requestsOf(type, predicate = () => true) {
    return this.requests.filter((r) => r.requestType === type && predicate(r.requestData ?? {}))
  }

  /** Make a request type fail with an obs-websocket error code. */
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

  /** Push an event (op 5) to every identified client. */
  emitEvent(eventType, eventData = {}) {
    const bit = HIGH_VOLUME[eventType]
    for (const ws of this.#clients) {
      if (bit && !(this.#subscriptions.get(ws) & bit)) continue
      send(ws, { op: OP.Event, d: { eventType, eventIntent: bit ?? 1, eventData } })
    }
  }

  #onConnection(ws) {
    if (this.helloDelayMs > 0) {
      setTimeout(() => { if (ws.readyState === 1) this.#onConnection2(ws) }, this.helloDelayMs)
      return
    }
    this.#onConnection2(ws)
  }

  #onConnection2(ws) {
    ws.on('close', () => this.#clients.delete(ws))
    ws.on('error', () => {})
    if (this.frozen) {
      this.#clients.add(ws)
      return
    }
    send(ws, { op: OP.Hello, d: { obsWebSocketVersion: '5.5.0', rpcVersion: 1 } }) // no `authentication`: no password
    ws.on('message', (raw) => {
      const msg = ws.protocol === 'obswebsocket.msgpack' ? decode(raw) : JSON.parse(raw.toString())
      if (msg.op === OP.Identify) {
        this.#clients.add(ws)
        this.identifyCount++
        this.identifySubscriptions.push(msg.d.eventSubscriptions)
        this.#subscriptions.set(ws, msg.d.eventSubscriptions)
        send(ws, { op: OP.Identified, d: { negotiatedRpcVersion: 1 } })
      } else if (msg.op === 3) {
        this.#subscriptions.set(ws, msg.d.eventSubscriptions)
        if (this.noReidentify) this.onReid?.()
        else send(ws, { op: OP.Identified, d: { negotiatedRpcVersion: 1 } })
      } else if (msg.op === OP.Request) {
        this.#onRequest(ws, msg.d)
      }
    })
  }

  async #onRequest(ws, { requestType, requestId, requestData }) {
    this.requests.push({ requestType, requestData })
    if (this.frozen) return
    let status = { result: true, code: 100 }
    let responseData
    try {
      const failure = this.#failures.get(requestType)
      if (failure) throw Object.assign(new Error(failure.comment), { code: failure.code })
      responseData = await this.obs.call(requestType, requestData ?? {})
    } catch (err) {
      status = { result: false, code: err.code ?? 600, comment: err.message }
    }
    if (ws.readyState === ws.OPEN) {
      send(ws, { op: OP.RequestResponse, d: { requestType, requestId, requestStatus: status, responseData } })
    }
  }
}

module.exports = { FakeObsServer }

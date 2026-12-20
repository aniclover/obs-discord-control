const { describe, it, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const { SrsManager } = require('../srs.cjs')
const { FakeSrsServer, makeStream } = require('./fakes/srs-server.cjs')
const { waitFor, quietConsole } = require('./helpers.cjs')

describe('SrsManager against a fake SRS HTTP API', () => {
  let fake
  let manager
  let updates

  function newManager(host = fake.host) {
    manager = new SrsManager(host, () => { updates++ }, { pollIntervalMs: 30 })
    return manager
  }

  beforeEach(async () => {
    quietConsole()
    updates = 0
    fake = new FakeSrsServer()
    await fake.start()
  })

  afterEach(async () => {
    manager?.close()
    manager = null
    await fake.stop()
    mock.restoreAll()
  })

  it('starts empty and polls GET /api/v1/streams/ on the configured host', async () => {
    newManager()
    assert.deepEqual(manager.streams, [])
    assert.equal(manager.streamListMsg, 'None')
    await waitFor(() => fake.hits >= 2, { message: 'two polls' })
    assert.equal(fake.paths[0], '/api/v1/streams/')
  })

  it('lists published streams as markdown links and notifies once', async () => {
    fake.setStreams([makeStream('live', 'stream-a'), makeStream('backup', 'stream-b')])
    newManager()
    await waitFor(() => updates >= 1, { message: 'priority update' })

    // Sorted by app (#16): "backup" before "live", although SRS listed "live" first
    assert.deepEqual(manager.streams.map((s) => [s.app, s.key]), [['backup', 'stream-b'], ['live', 'stream-a']])
    assert.equal(manager.streams[1].link, 'https://aniclover.com/vlc?url=rtmp://lb.aniclover.com/live/stream-a')
    assert.equal(
      manager.streamListMsg,
      '[backup/stream-b](https://aniclover.com/vlc?url=rtmp://lb.aniclover.com/backup/stream-b)\n' +
      '[live/stream-a](https://aniclover.com/vlc?url=rtmp://lb.aniclover.com/live/stream-a)\n'
    )

    // Identical responses on later polls do not notify again
    const hits = fake.hits
    await waitFor(() => fake.hits >= hits + 3, { message: 'more polls' })
    assert.equal(updates, 1)
  })

  it('skips streams whose publisher is not active', async () => {
    fake.setStreams([makeStream('live', 'stream-a'), makeStream('live', 'stream-idle', false)])
    newManager()
    await waitFor(() => updates >= 1)
    assert.deepEqual(manager.streams.map((s) => s.key), ['stream-a'])
  })

  it('updates and notifies when the stream set changes, and returns to "None" when all stop', async () => {
    fake.setStreams([makeStream('live', 'stream-a')])
    newManager()
    await waitFor(() => updates === 1)

    fake.setStreams([makeStream('live', 'stream-a'), makeStream('live', 'stream-c')])
    await waitFor(() => updates === 2, { message: 'update for added stream' })
    assert.deepEqual(manager.streams.map((s) => s.key), ['stream-a', 'stream-c'])

    fake.setStreams([])
    await waitFor(() => updates === 3, { message: 'update for removed streams' })
    assert.deepEqual(manager.streams, [])
    assert.equal(manager.streamListMsg, 'None')
  })

  it('ignores a response without a streams array', async () => {
    fake.setStreams([makeStream('live', 'stream-a')])
    newManager()
    await waitFor(() => updates === 1)
    fake.setRawResponse(200, { code: 0, server: 'synthetic' })
    const hits = fake.hits
    await waitFor(() => fake.hits >= hits + 3)
    assert.equal(manager.streams.length, 1)
    assert.equal(updates, 1)
  })

  it('keeps the last known streams when the API errors', async () => {
    fake.setStreams([makeStream('live', 'stream-a')])
    newManager()
    await waitFor(() => updates === 1)
    fake.setRawResponse(500, { code: 1 })
    const hits = fake.hits
    await waitFor(() => fake.hits >= hits + 3)
    assert.deepEqual(manager.streams.map((s) => s.key), ['stream-a'])
    assert.equal(updates, 1)
  })

  it('recovers when the API goes away and comes back', async () => {
    fake.setStreams([makeStream('live', 'stream-a')])
    newManager()
    await waitFor(() => updates === 1)
    const port = fake.port
    await fake.stop()
    await new Promise((r) => setTimeout(r, 150)) // several failed polls; state is retained
    assert.equal(manager.streams.length, 1)

    fake.setStreams([makeStream('live', 'stream-d')])
    await fake.start(port)
    await waitFor(() => updates === 2, { message: 'update after recovery' })
    assert.deepEqual(manager.streams.map((s) => s.key), ['stream-d'])
  })

  it('does not throw when the SRS host is unreachable from the start', async () => {
    await fake.stop()
    newManager()
    await new Promise((r) => setTimeout(r, 150))
    assert.deepEqual(manager.streams, [])
    assert.equal(manager.streamListMsg, 'None')
    assert.equal(updates, 0)
  })
})

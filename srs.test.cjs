// #15: the SRS stream list is sorted by app name.
const test = require('node:test')
const assert = require('node:assert')
const axios = require('axios')
const { SrsManager } = require('./srs.cjs')

// Build a manager whose poll runs when the test says so, against a stubbed SRS API.
async function pollOnce(streams) {
  const realGet = axios.get
  const realSetInterval = global.setInterval
  let tick
  global.setInterval = (fn) => { tick = fn; return 0 }
  axios.get = async () => ({ data: { streams } })
  let updated
  const done = new Promise((resolve) => { updated = resolve })
  try {
    const srs = new SrsManager('srs.test:1985', updated)
    tick()
    await done
    return srs
  } finally {
    global.setInterval = realSetInterval
    axios.get = realGet
  }
}

const stream = (app, name) => ({ app, name, publish: { active: true } })

test('#15 streams are listed in app order, not in the order SRS returned them', async () => {
  const srs = await pollOnce([stream('stage-c', 'x'), stream('stage-a', 'y'), stream('stage-b', 'z')])
  assert.deepStrictEqual(srs.streams.map((s) => s.app), ['stage-a', 'stage-b', 'stage-c'])
  assert.match(srs.streamListMsg, /^\[stage-a\/y\][\s\S]*\[stage-b\/z\][\s\S]*\[stage-c\/x\]/)
})

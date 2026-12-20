// #15: obs-websocket-js rejects an address with no scheme, so the template must ship one.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')

test('#15 config.yaml.template gives obs_hub_ws_address a ws:// scheme', () => {
  const text = fs.readFileSync(require.resolve('./config.yaml.template'), 'utf8')
  const line = text.split(/\r?\n/).find((l) => l.startsWith('obs_hub_ws_address:'))
  assert.ok(line, 'obs_hub_ws_address is in the template')
  assert.match(line.slice('obs_hub_ws_address:'.length).trim(), /^wss?:\/\/\S+$/)
})

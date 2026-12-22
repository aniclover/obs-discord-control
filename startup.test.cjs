const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

// The YAML parser quotes the lines around a mistake, and those lines hold the tokens.
test('a config.yaml that does not parse stops the bot without printing any of it', () => {
  for (const line of [
    'unison_cover_token: "SECRETTOKEN123" oops',
    'unison_cover_token: SECRETTOKEN123: oops',
    'unison_cover_token: a\nunison_cover_token: SECRETTOKEN123',
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-test-'))
    fs.writeFileSync(path.join(dir, 'config.yaml'), `discord_bot_token: SECRETDISCORD123\n${line}\n`)
    const r = spawnSync(process.execPath, [path.join(__dirname, 'app.js')], { cwd: dir, encoding: 'utf8', timeout: 20000 })
    fs.rmSync(dir, { recursive: true, force: true })
    assert.equal(r.status, 1, line)
    assert.match(r.stderr, /config\.yaml/)
    assert.doesNotMatch(r.stdout + r.stderr, /SECRET/)
  }
})

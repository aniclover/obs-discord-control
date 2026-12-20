const { describe, it, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const nconf = require('nconf')
const devSpark = require('../dev-spark.cjs')
const { ObsManager } = require('../obs.cjs')
const { SrsManager } = require('../srs.cjs')
const { waitFor, quietConsole } = require('./helpers.cjs')

const { parseArgs, checkObsAllowed, checkConfigPath, acquireLock, startFakes, loadConfig, UsageError, LockHeldError } = devSpark
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

describe('dev:spark', () => {
  let dir

  // A synthetic config: nothing here is a real token, id or address
  function writeConfig(name = 'dev.config.yaml', mode = 0o600) {
    const file = path.join(dir, name)
    fs.writeFileSync(file, [
      'discord_bot_token: synthetic-token',
      'discord_bot_client_id: "1000"',
      'control_channel_id: "3000"',
      'control_server_id: "2000"',
      'srs_server_host: prod-srs.example.invalid',
      'obs_hub_ws_address: ws://prod-obs.example.invalid:4455',
      'tt_transition_direction: advance',
      '',
    ].join('\n'), { mode })
    fs.chmodSync(file, mode)
    return file
  }

  beforeEach(() => {
    quietConsole()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-spark-test-'))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    mock.restoreAll()
  })

  describe('arguments', () => {
    it('defaults to the config in the secrets directory, the fake OBS and the shared lock', () => {
      const opts = parseArgs([])
      assert.equal(opts.config, '/home/jkao/dev/unison-manager/secrets/obs-discord-control.config.yaml')
      assert.equal(opts.obs, null)
      assert.equal(opts.noBot, false)
    })

    it('takes a config path, --obs and --lock', () => {
      const opts = parseArgs(['/x/cfg.yaml', '--obs', 'ws://obs-hub:4455', '--lock', '/x/l'])
      assert.deepEqual([opts.config, opts.obs, opts.lock], ['/x/cfg.yaml', 'ws://obs-hub:4455', '/x/l'])
    })

    it('rejects unknown options, a missing value and a non-websocket --obs', () => {
      assert.throws(() => parseArgs(['--nope']), UsageError)
      assert.throws(() => parseArgs(['--obs']), UsageError)
      assert.throws(() => parseArgs(['--obs', 'http://obs-hub']), UsageError)
    })

    it('refuses the real hub from 2026-12-27 unless James has OK\'d it', () => {
      const opts = parseArgs(['--obs', 'ws://obs-hub:4455'])
      checkObsAllowed(opts, new Date('2026-12-26T23:59:00Z'))
      assert.throws(() => checkObsAllowed(opts, new Date('2026-12-27T00:00:00Z')), /James/)
      checkObsAllowed({ ...opts, jamesOk: true }, new Date('2027-01-05T00:00:00Z'))
      checkObsAllowed(parseArgs([]), new Date('2027-01-05T00:00:00Z')) // the fake is always fine
    })
  })

  describe('config path rules', () => {
    it('accepts a mode-600 file outside the worktree', () => {
      const file = writeConfig()
      assert.equal(checkConfigPath(file), file)
    })

    it('accepts the secrets file name (the bot is one prod instance, so no name is refused)', () => {
      const file = writeConfig('obs-discord-control.config.yaml')
      assert.equal(checkConfigPath(file), file)
    })

    it('refuses a config inside the worktree', () => {
      const inside = path.join(__dirname, '..', 'inside.config.yaml')
      fs.writeFileSync(inside, 'x: 1\n', { mode: 0o600 })
      try {
        assert.throws(() => checkConfigPath(inside), /outside the worktree/)
      } finally {
        fs.rmSync(inside)
      }
    })

    it('refuses a config readable by group or others, and a missing one', () => {
      assert.throws(() => checkConfigPath(writeConfig('loose.yaml', 0o644)), /mode 600/)
      assert.throws(() => checkConfigPath(path.join(dir, 'missing.yaml')), /not found/)
    })
  })

  describe('single-instance lock', () => {
    it('refuses a second start while the lock is held, and allows one after release', () => {
      const lock = path.join(dir, 'lock')
      const release = acquireLock(lock)
      assert.throws(() => acquireLock(lock), LockHeldError)
      assert.throws(() => acquireLock(lock), /already running/)
      release()
      assert.equal(fs.existsSync(lock), false)
      acquireLock(lock)()
    })

    it('takes over a lock whose process is gone', () => {
      const lock = path.join(dir, 'lock')
      fs.writeFileSync(lock, '2147483646') // no such pid
      const release = acquireLock(lock)
      assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
      release()
    })

    it('the CLI exits 3 on a second start, prints the linux-azure reminder, and frees the lock on SIGTERM', async () => {
      const cfg = writeConfig()
      const lock = path.join(dir, 'lock')
      const run = () => spawn(process.execPath, [path.join(__dirname, '..', 'dev-spark.cjs'), cfg, '--lock', lock, '--no-bot'], { stdio: ['ignore', 'pipe', 'pipe'] })
      const collect = (child) => {
        child.out = ''
        child.stdout.on('data', (d) => { child.out += d })
        child.stderr.on('data', (d) => { child.out += d })
        child.exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)))
        return child
      }
      const first = collect(run())
      try {
        await waitFor(() => first.out.includes('ready (no bot)'), { message: 'first instance ready', timeout: 10000 })
        assert.match(first.out, /do not run while the bot is started on linux-azure/)

        const second = collect(run())
        assert.equal(await second.exited, 3)
        assert.match(second.out, /do not run while the bot is started on linux-azure/)
        assert.match(second.out, /already running/)
      } finally {
        first.kill('SIGTERM')
      }
      assert.equal(await first.exited, 0)
      assert.equal(fs.existsSync(lock), false)
    })
  })

  describe('fakes wiring', () => {
    let fakes

    afterEach(async () => {
      await fakes?.stop()
    })

    it('overrides the OBS and SRS addresses in memory and leaves the file untouched', async () => {
      const file = writeConfig()
      const before = sha(file)
      fakes = await startFakes()
      const config = loadConfig(new nconf.Provider(), file, fakes.overrides)

      assert.equal(config.get('obs_hub_ws_address'), fakes.obs.url)
      assert.equal(config.get('srs_server_host'), fakes.srs.host)
      assert.equal(config.get('obs_hub_ws_password'), '')
      // Everything else still comes from the file
      assert.equal(config.get('control_channel_id'), '3000')
      assert.equal(config.get('tt_transition_direction'), 'advance')
      assert.equal(sha(file), before)
    })

    it('with --obs, keeps the given hub address and starts no fake OBS', async () => {
      fakes = await startFakes({ obsUrl: 'ws://obs-hub:4455' })
      assert.equal(fakes.obs, null)
      assert.equal(fakes.overrides.obs_hub_ws_address, 'ws://obs-hub:4455')
      assert.ok(fakes.overrides.srs_server_host) // SRS is always the fake
      assert.ok(!('obs_hub_ws_password' in fakes.overrides)) // the file's value is used for a real hub
    })

    it('the managers, configured only through the overridden config, connect to the fakes', async () => {
      const file = writeConfig()
      fakes = await startFakes()
      const config = loadConfig(new nconf.Provider(), file, fakes.overrides)
      const nconfForObs = { get: (key) => key === 'blur_state_file' ? path.join(dir, 'blur.json') : config.get(key) }
      let updates = 0
      const obs = new ObsManager(nconfForObs, () => { updates++ }, { reconnectIntervalMs: 50 })
      const srs = new SrsManager(config.get('srs_server_host'), () => {}, { pollIntervalMs: 30 })
      try {
        await waitFor(() => obs.isConnected && obs.previewSources.length > 0, { message: 'obs connected to the fake' })
        await waitFor(() => srs.streams.length === 2, { message: 'srs streams from the fake' })
        assert.equal(obs.programSceneName, 'Scene A')
        assert.deepEqual(srs.streams.map((s) => s.key), ['synthetic-a', 'synthetic-b'])
      } finally {
        obs.close()
        srs.close()
      }
    })
  })
})

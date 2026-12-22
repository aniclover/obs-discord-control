const { describe, it, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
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
      assert.equal(checkConfigPath(file), fs.realpathSync(file))
    })

    it('accepts the secrets file name (the bot is one prod instance, so no name is refused)', () => {
      const file = writeConfig('obs-discord-control.config.yaml')
      assert.equal(checkConfigPath(file), fs.realpathSync(file))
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

    it('refuses a symlink outside the worktree that points at a file inside it', () => {
      const repo = path.join(dir, 'repo')
      fs.mkdirSync(repo)
      const target = path.join(repo, 'config.yaml')
      fs.writeFileSync(target, 'x: 1\n', { mode: 0o600 })
      const link = path.join(dir, 'link.yaml')
      fs.symlinkSync(target, link)
      assert.throws(() => checkConfigPath(link, repo), /outside the worktree/)
    })

    it('does not mistake a sibling directory with a ".." prefix for the worktree', () => {
      const repo = path.join(dir, 'repo')
      fs.mkdirSync(repo)
      const file = path.join(dir, '..x', 'cfg.yaml')
      fs.mkdirSync(path.dirname(file))
      fs.writeFileSync(file, 'x: 1\n', { mode: 0o600 })
      assert.equal(checkConfigPath(file, repo), fs.realpathSync(file))
    })

    it('refuses a config inside any other worktree or checkout of this repo', () => {
      const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
      const main = path.join(dir, 'main-checkout')
      fs.mkdirSync(main)
      git(main, 'init', '-q', '-b', 'main')
      git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init')
      const other = path.join(dir, 'other-worktree')
      git(main, 'worktree', 'add', '-q', other, '-b', 'other')
      const inMain = path.join(main, 'config.yaml')
      const inOther = path.join(other, 'config.yaml')
      for (const file of [inMain, inOther]) fs.writeFileSync(file, 'x: 1\n', { mode: 0o600 })
      // "this" worktree is the main checkout, so the other one is only found through `git worktree list`
      assert.throws(() => checkConfigPath(inOther, main), /outside the worktree/)
      assert.throws(() => checkConfigPath(inMain, other), /outside the worktree/)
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

    it('treats a lock with no readable pid as held, not stale (the empty window of a half-written lock)', () => {
      const lock = path.join(dir, 'lock')
      fs.writeFileSync(lock, '')
      assert.throws(() => acquireLock(lock), LockHeldError)
      assert.equal(fs.existsSync(lock), true)
    })

    it('never exposes a lock without its pid: the file appears complete or not at all', () => {
      const lock = path.join(dir, 'lock')
      const release = acquireLock(lock)
      assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
      assert.deepEqual(fs.readdirSync(dir), ['lock']) // no temp files left behind
      release()
    })

    it('release does not delete a lock that another instance now holds', () => {
      const lock = path.join(dir, 'lock')
      const release = acquireLock(lock)
      fs.writeFileSync(lock, String(process.ppid)) // someone else's pid (alive: our parent)
      release()
      assert.equal(fs.readFileSync(lock, 'utf8'), String(process.ppid))
    })

    it('racing starts on a stale lock: exactly one wins, in every round', async () => {
      const lib = path.join(__dirname, '..', 'dev-spark.cjs')
      const script = `const {acquireLock}=require(${JSON.stringify(lib)});` +
        `const go=Number(process.argv[2]);while(Date.now()<go){}` +
        `try{acquireLock(process.argv[1]);console.log('WON');setTimeout(()=>process.exit(0),400)}` +
        `catch(e){console.log('HELD');process.exit(0)}`
      for (let round = 0; round < 8; round++) {
        const lock = path.join(dir, `race-${round}`)
        fs.writeFileSync(lock, '2147483646') // stale: no such pid
        const go = Date.now() + 400 // all children spin until the same instant
        const children = Array.from({ length: 6 }, () => {
          const child = spawn(process.execPath, ['-e', script, lock, String(go)], { stdio: ['ignore', 'pipe', 'inherit'] })
          child.out = ''
          child.stdout.on('data', (d) => { child.out += d })
          child.done = new Promise((resolve) => child.on('exit', resolve))
          return child
        })
        await Promise.all(children.map((c) => c.done))
        const winners = children.filter((c) => c.out.includes('WON')).length
        assert.equal(winners, 1, `round ${round}: ${winners} instances got the lock`)
      }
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

// `npm run dev:spark`: runs the bot on spark with the prod config (the bot is a single instance that always runs
// as prod), against the fake OBS and fake SRS from test/fakes (or a real hub that is already up, via --obs).
//
//   npm run dev:spark -- [config-path] [--obs <ws-url>] [--lock <path>] [--no-bot] [--james-ok]
//
// Rules (issue #2):
// - The config is read from a path outside this worktree and is never printed, logged, copied or edited.
//   obs_hub_ws_address and srs_server_host are overridden in memory with the fakes' addresses.
// - One instance at a time on spark (lock file). Do not run while the bot is started on linux-azure.
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const REPO_DIR = __dirname
const DEFAULT_CONFIG = '/home/jkao/dev/unison-manager/secrets/obs-discord-control.config.yaml'
const DEFAULT_LOCK = path.join(os.tmpdir(), 'obs-discord-control-dev-spark.lock')
const REMINDER = 'REMINDER: do not run while the bot is started on linux-azure (rehearsals or the show).'
// The real hub may not be connected to from this date without James's OK (issue #2)
const OBS_FREEZE = new Date('2026-12-27T00:00:00Z')

class UsageError extends Error {}
class LockHeldError extends Error {}

function parseArgs(argv) {
  const opts = { config: process.env.OBS_DISCORD_CONTROL_CONFIG || DEFAULT_CONFIG, obs: null, lock: DEFAULT_LOCK, noBot: false, jamesOk: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--obs' || arg === '--lock') {
      const value = argv[++i]
      if (!value) throw new UsageError(`${arg} needs a value`)
      if (arg === '--obs') opts.obs = value
      else opts.lock = value
    } else if (arg === '--no-bot') opts.noBot = true
    else if (arg === '--james-ok') opts.jamesOk = true
    else if (arg.startsWith('--')) throw new UsageError(`unknown option ${arg}`)
    else opts.config = arg
  }
  if (opts.obs && !/^wss?:\/\//.test(opts.obs)) throw new UsageError('--obs must be a ws:// or wss:// URL')
  return opts
}

/** Real hub: only before the freeze date, unless James OK'd it. */
function checkObsAllowed(opts, now = new Date()) {
  if (opts.obs && now >= OBS_FREEZE && !opts.jamesOk) {
    throw new UsageError('--obs is not allowed from 2026-12-27 without James\'s OK (pass --james-ok once he has said so)')
  }
}

/** Every worktree and checkout of this repo (main checkout plus linked worktrees), from `git worktree list`. */
function repoCheckouts(repoDir) {
  const dirs = new Set([fs.realpathSync(repoDir)])
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) {
        try { dirs.add(fs.realpathSync(line.slice('worktree '.length))) } catch { /* a pruned worktree */ }
      }
    }
  } catch { /* no git: only this directory is known */ }
  return [...dirs]
}

const isInside = (child, parent) => {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

/**
 * Refuses a config that lives in any worktree/checkout of this repo (after following symlinks) or that is
 * readable by others. Never reads it. Returns the real path.
 */
function checkConfigPath(configPath, repoDir = REPO_DIR) {
  let resolved
  try {
    resolved = fs.realpathSync(configPath)
  } catch {
    throw new UsageError(`config file not found: ${path.resolve(configPath)}`)
  }
  if (repoCheckouts(repoDir).some((dir) => isInside(resolved, dir))) {
    throw new UsageError('the config must live outside the worktree (and outside any other checkout of this repo)')
  }
  const stat = fs.statSync(resolved)
  if (!stat.isFile()) throw new UsageError('the config path is not a file')
  if (stat.mode & 0o077) throw new UsageError('the config must be mode 600')
  return resolved
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

const readPid = (file) => {
  const pid = parseInt(fs.readFileSync(file, 'utf8'), 10)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/** Exclusive takeover guard (mkdir is atomic). A guard left by a crashed process is cleared after 10 s. */
function takeGuard(guard) {
  for (let waited = 0; waited < 2000; waited += 20) {
    try {
      fs.mkdirSync(guard)
      return true
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      try {
        if (Date.now() - fs.statSync(guard).mtimeMs > 10000) fs.rmdirSync(guard)
      } catch { /* released meanwhile */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
  return false
}

/**
 * Single-instance lock. The pid is written to a private temp file that is hard-linked into place, so the lock
 * either does not exist or already holds its pid (no empty window). EEXIST means held. A lock with no readable
 * pid is treated as held. A lock whose pid is gone is stale and is removed under a takeover guard.
 */
function acquireLock(lockPath) {
  const unique = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  const tmp = `${lockPath}.${unique}.tmp`
  fs.writeFileSync(tmp, String(process.pid), { mode: 0o600 })
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.linkSync(tmp, lockPath)
        let released = false
        return () => {
          if (released) return
          released = true
          try {
            if (readPid(lockPath) === process.pid) fs.unlinkSync(lockPath)
          } catch { /* already gone */ }
        }
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
      }
      let holder
      try {
        holder = readPid(lockPath)
      } catch (err) {
        if (err.code === 'ENOENT') continue // released meanwhile: try again
        throw err
      }
      if (holder === null) throw new LockHeldError(`dev:spark lock ${lockPath} has no readable pid; delete it if no instance is running`)
      if (pidAlive(holder)) throw new LockHeldError(`dev:spark is already running (pid ${holder}, lock ${lockPath})`)

      // Stale: take over under a guard, so only one racer may remove the stale lock. The lock file is only ever
      // removed here after its pid is re-read as dead under the guard, and a present lock cannot be replaced
      // by anyone else meanwhile, so a live lock is never deleted.
      const guard = `${lockPath}.takeover`
      if (!takeGuard(guard)) continue // someone else is taking over: look again
      try {
        let current
        try {
          current = readPid(lockPath)
        } catch (err) {
          if (err.code !== 'ENOENT') throw err
          continue
        }
        if (current === null || pidAlive(current)) {
          throw new LockHeldError(`dev:spark is already running (pid ${current ?? 'unknown'}, lock ${lockPath})`)
        }
        fs.unlinkSync(lockPath)
      } finally {
        fs.rmdirSync(guard)
      }
    }
    throw new LockHeldError(`could not take the lock ${lockPath}`)
  } finally {
    fs.unlinkSync(tmp)
  }
}

/** Starts the fakes and returns the address overrides plus a stop(). OBS is real when `obsUrl` is given. */
async function startFakes({ obsUrl = null } = {}) {
  const { FakeObsServer } = require('./test/fakes/obs-server.cjs')
  const { FakeSrsServer, makeStream } = require('./test/fakes/srs-server.cjs')
  const srs = new FakeSrsServer()
  srs.setStreams([makeStream('live', 'synthetic-a'), makeStream('live', 'synthetic-b')])
  await srs.start()
  let obs = null
  if (!obsUrl) {
    obs = new FakeObsServer()
    await obs.start()
  }
  return {
    overrides: {
      obs_hub_ws_address: obsUrl ?? obs.url,
      srs_server_host: srs.host,
      ...(obsUrl ? {} : { obs_hub_ws_password: '' }),
    },
    obs,
    srs,
    async stop() {
      await obs?.stop()
      await srs.stop()
    },
  }
}

/** Layers the overrides over the config file in memory. The file is only read. */
function loadConfig(provider, configPath, overrides) {
  provider.overrides(overrides)
  provider.file({ file: configPath, format: require('nconf-yaml') })
  return provider
}

async function main(argv = process.argv.slice(2)) {
  console.log(REMINDER)
  let opts
  try {
    opts = parseArgs(argv)
    checkObsAllowed(opts)
    opts.config = checkConfigPath(opts.config)
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    console.error(`dev:spark: ${err.message}`)
    return 2
  }

  let release
  try {
    release = acquireLock(opts.lock)
  } catch (err) {
    if (!(err instanceof LockHeldError)) throw err
    console.error(`dev:spark: ${err.message}`)
    return 3
  }

  let fakes
  try {
    fakes = await startFakes({ obsUrl: opts.obs })
  } catch (err) {
    release()
    throw err
  }
  const stop = async () => {
    release()
    await fakes.stop().catch(() => {})
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  console.log(`dev:spark: OBS ${opts.obs ? 'real hub (already up)' : 'fake'} at ${fakes.overrides.obs_hub_ws_address}, SRS fake at ${fakes.overrides.srs_server_host}`)
  if (opts.noBot) {
    console.log('dev:spark: ready (no bot)')
    return null // keep running until signalled
  }
  try {
    loadConfig(require('nconf'), opts.config, fakes.overrides)
    require('./app.js') // starts the bot with the singleton nconf configured above
  } catch {
    // The message could quote the config; say nothing about it
    console.error('dev:spark: could not load the config or start the bot')
    release()
    await fakes.stop().catch(() => {})
    return 1
  }
  console.log('dev:spark: bot started (Ctrl-C to stop)')
  return null
}

module.exports = { parseArgs, checkObsAllowed, checkConfigPath, acquireLock, startFakes, loadConfig, UsageError, LockHeldError, REMINDER, DEFAULT_CONFIG, OBS_FREEZE }

if (require.main === module) {
  main().then((code) => { if (code !== null) process.exit(code) })
}

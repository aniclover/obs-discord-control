// `npm run dev:spark`: runs the bot on spark against the DEV Discord (dev bot token, dev control channel)
// with the fake OBS and fake SRS from test/fakes (or a real hub that is already up, via --obs).
//
//   npm run dev:spark -- [config-path] [--obs <ws-url>] [--lock <path>] [--no-bot] [--james-ok]
//
// Rules (issue #2):
// - The config is read from a path outside this worktree and is never printed, logged, copied or edited.
//   obs_hub_ws_address and srs_server_host are overridden in memory with the fakes' addresses.
// - One instance at a time on spark (lock file). Do not run while the bot is started on linux-azure.
// - Dev Discord only: the prod-copy config is refused by name.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const REPO_DIR = __dirname
const DEFAULT_CONFIG = '/home/jkao/dev/unison-manager/secrets/obs-discord-control.dev.config.yaml'
const PROD_COPY_NAME = 'obs-discord-control.config.yaml'
const DEFAULT_LOCK = path.join(os.tmpdir(), 'obs-discord-control-dev-spark.lock')
const REMINDER = 'REMINDER: do not run while the bot is started on linux-azure (rehearsals or the show).'
// The real hub may not be connected to from this date without James's OK (issue #2)
const OBS_FREEZE = new Date('2026-12-27T00:00:00Z')

class UsageError extends Error {}
class LockHeldError extends Error {}

function parseArgs(argv) {
  const opts = { config: process.env.OBS_DISCORD_CONTROL_DEV_CONFIG || DEFAULT_CONFIG, obs: null, lock: DEFAULT_LOCK, noBot: false, jamesOk: false }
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

/** Refuses a config that is the prod copy, lives in a worktree, or is readable by others. Never reads it. */
function checkConfigPath(configPath, repoDir = REPO_DIR) {
  const resolved = path.resolve(configPath)
  if (path.basename(resolved) === PROD_COPY_NAME) {
    throw new UsageError(`${PROD_COPY_NAME} is the prod copy; this runs on the dev Discord with a dev config`)
  }
  const rel = path.relative(repoDir, resolved)
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    throw new UsageError('the config must live outside the worktree')
  }
  let stat
  try {
    stat = fs.statSync(resolved)
  } catch {
    throw new UsageError(`config file not found: ${resolved}`)
  }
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

/** Single-instance lock: exclusive create. A lock whose pid is gone is stale and is taken over. */
function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      fs.writeSync(fd, String(process.pid))
      fs.closeSync(fd)
      let released = false
      return () => {
        if (released) return
        released = true
        try { fs.unlinkSync(lockPath) } catch { /* already gone */ }
      }
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      const holder = parseInt(fs.readFileSync(lockPath, 'utf8'), 10)
      if (holder && pidAlive(holder)) throw new LockHeldError(`dev:spark is already running (pid ${holder}, lock ${lockPath})`)
      fs.unlinkSync(lockPath) // stale
    }
  }
  throw new LockHeldError(`could not take the lock ${lockPath}`)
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

  const fakes = await startFakes({ obsUrl: opts.obs })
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

module.exports = { parseArgs, checkObsAllowed, checkConfigPath, acquireLock, startFakes, loadConfig, UsageError, LockHeldError, REMINDER, DEFAULT_CONFIG, PROD_COPY_NAME, OBS_FREEZE }

if (require.main === module) {
  main().then((code) => { if (code !== null) process.exit(code) })
}

# AGENTS.md

Discord bot that controls an OBS hub (via obs-websocket v5) and shows RTMP stream status from SRS. Node 26, CommonJS.

## Commands

- `npm ci`: install dependencies
- `npm test`: run all tests (root `*.test.cjs` and `test/**`; localhost only, no real OBS/SRS/Discord). `--test-force-exit` is needed because the root-level tests leave timers running
- `npm start`: run the bot (needs a local `config.yaml`, see below)

## Files

- `app.js`: entry point. Loads config, creates the managers, logs the discord.js client in, and routes interactions from the control channel to `CommandManager`.
- `obs.cjs`: `ObsManager`. Holds the obs-websocket connection (with auto-reconnect), tracks program/preview scenes and their media sources, and implements every OBS action (volume nudges, crossfade transition, media controls, timetable hotkeys and the timetable row).
- `srs.cjs`: `SrsManager`. Polls the SRS HTTP API for published RTMP streams.
- `commands.cjs`: `CommandManager`. Registers the `/obs` slash command, owns the status box message, and maps slash commands, buttons and select menus to `ObsManager` calls.
- `dev-spark.cjs` (`npm run dev:spark`): runs the bot on spark with the prod config (the bot is one instance that always runs as prod), with the fake OBS and SRS (or `--obs ws://obs-hub:4455` for a hub that is already up). Reads the config from outside the worktree (default `/home/jkao/dev/unison-manager/secrets/obs-discord-control.config.yaml`, mode 600; never printed, logged or copied). Takes a lock and prints a reminder: never run it while the bot is started on linux-azure. Needs devDependencies (it serves `test/fakes`).
- `cover.cjs`: `CoverWatcher`. Polls the cover endpoint and drives the blur switch; `fake-cover.cjs` is its fake endpoint.
- `probe.cjs`: manual script that prints scene data from a local OBS; not used by the bot.
- `hub-check.cjs`, `hub-check-blur.cjs`, `hub-check-cover.cjs`: manual checks against a real OBS hub; not part of `npm test`. `hub-check-filters.cjs` adds missing `Blur` filters for the two blur checks (the bot never creates filters).
- `fake-obs.cjs`: the one fake OBS (scenes, audio inputs, filters, events). Unit tests inject it as the manager's client; `test/fakes/obs-server.cjs` serves the same model over a real obs-websocket v5 socket.
- Tests: root-level `*.test.cjs` (unit tests with the injected `FakeObs`) and `test/*.test.cjs` (managers over the wire: fake OBS server, fake SRS HTTP API in `test/fakes/`, discord.js stubs). `npm test` runs both layouts. Fixtures are synthetic: no real names, tokens or ids.

## Rule: never print or commit `config.yaml`

`config.yaml` holds the Discord bot token and server/channel ids. It is git-ignored; only `config.yaml.template` is tracked. Do not read it into output, paste it, or add it to a commit.

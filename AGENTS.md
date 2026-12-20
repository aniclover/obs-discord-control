# AGENTS.md

Discord bot that controls an OBS hub (via obs-websocket v5) and shows RTMP stream status from SRS. Node 26, CommonJS.

## Commands

- `npm ci`: install dependencies
- `npm test`: run the tests (`node --test`, no network, no real OBS/SRS/Discord)
- `npm start`: run the bot (needs a local `config.yaml`, see below)

## Files

- `app.js`: entry point. Loads config, creates the managers, logs the discord.js client in, and routes interactions from the control channel to `CommandManager`.
- `obs.cjs`: `ObsManager`. Holds the obs-websocket connection (with auto-reconnect), tracks program/preview scenes and their media sources, and implements every OBS action (volume nudges, crossfade transition, media controls, timetable hotkeys).
- `srs.cjs`: `SrsManager`. Polls the SRS HTTP API for published RTMP streams.
- `commands.cjs`: `CommandManager`. Registers the `/obs` slash command, owns the status box message, and maps slash commands, buttons and select menus to `ObsManager` calls.
- `probe.cjs`: manual script that prints scene data from a local OBS; not used by the bot.
- `test/`: `*.test.cjs` tests plus `test/fakes/` (fake obs-websocket server, fake SRS HTTP API, discord.js stubs). Fixtures are synthetic: no real names, tokens or ids.

## Rule: never print or commit `config.yaml`

`config.yaml` holds the Discord bot token and server/channel ids. It is git-ignored; only `config.yaml.template` is tracked. Do not read it into output, paste it, or add it to a commit.

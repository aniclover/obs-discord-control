# obs-discord-control
Discord bot for controlling OBS hubs for multi-performer festivals

## Config

Copy `config.yaml.template` to `config.yaml` and fill it in. `config.yaml` holds the Discord token and is never committed.

## Hub check (`hub-check.cjs`)

Runs the bot's own transition handlers against a real OBS and reads the audio result back over obs-websocket (issue #4). It needs the hub, so it is not part of `npm test`.

Environment:

- `OBS_HUB_WS_ADDRESS` (required) — obs-websocket URL, for example `ws://obs-hub:4455`.
- `OBS_HUB_WS_PASSWORD` — obs-websocket password. Omit it when OBS WebSocket authentication is off. Never commit one.
- `HUB_CHECK_MASTER` — name of the OBS input that carries the stream mix. Default `Master`.
- `HUB_CHECK_TARGET_DB` — transition target the check sets before each transition. Default `-12.5`.
- `HUB_CHECK_PROGRAM_DB` — level the check raises a program source to when its fader is at -inf. Default `-20`.

```
OBS_HUB_WS_ADDRESS=ws://obs-hub:4455 OBS_HUB_WS_PASSWORD=... node hub-check.cjs
```

OBS must be in Studio Mode with a media source in both program and preview. The check plays media, moves faders and clears OBS mute, records every fader and mute it touches first, and restores them at the end, including the media playback state. It never starts a stream and needs no Discord token.

It prints one `PASS`/`FAIL` line per step and exits `1` if any step fails:

1. connect over obs-websocket;
2. OBS is in Studio Mode;
3. the program source is audible and `Master` reads a level;
4. a full transition (the `transition` button) swaps program and preview;
5. the outgoing source's fader is -inf (obs-websocket reports -100 dB) and its OBS mute is off;
6. the new program source is heard and `Master` carries no other media source;
7. silencing the new program source takes `Master` to -inf;
8. a second transition puts the original scenes back;
9. faders, mutes and media playback are restored.

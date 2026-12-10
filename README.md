# obs-discord-control
Discord bot for controlling OBS hubs for multi-performer festivals

## Config

Copy `config.yaml.template` to `config.yaml` and fill it in. `config.yaml` holds the Discord token and is never committed.

## Hub check (`hub-check.cjs`)

Runs the bot's own transition handlers against a real OBS and reads the audio result back over obs-websocket (issue #4). It needs the hub, so it is not part of `npm test`.

Environment:

- `OBS_HUB_WS_ADDRESS` (required) — obs-websocket URL, for example `ws://<obs-host>:4455`.
- `OBS_HUB_WS_PASSWORD` — obs-websocket password. Omit it when OBS WebSocket authentication is off. Never commit one.
- `HUB_CHECK_MASTER` — name of the OBS input that carries the stream mix. Default `Master`.
- `HUB_CHECK_TARGET_DB` — transition target the check sets before the transition. Default `-12.5`. Empty means "not set" and falls back to the default; it never becomes 0 dB.
- `HUB_CHECK_PROGRAM_DB` — level the check raises a program source to when its fader is at -inf. Default `-20`. Empty means "not set".

```
OBS_HUB_WS_ADDRESS=ws://<obs-host>:4455 OBS_HUB_WS_PASSWORD=... node hub-check.cjs
```

OBS must be in Studio Mode with a media source in both program and preview. The check plays media, moves faders and clears OBS mute. It records every fader, mute, media state and "RTMP All" scene item before touching it and restores them all at the end, one source at a time, keeping going when one restore fails. It never starts a stream and needs no Discord token.

Meters: it reads the `InputVolumeMeters` event and takes index 1 of each channel's `[magnitude, peak, inputPeak]` — the peak after the fader, which is what monitoring follows. Index 2 is measured before the fader. A meter counts as a level above -70 dBFS; below that is silence. A -80 dB fader measured about -62 dBFS in the mix (#4), so that leak fails the silence steps.

It prints one `PASS`/`FAIL` line per step and exits `1` if any step fails:

1. connect over obs-websocket and take the "RTMP All" scene-item snapshot (before `ObsManager` exists, because it writes those items on connect);
2. `ObsManager` loads program and preview;
3. OBS is in Studio Mode;
4. the program source is audible and `Master` reads a level;
5. a full transition (the `transition` button) swaps program and preview;
6. the outgoing source's fader is -inf (obs-websocket reports -100 dB) and its OBS mute is off;
7. the new program source is heard and `Master` carries no other media source;
8. silencing the new program source takes `Master` to -inf;
9. the original program and preview scenes are restored with one studio transition, no crossfade;
10. every fader and mute the check touched is restored;
11. media playback is restored;
12. the "RTMP All" scene items are restored to the step 1 snapshot.

A restore that fails is printed as `FAIL` and the run exits `1`.

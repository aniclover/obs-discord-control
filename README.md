# obs-discord-control
Discord bot for controlling OBS hubs for multi-performer festivals

## Blur

One switch blurs the program picture: a `Blur` button on the status box's scene row, or `/obs blur state:on|off`. It enables a Scaling/Aspect Ratio filter named `Blur` on the media sources of the program scene (no transition, scene and keyers untouched) and disables it on every other source listed under `RTMP All`. Each state is `on` or `off` plus who set it, `manual` or `auto`, shown in the status box (`Blur: on (auto)`). A press (button or `/obs blur state:on|off`) is `manual` and holds until `/obs blur state:auto` or until a transition lands on another program scene; then the copyright watch's state applies (with no watch configured, blur goes off).

### Copyright watch

With `unison_cover_url` and `unison_cover_token` set (see `config.yaml.template`), the bot polls the URL every `cover_poll_secs` (default 5) with `Authorization: Bearer <token>`. The answer is `{cover, since, checkedAt, stale}`. `cover: true` calls the same blur switch (`auto`), and blur follows the program to each new scene while it stays true; `cover: false` switches it off. `stale: true` changes nothing and posts once per episode; a failed request keeps the state and posts once per outage. At startup the bot never switches blur off unless the endpoint says `cover: false` and no manual state is saved for the current scene. `node fake-cover.cjs [port]` serves a fake endpoint (bearer `test-token`) for trying it by hand.

Run `/obs blur_setup` once (not while streaming) to create the disabled filter on each listed source. It replies with scene items that have no bounding box; there the filter would shrink the picture instead of smearing it.

Tests: `npm test`.

### Hub check (`hub-check-blur.cjs`)

Drives `ObsManager`'s blur switch against a real OBS over obs-websocket and reads the result back, including a scene screenshot (issue #10). It needs the hub, so it is not part of `npm test`. No Discord token, no `config.yaml`, no stream, no recording.

Environment: `OBS_HUB_WS_ADDRESS` (required, for example `ws://<obs-host>:4455`), `OBS_HUB_WS_PASSWORD` (optional). Optional tuning: `HUB_CHECK_DSK_SCENES` (comma list of downstream-keyer scenes; default every scene named `DSK ...`), `HUB_CHECK_BLUR_RATIO` (default `0.5`), `HUB_CHECK_RESTORE_TOLERANCE` (default `0.25`).

```
OBS_HUB_WS_ADDRESS=ws://<obs-host>:4455 OBS_HUB_WS_PASSWORD=... node hub-check-blur.cjs
```

Put a clip with visible detail in program. The check refuses while streaming or recording, records the program/preview scenes and every filter under `RTMP All`, runs setup, switches blur on and off (checking the filters, the scene name, the DSK scenes and a sharpness measure of the program scene: mean absolute neighbour difference), then removes the filters it created and restores everything it recorded, so the hub keeps no collection edit. One `PASS`/`FAIL` line per step; it ends with `RESULT: PASS (n/n steps)` and exits `0` only on a pass.

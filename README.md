# obs-discord-control
Discord bot for controlling OBS hubs for multi-performer festivals

## Blur

One switch blurs the program picture: a `Blur` button on the status box's scene row, or `/obs blur state:on|off`. It enables a Scaling/Aspect Ratio filter named `Blur` on the media sources of the program scene (no transition, scene and keyers untouched) and disables it on every other source listed under `RTMP All`. Manual blur ends when a transition lands on another program scene.

Run `/obs blur_setup` once (not while streaming) to create the disabled filter on each listed source. It replies with scene items that have no bounding box; there the filter would shrink the picture instead of smearing it.

Tests: `npm test`.

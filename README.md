# obs-discord-control
Discord bot for controlling OBS hubs for multi-performer festivals

## Config

Copy `config.yaml.template` to `config.yaml` and fill it in. `config.yaml` holds the Discord token and is never committed.

## Faders after a scene change

After the program or preview scene changes, every media source the bot handles (in program, in preview or in `RTMP All`) that is not in Program is set to -inf. Microphones, desktop audio and other inputs are not touched.

- A source in Program is never lowered. After a change the bot's crossfade did not make (a cut, or a change in OBS), the first media source of the program scene is raised to the Transition Target Volume if it is at -inf; one above -inf keeps its level.
- The bot waits while a transition runs and while the program scene is not read; a newer scene change replaces the older pass.
- A stopped transition leaves the levels as its message says; the next scene change lowers as usual. If a third scene is on program then, its first source is brought up at once, and the transition's two sources, where that scene does not show them, go to -inf: without waiting if the transition was never triggered in OBS, else once OBS has no transition running.
- While mute is on nothing is raised, and mute off does not bring back a source that has left Program.
- A source that Program shows through a nested scene or a group is in Program too: it is never lowered, not by the crossfade either when the incoming scene shows it that way. The bot does not raise it either; one it had lowered is named in the status box.
- A pass with a refused request is tried again 3 times, 2 s apart. What OBS refused is named in the status box until a later pass succeeds.
- Connecting or reconnecting moves no fader.

`/obs mute_preview muted:True` sets every media source of the preview scene to -inf, except those also in Program, and says so. The blue 🔇 button after 🔊 in the preview row does the same and tells only the presser what it did not silence. During a transition both are refused, and so is `muted:False`. Neither changes the Transition Target Volume. The preview row is play/pause, reload, softer, louder, mute; the picture button (🖼️) is on the Blur/Mute row.

Transition is refused while Preview and Program show the same scene: there is nothing to transition to. From a scene without a media source, the Transition fades the incoming source up. A source that the incoming scene shows too is never faded down: first in both scenes, it goes up from its level to the Transition Target Volume, and stays where it is if that is lower; otherwise it keeps its level. The press is also refused when OBS shows other scenes than the bot had at the press.

## Transition crossfade

The sound crosses over 10 s, and the picture is triggered 5 s in. The crossfade is a straight line in amplitude, so the two sources add up to one: at time t of the fade time T the outgoing fader is at its own level + 20·log10(1 − t/T) dB, the incoming one at the target + 20·log10(t/T) dB.

| Time | Outgoing | Incoming |
|---|---|---|
| 0 s | its level | -80 dB |
| 2.5 s | 2.5 dB under its level | 12 dB under the target |
| 5 s | 6 dB under | 6 dB under |
| 7.5 s | 12 dB under | 2.5 dB under |
| 10 s | -80 dB, then -inf | the target |

Each fader gets about one write every 100 ms, never two at once, with the value for the moment it is sent: a slow or dropped write does not stretch the fade. An incoming source already above its curve waits until the curve passes it; one at or above the target is left alone. After a write OBS does not answer, that fader gets only its final write. For the incoming source, that write waits until the fade time is over while the program source is being faded down. After an unanswered play request, the incoming fader tries its next curve step. A silence of either source that is still unanswered at the press is waited for before the fades start, so they start at the real levels; after a silence that got no answer the fader is read, and if that fails too the last known level is used.

If the bot stops or loses OBS in the middle of a fade, the faders stay where they are, and connecting again moves none: halfway both sources are about 6 dB down and both audible, nearer either end one is close to full level and the other low. Set the two faders in OBS.

## RTMP All

The `RTMP All` scene carries the audio meters and audio path of the media sources. The bot keeps the items of the program and preview sources switched on there and all others off. After a scene change it reads the item list, sets every item (also one added since it connected, and every item of a source), then reads the list back once and corrects a difference. A program or preview scene that could not be read is read again, 3 times, 2 s apart; until it is read, nothing is switched off. With Studio Mode off there is no preview, and only the program items are on. A failed request does not stop the others; the sync is tried again 3 times, 2 s apart, and then logged with the source's name. A source in Program that could still not be switched on is also named in the status box, to be switched on by hand in OBS; the line goes away when a later sync succeeds. There is no polling: a change made by hand in `RTMP All` is corrected at the next scene change.

## Preview dB

The "Preview dB" menu, `/obs preview_volume` and the preview volume buttons set the level of the preview source. A source whose fader is at -inf stays there, so nothing is heard early: only the transition target changes, and the transition fades it up to that level. A pick never raises the preview: one that is already audible follows it down, not up. Neither a pick nor a volume button moves a source that is also in Program. Each press is shown in the status box's `Last press` line. A menu pick is also answered privately; a volume button only when it could not do what was asked, or while mute is on.

The bot replaces the status box every 50 minutes, because Discord takes half a minute to edit an older message. The new box is sent without a notification sound; the old one keeps working for 2 more minutes and is then deleted (or loses its buttons). One edit of the box is out at a time, for 15 s at most; a new box also comes when Discord says the old one is gone, or after 3 failed edits in a row.

The status box also shows the preview source's peak before the fader, held over the last 10 seconds, and names the "Preview dB" to pick for it:

`Preview peak: -3.0 dB. Suggested Preview dB: -17.5 dB`

The suggestion is the menu value that brings the peak nearest to -19.5 dB (the lower one on a tie), so that it lands at about -18 to -21 dB. When the transition target already is that value, the line says `Preview dB is right (-17.5 dB)`. Below a peak of -21 dB no value is enough, and the line says `Too quiet: 0 dB is the highest, ask the DJ for more level`. A recorded file gets the peak only. The suggestion is text: it moves no fader and not the target. The fader is not touched to measure the peak either. Without a number the line says why: `no sound yet (is it playing?)`, `OBS sends no level for this source` (OBS meters only active sources), `waiting for the level from OBS`, `no preview source` or `OBS is not connected`. The suggestion follows a new target at once, and the number new sound at the next status refresh.

When another source at -inf comes into preview, the target goes back to `obs.defaultTargetDb` (0 dB without it, see `config.yaml.template`).

## Timetable row

With `tt_row_scene`, `tt_row_item`, `tt_row_first_offset` and `tt_row_height` set (see `config.yaml.template`), the status box shows where the timetable stands. The bot reads the item's vertical position (`positionY`) over obs-websocket. The row is 1 + (position − first offset) ÷ row height.

| Line | Meaning |
|---|---|
| `Timetable: row 3` | on row 3 |
| `Timetable: not on a row` | below row 1, or more than a quarter of a row from a row |
| `Timetable: not readable` | the item is not found, or OBS did not answer the read |
| `Timetable: N/A` | not read yet, or the movement is still being waited for |

After a timetable key (an arrow, or a transition that advances the timetable) the bot waits `timetable_move_ms` (default 1000), then reads every 100 ms until two reads agree, for at most 3 s more; at that limit it shows the last read. The arrows and the transition do not wait for this. Each status refresh, and each connect, reads the position once, so a move made elsewhere shows up too. With the settings unset, there is no line.

Hub check: press one arrow and then the other; the row in the status box follows the picture each time.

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

OBS must be in Studio Mode with a media source in both program and preview, and program and preview must be different scenes: with the same scene on both sides the check refuses (`FAIL  precondition: ...`, exit `1`) before changing anything. The check plays media, moves faders and clears OBS mute. It records every fader, mute, media state, `Blur` filter state and "RTMP All" scene item before touching it and restores them all on every exit — normal end, a failed step, Ctrl-C (`SIGINT`), `SIGTERM`, or a lost obs-websocket connection (it reconnects once) — one source at a time, keeping going when one restore fails. It uses temporary blur and mute state files, so the bot's own `blur-state.json` and `mute-state.json` are never overwritten. It never starts a stream and needs no Discord token.

Meters: it reads the `InputVolumeMeters` event and takes index 1 of each channel's `[magnitude, peak, inputPeak]` — the peak after the fader, which is what monitoring follows. Index 2 is measured before the fader, and only the preview-peak step uses it. A meter counts as a level above -70 dBFS; below that is silence. A -80 dB fader measured about -62 dBFS in the mix (#4), so that leak fails the silence steps.

It prints one `PASS`/`FAIL` line per step and exits `1` if any step fails:

1. connect over obs-websocket, take the "RTMP All" scene-item snapshot and record the `Blur` filter states (before `ObsManager` exists, because it writes those items and switches those filters on connect);
2. `ObsManager` loads program and preview;
3. OBS is in Studio Mode;
4. the program source is audible and `Master` reads a level;
5. a full transition (the `transition` button) swaps program and preview;
6. the outgoing source's fader is -inf (obs-websocket reports -100 dB) and its OBS mute is off;
7. the new program source is heard and `Master` carries no other media source;
8. the old program source, now in preview at -inf, reports an input peak before the fader above -70 dBFS. The step name says whether it is a `live source` or a `recording` (run the check once with each in program to cover both);
9. silencing the new program source takes `Master` to -inf;
10. the original program and preview scenes are restored by name after OBS's transition-ended event and transition cursor reaches 1.0 (the restore never triggers a studio transition); if the wait runs out, the step fails and names the scenes to set by hand;
11. the `Blur` filters the manager switched off are restored to the step 1 state;
12. every fader and mute the check touched is restored;
13. media playback is restored;
14. the "RTMP All" scene items are restored to the step 1 snapshot.

A restore that fails is printed as `FAIL` and the run exits `1`. The restore reads OBS back after writing: every `Blur` filter, "RTMP All" item and fader still changed is named in the `FAIL` detail and again under `still changed in OBS`. The scene restore waits for any running transition (its transition-ended event, then the cursor; a scene override does not follow the selected transition's cursor), sets the program only when it differs, waits for that transition, then sets the preview and reads both back; if a wait runs out it prints the program and preview to set by hand. If the connection dropped while a transition was running and its end event was missed, the restore gives the cursor 20 s and then decides from the cursor instead of failing the scenes as still running. Ctrl-C and `SIGTERM` print `stopping and restoring OBS, please wait`, then restore before exiting. The restore code is shared with the blur and cover checks (`hub-check-restore.cjs`).

## Blur

One switch blurs the program picture: a `Blur` button on the status box's Blur/Mute row, or `/obs blur state:on|off`. It enables a Scaling/Aspect Ratio filter named `Blur` on the media sources of the program scene (no transition, scene and keyers untouched) and disables it on every other source listed under `RTMP All`. A press of the `Blur` or `Mute` button posts no message, so the buttons stay where they are: the status box shows it (`Last press: Blur on by <name>, 13:19`, in the bot's time zone), and only the person who pressed is told, privately, when the switch failed or was incomplete. `/obs blur` and `/obs mute` post who did it in the control channel.

The status box says who holds the blur:

| Status | How it got there | What it does |
|---|---|---|
| `on (auto)`, `off (auto)` | the default | follows the copyright watch (with no watch configured, off) |
| `on (button)` | the `Blur` button turned it on | stays on, on every scene, until the button turns it off; a warning that comes and clears changes nothing |
| `off (this warning)` | the button turned it off during a warning | off until the watch reads clear, answers `active: false`, or reports a warning with another `since`; then automatic again |
| **`MANUAL: warnings are ignored, /obs blur state:auto to end`** | `/obs blur state:on` or `state:off` | warnings are ignored, on every scene and after a restart, until `/obs blur state:auto`; the button changes the picture but does not end manual |

The button never makes the blur manual: off with no warning is automatic again at once. "During a warning" goes by the latest fresh reading, so an outage or a stale answer neither starts nor ends "off for this warning". An answer or a press without `since` cannot tell two warnings apart, so it ends nothing. `/obs blur state:on|off` while OBS is not connected answers that nothing changed. With no reading since a restart, a button off counts as this warning only if the automatic blur was on. `/obs blur state:auto` ends every hold. All holders survive a restart; a state file from an older version with a manual press loads as `on (button)` when it was on and as `auto` when it was off (its off does not say whether there was a warning). While held or automatic, blur follows the program to each new scene. Presses during a running switch: the last one wins. During a transition nothing comes off: following and auto wait for OBS's transition-ended event. If the bot's own transition is interrupted and no such event comes, they apply once the bot's fade and OBS's transition time are over.

With `unison_cover_url` and `unison_cover_token` set (see `config.yaml.template`), the bot polls the URL every `cover_poll_secs` (default 2) with `Authorization: Bearer <token>` and `X-OBS-Connected: yes` or `no` (whether the bot's obs-websocket connection to OBS is up). The answer is `{cover, since, checkedAt, stale}` and may carry `active`. `cover: true` calls the same blur switch (`auto`), and blur follows the program to each new scene while it stays true; `cover: false` turns blur off; a button blur or a manual blur is left as it is. The watch never changes mute. `stale: true` changes nothing and posts at once that the watch cannot see when it carries a timestamp `checkedAt`; without one it follows the same notice time as a failed request. A failed request (including a timeout after `cover_timeout_secs`, default 1.5, a non-2xx answer or a malformed one) keeps the state; the channel is told only after `cover_outage_notice_secs` (default 90; empty means 90) without a usable answer, from its own timer, and a shorter gap is only logged. No answer means blind unless the last fresh answer said `active: false`, also when the app has not answered since the bot started. The line is `The copyright watch cannot see YouTube. The blur stays as it is. Watch the stream for a suspension yourselves and act by hand until I say the watch is back.` It is posted again every 30 minutes while blind, also across a bot restart, and nothing but the warnings themselves ever changes the blur or the sound. A change between stale and no answer posts nothing new. The first fresh, not stale answer after a posted line posts `The copyright watch can see YouTube again.` For 5 minutes after that line, the next stale answer waits the notice time too; no answer keeps its notice time. `active: false` in the answer means there is nothing to watch: it posts nothing and starts no outage, and if a cannot-see line is out it ends with `ℹ️ The copyright watch is off now: there is no stream to watch.`; blur stays as it is, as for `stale`, and a missing `active` means true. Blur is applied before any post, and posts are sent in order on their own; a post that Discord does not take is retried on later polls while it is still true, and no see-again line goes out if its cannot-see line was never taken. Whether the cannot-see line was posted, since when and last when, is saved in `blur_state_file` across restarts; the first good answer after a restart posts that the watch can see again. Polls back off step by step while the endpoint fails, up to about 10 s, and return to `cover_poll_secs` after the first answer. The post and log name only a status code or a fixed reason, never the request error text, which can echo the token. A `config.yaml` that does not parse stops the bot with the line and column only, not the parser's quote of the file. SIGTERM/SIGINT stop the poll loop before the process exits. At startup an automatic blur is never switched off unless the endpoint says `cover: false`; a saved button or manual state is applied as it was. `node fake-cover.cjs [port]` serves a fake endpoint (bearer `test-token`) for trying it by hand.

The scene collection must already hold the filters; the bot only switches `Blur` on and off. Each source listed under `RTMP All` needs a Scaling/Aspect Ratio filter named exactly `Blur`: resolution `16x9` (strong enough to leave only colour patches, and the same shape as the picture so there are no bars), sampling bilinear, disabled, and another enabled video filter after it in its filter list, for example a colour correction filter named `Blur helper (keep on)`. Filters without video rendering (audio-only filters, `vst_filter`, `async_delay_filter`) do not count. When `Blur` is the last enabled video filter the picture stays sharp. Every enabled scene item that shows such a source and is on the canvas needs a bounding box (scale to inner bounds, 1920x1080); without one the filter shrinks the picture to a thumbnail instead of smearing it. An enabled item without bounds and with scale 0 also fails, because the bot fits a media item to the frame when its scene goes to preview. Disabled items and items wholly outside the canvas are listed as not checked; enabled cropped items without bounds are listed as "look at this one" warnings; neither fails the check. An idle source with no picture size yet is judged by its anchor position: outside the canvas is listed as not checked, inside fails. A rotated item is treated as on the canvas. In `RTMP All` itself the items stay at scale 0 with no bounding box, so the scene feeds the audio meters and shows no picture; the check expects that and fails an item there that is visible (scale above 0, or a bounding box with a size). A source without the filter is named: to the presser for the `Blur` button, in the control channel for `/obs blur`.

Tests: `npm test`.

## Mute

One switch silences the program sound: a `Mute` button beside `Blur` on the status box's Blur/Mute row (the row of the old placeholder program volume menu), or `/obs mute state:on|off|auto`. Mute uses the fader and the same silence helper the transitions use, never OBS's own mute. Each state is `on` or `off` plus who set it, `manual` or `auto`. A press is `manual` and holds until the next press, `/obs mute state:off` or `auto`. It stays on through the bot's Transition, also one that is stopped or that a third scene overtakes, and the next press then brings the sound back. A cut made in OBS with no Transition of the bot running still ends it, once the program has settled on the other scene. The copyright watch never mutes.

While mute is on, these hold:

- The bot writes no level above -inf: a transition, a press, a rollback or a restart changes only the base level, the level the source should play at without mute.
- Held at -inf are the media sources of the program scene and of the preview scene, and every source silenced before, whatever scene it has moved to: OBS sends each playing source to the stream through its fader.
- A source deleted in OBS is no longer held; a renamed one stays held under its new name (a rename made while the bot is down loses its base level). A source added to the program or preview scene joins.
- A silence is sent at once, also while an older write to the source is unanswered; the fader is read again when that write has ended.
- A fader a person moves is left where they put it, a transition included, until the next `/obs mute state:on` or `Mute` press that turns mute on. A level the bot sent and got no answer for is never taken for a person's move.
- The volume buttons, preview `Unmute` and preview volume change only the base level, and say that it takes effect when mute goes off.

After a scene change under a mute the watch does not turn mute off before the faders have been seen to: while the bot waits to try a refused request again, mute stays on, for at most three more tries, 2 s apart. It never stays on because those failed. A mute that goes off before this is done, or after it was given up, raises only sources that are in Program; with the program scene not read, the status box names the sources to check.

Mute off puts every held source at its base level: a source found at -inf stays there, one that left the program by a cut made in OBS stays at -inf (see [Faders after a scene change](#faders-after-a-scene-change)), the source a transition brought in goes to the target and the one it faded out stays at -inf. A person's level wins over the target.

The status box shows `Mute: on (manual)` only once every held source and every media source of the program and preview scenes reads -inf; until then it shows `Mute: NOT CONFIRMED, sound may be on`. While OBS is asked again for the two scenes of a Transition, the sources they had at the press count. A write OBS refuses or does not answer is checked by reading the fader back, and tried again every 2 s. A mute fails, says so and leaves a running transition alone only when OBS refuses to silence a source of the program, or one a running transition brings in, or when the program sources cannot be read. A refusal on any other held source leaves mute on, not confirmed and retried, and it is silenced again before a transition switches. The flag and the base levels are saved in `mute_state_file` (default `mute-state.json` next to `blur_state_file`) before each write; during a transition both the level from before the press and the one for after it are saved, and a restart picks by the scene in program. A saved manual mute stays on after a restart, on the scene it was made on or the one a Transition was bringing in. A saved `source: auto` mute from an older version is cleared on restart and the sound comes back at its base levels, also when the watch is unreachable. When OBS cannot be reached while a step is due, the step is done after the reconnect. The blur step is logged with its time (`Cover: blur on after ... ms`).

### Hub check (`hub-check-blur.cjs`)

Drives `ObsManager`'s blur switch against a real OBS over obs-websocket and reads the result back, including a scene screenshot (issue #10). It needs the hub, so it is not part of `npm test`. No Discord token, no `config.yaml`, no stream, no recording.

Environment: `OBS_HUB_WS_ADDRESS` (required, for example `ws://<obs-host>:4455`), `OBS_HUB_WS_PASSWORD` (optional). Optional tuning: `HUB_CHECK_DSK_SCENES` (comma list of downstream-keyer scenes; default every scene named `DSK ...`), `HUB_CHECK_BLUR_RATIO` (default `0.5`), `HUB_CHECK_RESTORE_TOLERANCE` (default `0.25`), `HUB_CHECK_REQUEST_TIMEOUT_MS` (default `5000`; a non-positive value uses the default). Every obs-websocket request the check sends, and the connect and reconnect handshake, has this time limit; a timeout is treated as a lost connection (reconnect once, restore, else list what is still changed). A change whose request timed out may still land in OBS, so the restore tries its undo blindly (the scenes are only rewritten when they differ) and prints it as FAIL with `may still take effect: check it`. Ctrl-C waits for any running OBS transition before restoring, so it can take longer than the request time limit.

```
OBS_HUB_WS_ADDRESS=ws://<obs-host>:4455 OBS_HUB_WS_PASSWORD=... node hub-check-blur.cjs
```

Put a clip with visible detail in program; OBS must be in Studio Mode. The check refuses while streaming or recording, records the program/preview scenes, every filter under `RTMP All` and the `RTMP All` scene-item enabled states, and fails naming the scene and item when an enabled scene item that shows a source under `RTMP All` has no bounding box (`OBS_BOUNDS_NONE`) on the canvas (or has scale 0), in any scene, group or nested scene. In `RTMP All` itself the items stay at scale 0 with no box; an item there that is visible (scale above 0, or a bounding box with a size) fails instead. An item whose transform, bounds type, scale or box size cannot be read also fails. Disabled and wholly-off-canvas items are listed as not checked; enabled cropped items without bounds are listed as "look at this one"; neither fails. An idle source with no picture size yet is judged by its anchor position (outside: not checked; inside: fails); a rotated item is treated as on the canvas, and a flipped (negative scale) item is judged by its normalized rectangle. It adds the `Blur` filter (disabled) and `Blur helper (keep on)` (enabled) to any source that lacks `Blur`, fails naming the source when no enabled video filter follows `Blur`, switches blur on and off (checking the filters, the scene name, the DSK scenes and a sharpness measure of the program scene: mean absolute neighbour difference), and makes one Studio Mode transition to the scene before it judges the picture. With blur on the picture must stay soft and still fill the frame: at least 95 % of the 16x9 tiles that had detail (luma range >= 8) before blur must still have detail (range >= 1) with blur on. It then removes the filters it added and restores the filter states, the program and preview scenes, and the `RTMP All` scene-item enabled states, also when it fails half-way, on Ctrl-C/SIGTERM, or after a lost connection (it reconnects once and restores, also when the loss happens during the restore; otherwise it lists what is still changed in OBS, naming scenes, sources and filters, and exits non-zero), so the hub keeps no collection edit. It judges a scene screenshot after its own transition, not what Program sends out; when it judged the picture it ends with a line asking the operator to look at the Program pane. One `PASS`/`FAIL` line per step; it ends with `RESULT: PASS (n/n steps)` and exits `0` only on a pass.

### Hub check (`hub-check-cover.cjs`)

Runs the cover watcher and the blur switch against a real OBS, polling a fake cover endpoint that the script serves itself on localhost (issue #9). It reuses `hub-check-blur.cjs` for the picture measure and the restore, and like it checks the bounding boxes and the enabled video filter after `Blur`, adds any missing `Blur` filter and `Blur helper (keep on)`, and removes the filters it added afterwards. It checks that `cover: true` blurs at once and no fader moves for longer than the old 20 s (the wait ends at once on Ctrl-C or a lost connection, and a fader that moves during it fails the step), outage and stale answers hold the blur, a button off during a warning holds until the clear reading, button on and off leave blur automatic so the next warning blurs without a scene change, `/obs blur state:on` holds through a clear reading until `state:auto`, `/obs blur state:off` holds across a scene change, and `cover: false` turns the blur off. It restores the same way on a failure, Ctrl-C/SIGTERM or a lost connection (reconnecting once, else listing what is still changed), and puts every fader, OBS mute and the enabled state of every `RTMP All` item back, also when a step fails or the run is stopped. No Discord token, no `config.yaml`, no real endpoint, no stream, no recording; it refuses while streaming or recording.

```
OBS_HUB_WS_ADDRESS=ws://<obs-host>:4455 OBS_HUB_WS_PASSWORD=... node hub-check-cover.cjs
```

Stop any running bot first (it would react to the same scene changes). Put an audible test pattern or other detailed clip in program, and have a second scene with a different `RTMP All` media source (the preview scene is tried first; `HUB_CHECK_SECOND_SCENE` names one). Optional: `HUB_CHECK_SHOT_DIR` saves `cover-off.png` and `cover-on.png` there; `HUB_CHECK_POLL_SECS` (default `2`), `HUB_CHECK_NO_MUTE_WAIT_MS` (default `21000`), `HUB_CHECK_BLUR_RATIO`, `HUB_CHECK_RESTORE_TOLERANCE` and `HUB_CHECK_REQUEST_TIMEOUT_MS` as above. OBS must be in Studio Mode. The check switches to the second scene and back the way the bot does (preview, then the Studio Mode transition), with the watcher stopped, so only OBS's transition-ended event can move the blur; without it those steps fail and say `no SceneTransitionEnded from OBS`. Each scene step waits for that event, up to 15 s, and reads the blur a second after it, because a long transition (a Stinger) ends well after the program has changed. At the end, on a failure, and on Ctrl-C or SIGTERM it stops the poll, detaches the bot, restores the program and preview scenes, then the filters it added (`Blur` and `Blur helper (keep on)`), then the `RTMP All` item enabled states, then every fader and OBS mute. A lost connection is restored after one reconnect, or listed as still changed. SIGKILL cannot be restored. Pass: `RESULT: PASS (28/28 steps)` and exit `0`.

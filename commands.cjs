
const { ObsManager } = require('./obs.cjs');
const { REST, Routes, Interaction, Channel, Message, EmbedBuilder, ActionRowBuilder, ButtonBuilder, StringSelectMenuBuilder, StringSelectMenuInteraction, SlashCommandBuilder, escapeMarkdown, MessageFlags, RESTJSONErrorCodes } = require('discord.js');

const commands = [
  new SlashCommandBuilder()
    .setName('obs')
    .setDescription('Control OBS (#obs-hub-control only')
    .addSubcommand(subcommand =>
      subcommand
        .setName('reboot')
        .setDescription('Reboot this bot.'))
    .addSubcommand(subcommand =>
      subcommand
        .setName('status')
        .setDescription('Create new status box'))
    .addSubcommand(subcommand =>
      subcommand
        .setName('list_scenes')
        .setDescription('List scenes'))
    .addSubcommand(subcommand =>
      subcommand
        .setName('blur')
        .setDescription('Blur the program picture on or off')
        .addStringOption(option =>
          option.setName('state')
            .setDescription('on/off: MANUAL, warnings are ignored until auto. auto: follow the copyright watch')
            .setRequired(true)
            .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }, { name: 'auto', value: 'auto' })))
    .addSubcommand(subcommand =>
      subcommand
        .setName('mute')
        .setDescription('Mute the program sound on or off')
        .addStringOption(option =>
          option.setName('state')
            .setDescription('on or off holds until auto or the next scene; auto clears the hold')
            .setRequired(true)
            .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }, { name: 'auto', value: 'auto' })))
    .addSubcommand(subcommand =>
      subcommand
        .setName('target_volume')
        .setDescription('Set transition target volume')
        .addNumberOption(option =>
          option.setName('db')
            .setDescription('Volume dB')
            .setRequired(true)))
    .addSubcommand(subcommand =>
      subcommand
        .setName('preview_volume')
        .setDescription('Set preview source volume')
        .addNumberOption(option =>
          option.setName('db')
            .setDescription('Volume dB')
            .setRequired(true)))
    .addSubcommand(subcommand =>
      subcommand
        .setName('mute_preview')
        .setDescription('Silence the preview source (fader to -inf) or bring it to the target volume')
        .addBooleanOption(option =>
          option.setName('muted')
            .setDescription('True for -inf, false for the target volume')
            .setRequired(true)))
];

const STATUSBOX_UPDATE_INTERVAL_MS = 10000;
// Discord takes half a minute for an edit of a message that is over an hour old.
const STATUSBOX_TTL_MS = 50*60*1000;
const STATUSBOX_EDIT_TIMEOUT_MS = 15000;
const STATUSBOX_EDIT_RETRY_MS = 2000;
const STATUSBOX_EDIT_FAILURES = 3; // in a row, then a new box
const STATUSBOX_SEND_RETRY_MS = 60000;
const STATUSBOX_OLD_MS = 2*60*1000; // how long a replaced box stays

const STATUSBOX_FIELD_MAX = 1024; // Discord refuses a longer field, and with it the whole box

const statusEmbed = new EmbedBuilder()
  .setColor('#0099ff')
  .setTitle('OBS Hub Status');

const programButtonActionRow = new ActionRowBuilder()
  .addComponents(
    new ButtonBuilder()
      .setCustomId('progPlayPause')
      .setEmoji('⏯️')
      .setStyle('Danger'),
    new ButtonBuilder()
      .setCustomId('progReload')
      .setEmoji('🔃')
      .setStyle('Danger'),
    new ButtonBuilder()
      .setCustomId('transition')
      .setEmoji('↔️')
      .setLabel('T')
      .setStyle('Danger'),
    new ButtonBuilder()
      .setCustomId('progSofter')
      .setEmoji('🔈')
      .setStyle('Danger'),
    new ButtonBuilder()
      .setCustomId('progLouder')
      .setEmoji('🔊')
      .setStyle('Danger')
  )

const previewButtonActionRow = new ActionRowBuilder()
  .addComponents(
    new ButtonBuilder()
      .setCustomId('prevPlayPause')
      .setEmoji('⏯️')
      .setStyle('Primary'),
    new ButtonBuilder()
      .setCustomId('prevReload')
      .setEmoji('🔃')
      .setStyle('Primary'),
    new ButtonBuilder()
      .setCustomId('prevSofter')
      .setEmoji('🔈')
      .setStyle('Primary'),
    new ButtonBuilder()
      .setCustomId('prevLouder')
      .setEmoji('🔊')
      .setStyle('Primary'),
    new ButtonBuilder()
      .setCustomId('prevMute')
      .setEmoji('🔇')
      .setStyle('Primary')
  )

const sceneButtonActionRow = new ActionRowBuilder()
  .addComponents(
    new ButtonBuilder()
      .setCustomId('upScene')
      .setEmoji('➕')
      .setStyle('Primary'),
    new ButtonBuilder()
      .setCustomId('downScene')
      .setEmoji('➖')
      .setStyle('Primary'),
    new ButtonBuilder()
      .setCustomId('ttRetract')
      .setEmoji('⬅️')
      .setStyle('Danger'),
      new ButtonBuilder()
      .setCustomId('ttAdvance')
      .setEmoji('➡️')
      .setStyle('Danger')
  )


const dbOptions = [
  { label: '0 dB', value: '0' },
  { label: '-2.5 dB', value: '-2.5' },
  { label: '-5 dB', value: '-5' },
  { label: '-7.5 dB', value: '-7.5' },
  { label: '-10 dB', value: '-10' },
  { label: '-12.5 dB', value: '-12.5' },
  { label: '-15 dB', value: '-15' },
  { label: '-17.5 dB', value: '-17.5' },
  { label: '-20 dB', value: '-20' },
  { label: '-22.5 dB', value: '-22.5' },
  { label: '-25 dB', value: '-25' },
  { label: '-27.5 dB', value: '-27.5' },
  { label: '-30 dB', value: '-30' }
]

const previewDBSelectRow = new ActionRowBuilder()
  .addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('selectPreviewDB')
      .setPlaceholder('Preview dB')
      .addOptions(dbOptions)
  )

// Blur and Mute take the row of the old placeholder program volume menu.
const blurMuteButtonActionRow = new ActionRowBuilder()
  .addComponents(
    new ButtonBuilder()
      .setCustomId('blur')
      .setLabel('Blur')
      .setStyle('Secondary'),
    new ButtonBuilder()
      .setCustomId('mute')
      .setLabel('Mute')
      .setStyle('Secondary'),
    new ButtonBuilder()
      .setCustomId('prevRetransform')
      .setEmoji('🖼️')
      .setStyle('Primary')
  )


// The buttons that report why a press did nothing, as the operator knows them.
const { MUTED_PRESS, isManualBlur } = require('./obs.cjs')
const MANUAL_BLUR = 'MANUAL: warnings are ignored, /obs blur state:auto to end'

const BUTTON_NAMES = {
  prevPlayPause: 'Preview play/pause (⏯️)',
  prevReload: 'Preview reload (🔃)',
  progPlayPause: 'Program play/pause (⏯️)',
  progReload: 'Program reload (🔃)',
  ttAdvance: 'Timetable advance (➡️)',
  ttRetract: 'Timetable retract (⬅️)'
}

const PREVIEW_FAILED = {
  disconnected: 'nothing changed, OBS is not connected.',
  'no-source': 'nothing changed, there is no preview media source.',
  refused: 'nothing changed, OBS refused the volume write.',
  unanswered: 'OBS did not answer. The change may have worked; check the status box.'
}

const leftAlone = (names) => `Left alone, also in Program: ${names.join(', ')}`

/** What silencing the preview did, from ObsManager's answer: the button and /obs mute_preview. */
function describePreviewMute(result) {
  if (!result) return 'No preview source'
  if (result.refused) return `Nothing changed: ${result.refused}.`
  return [
    result.silenced.length > 0 ? `Preview set to -inf: ${result.silenced.join(', ')}` : 'Nothing changed',
    result.failed.length > 0 ? `Could not set: ${result.failed.join(', ')}` : null,
    result.shared.length > 0 ? leftAlone(result.shared) : null
  ].filter(Boolean).join('. ')
}

/** What a preview level press did, from ObsManager's answer: the menu, /obs preview_volume and the nudge buttons. */
function describePreviewLevel({failed, targetDB, dB, moved, reading, noSource, stays}, muted) {
  const db = (value) => `${Number(value.toFixed(1))} dB`
  if (failed) {
    // A nudge moves the target even when the fader could not be written.
    if (targetDB === undefined) return `Preview dB: ${PREVIEW_FAILED[failed]}`
    const what = failed === 'refused' ? 'OBS refused the volume write.' : 'OBS did not answer the volume write.'
    return `Preview dB: ${what} The transition target is now ${db(targetDB)}.`
  }
  let text
  if (noSource) text = `there is no preview media source; the transition target is now ${db(dB)}`
  else if (reading) text = `the next transition fades up to ${db(dB)} (the preview scene is still being read, no fader moved)`
  else if (stays === 'program') text = `the transition target is now ${db(dB)}; no fader moved, the source is on air or Program is being read`
  else if (stays === 'lower') text = `the next transition fades up to ${db(dB)} (a pick does not raise the preview: it stays at its lower level until then)`
  else if (!moved) text = `the next transition fades up to ${db(dB)} (the preview stays silent until then)`
  else text = muted ? `preview level set to ${db(dB)}` : `preview now at ${db(dB)}`
  return `Preview dB: ${text}${muted ? `. ${MUTED_PRESS}` : ''}`
}

// Why the box has no preview peak.
const NO_PEAK = {
  disconnected: 'OBS is not connected',
  'no-source': 'no preview source',
  waiting: 'waiting for the level from OBS',
  silent: 'no sound yet (is it playing?)',
  'no-level': 'OBS sends no level for this source'
}

// The preview peak to aim for (it should land at about -18 to -21 dB), and below which no menu value is enough.
const PEAK_AIM_DB = -19.5
const PEAK_LOWEST_DB = -21

/** The "Preview dB" menu entry that brings a peak before the fader nearest to the aim; on a tie the lower one. */
function suggestPreviewDB(peakDB) {
  const off = (option) => Math.abs(peakDB + Number(option.value) - PEAK_AIM_DB)
  return dbOptions.reduce((best, option) =>
    off(option) < off(best) || (off(option) === off(best) && Number(option.value) < Number(best.value)) ? option : best)
}
module.exports.suggestPreviewDB = suggestPreviewDB

// An OBS request can fail where nobody waits for the outcome: log it, do not crash.
const logFailure = (err) => console.log('OBS request failed: '+err)

module.exports.CommandManager = class {
  /** @type {ObsManager} */
  obs = null;

  /** @type {SrsManager} */
  srs = null;
  
  /** @type {Channel} */
  channel = null;

  /** @type {Message} */
  message = null;

  #ready = false;
  #statusInterval = null;
  #replacing = false;
  #presses = 0;
  #lastPress = null; // {n, line, target?}: the newest press shown in the box
  #editing = null; // the edit of the current box that is on its way to Discord
  #editAgain = false; // and the box has changed since
  #editFailures = 0; // in a row
  #retrying = false; // a failed edit is waiting to be tried again
  #sendAfter = 0; // no new box before this time, after one that could not be sent
  #timers = new Set();
  
  async #updateStatusTick() {
    if (!this.#ready) return;
    if (!this.message) return this.#replaceStatusBox();
    if (!this.message.editable) return;
    // The old box is edited until the new one is there.
    if (Date.now() - this.message.createdAt > STATUSBOX_TTL_MS) this.#replaceStatusBox();

    // Every edit of the box goes through here, one at a time: the client sends queued edits one by one, so the box
    // would fall minutes behind.
    if (this.#editing) {
      this.#editAgain = true;
      return;
    }
    const edit = this.#editing = {};
    const message = this.message;
    let failure = null;
    let late = false;
    try {
      // await this.message.edit(msgTemplateFn(this.#timestamp(), this.obs))
      this.#updateEmbed();
      late = await this.#editBox(message);
    } catch (err) {
      failure = err;
    }
    // The box has been replaced meanwhile: what became of this edit changes nothing.
    if (edit !== this.#editing) return;
    this.#editing = null;
    const again = this.#editAgain;
    this.#editAgain = false;
    if (!failure && !late) {
      this.#editFailures = 0;
      if (again) this.#updateStatusTick();
      return;
    }
    console.log('Error when updating status: ' + (failure ?? 'no answer from Discord'));
    this.#editFailures++;
    if (failure?.code === RESTJSONErrorCodes.UnknownMessage || this.#editFailures >= STATUSBOX_EDIT_FAILURES) {
      this.#replaceStatusBox({failed: true});
    }
    // With the state of that moment. An edit that got no answer has had its wait.
    if (late) this.#updateStatusTick();
    else if (!this.#retrying) {
      this.#retrying = true;
      this.#later(STATUSBOX_EDIT_RETRY_MS, () => {
        this.#retrying = false;
        this.#updateStatusTick();
      });
    }
  }

  /** Resolves to true if Discord has not answered in time; what it answers later changes nothing. Rejects if it fails. */
  async #editBox(message) {
    let timer
    const late = new Promise((resolve) => { timer = setTimeout(resolve, STATUSBOX_EDIT_TIMEOUT_MS, true) })
    try {
      return await Promise.race([message.edit({embeds: [statusEmbed]}).then(() => false), late])
    } finally {
      clearTimeout(timer)
    }
  }

  #later(ms, work) {
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      work()
    }, ms)
    this.#timers.add(timer)
  }

  /**
   * One new box however many edits of the old one failed. A box that could not be sent is tried again a minute
   * later, or at once for /obs status (`asked`). So is one that replaced a failing box (`failed`) and fails too.
   */
  async #replaceStatusBox({asked = false, failed = false} = {}) {
    if (this.#replacing || (!asked && Date.now() < this.#sendAfter)) return
    this.#replacing = true
    try {
      await this.#newStatusBox()
      if (failed) this.#sendAfter = Date.now() + STATUSBOX_SEND_RETRY_MS
    } catch (err) {
      this.#sendAfter = Date.now() + STATUSBOX_SEND_RETRY_MS
      console.log('Error when sending a new status box: '+err)
    } finally {
      this.#replacing = false
    }
  }

  async #newStatusBox() {
    this.#updateEmbed();
    const message = await this.channel.send({embeds: [statusEmbed],
      components: [sceneButtonActionRow, previewDBSelectRow, previewButtonActionRow, blurMuteButtonActionRow, programButtonActionRow],
      // A box that takes another's place makes no sound.
      ...(this.message && {flags: MessageFlags.SuppressNotifications})});
    const old = this.message;
    this.message = message;
    // An edit of the old box that is still out holds nothing up.
    this.#editing = null;
    this.#editAgain = false;
    this.#editFailures = 0;
    if (old) this.#later(STATUSBOX_OLD_MS, () => this.#removeBox(old));
    this.#updateStatusTick();
  }

  /** A replaced box, sent by this process: delete it, or else take its buttons off. */
  async #removeBox(message) {
    try {
      await message.delete()
    } catch (err) {
      if (err?.code === RESTJSONErrorCodes.UnknownMessage) return
      try {
        await message.edit({components: []})
      } catch (second) {
        console.log(`Could not delete the old status box (${err}) or take its buttons off (${second})`)
      }
    }
  }

  #updateEmbed() {
    let previewSourcesString = "N/A"
    let programSourcesString = "N/A"

    if (this.obs.previewSceneName !== "RTMP All") {
      previewSourcesString = this.obs.previewSources.map(s=>s.status).join('\n')
    }

    if (this.obs.programSceneName !== "RTMP All") {
      programSourcesString = this.obs.programSources.map(s=>s.status).join('\n')
    }

    const timetable = this.obs.timetableStatus
    const timetableLine = timetable === undefined ? '' : `\nTimetable: \`${timetable ?? 'N/A'}\``

    statusEmbed.setFooter({ text: `Last updated: ${this.#timestamp()}` });
    statusEmbed.setFields(
      // { name: '\u200B', value: '\u200B' },
      { name: 'RTMP Server', value: this.srs.streamListMsg },
      // { name: '\u200B', value: '\u200B' },
      { name: 'OBS Hub', value: `Connected: \`${this.obs.isConnected}\`\nTransition Target Volume: \`${this.obs.transitionTargetDB} dB\`${this.#previewPeakLine()}\nTransition Crossfade: \`${this.obs.transitionCrossfadeDurationSecs} sec\`\nTransition Visual Delay: \`${this.obs.transitionVisualDelaySecs} sec\`\nBlur: ${this.#blurStatus()}\nMute: \`${this.#muteStatus()}\`${this.obs.faderNotice ? `\n⚠️ ${this.obs.faderNotice}` : ''}${this.#silentLine()}${this.#rtmpLine()}${this.#lastPressLine()}${timetableLine}`.slice(0, STATUSBOX_FIELD_MAX) },
      { name: 'Preview Scene', value: `${this.obs.previewSceneName}\n\`${previewSourcesString}\``, inline: true },
      { name: 'Program Scene', value: `${this.obs.programSceneName}\n\`${programSourcesString}\``, inline: true }
    )
  }
  
  // The preview's peak before the fader, and the "Preview dB" to pick for it.
  #previewPeakLine() {
    const peak = this.obs.previewPeak
    if (!peak) return ''
    if (peak.state !== 'level') return `\nPreview peak: ${NO_PEAK[peak.state]}`
    // The suggestion is made from the number as shown.
    const shown = Math.round(peak.dB * 10) / 10
    const line = `\nPreview peak: ${shown.toFixed(1)} dB`
    // Recorded files play at the configured default.
    if (peak.isLocal) return line
    if (shown < PEAK_LOWEST_DB) return `${line}. Too quiet: 0 dB is the highest, ask the DJ for more level`
    const {label, value} = suggestPreviewDB(shown)
    // Compared as the box shows them: a target read from a fader is not exactly the menu's number.
    const target = this.obs.transitionTargetDB
    const right = Number.isFinite(target) && Math.round(target * 10) / 10 === Number(value)
    return right ? `${line}. Preview dB is right (${label})` : `${line}. Suggested Preview dB: ${label}`
  }

  // A preview level line says what a transition will do: once the target has moved on, it says that too.
  #silentLine() {
    return (this.obs.silentInProgram ?? []).map((name) =>
      `\n⚠️ \`${name}\` is in Program at -inf: the bot lowered it while it was off air. Raise its fader in OBS to hear it`).join('')
  }

  #rtmpLine() {
    return (this.obs.rtmpNotOn ?? []).map((name) =>
      `\n⚠️ \`${name}\` is in Program but could not be switched on in "RTMP All": switch it on by hand in OBS`).join('')
  }

  #lastPressLine() {
    if (!this.#lastPress) return ''
    const {line, target} = this.#lastPress
    const now = this.obs.transitionTargetDB
    const replaced = target !== undefined && target !== now ? `; since replaced, the target is now ${now} dB` : ''
    return `\nLast press: ${line}${replaced}`
  }

  #blurStatus() {
    const {blurOn, blurSource} = this.obs
    const state = blurOn ? 'on' : 'off'
    if (isManualBlur(blurSource)) return `\`${state}\` **${MANUAL_BLUR}**`
    return `\`${state} (${blurSource === 'off' ? 'this warning' : blurSource})\``
  }

  /** `on` only once the silence is confirmed. */
  #muteStatus() {
    const {muteOn, muteSource, muteUnconfirmed} = this.obs
    if (!muteUnconfirmed) return `${muteOn ? 'on' : 'off'} (${muteSource})`
    return muteOn ? `NOT CONFIRMED, sound may be on (${muteSource})` : `off (${muteSource}), fader not restored yet`
  }

  #timestamp() {
    return new Date().toLocaleString( 'sv', { timeZoneName: 'short' } );
  }


  /**
   * @param {StringSelectMenuInteraction} interaction
   */
  async #select(interaction) {
    const pick = interaction.customId === 'selectPreviewDB'
    const done = pick
      ? this.#previewLevel(this.#startPress(interaction), this.obs.setPreviewSourceVolume(parseFloat(interaction.values[0]))) : null
    if (!pick) console.log("Select menu id: "+interaction.customId+" value: "+interaction.values[0])
    try {
      // await interaction.reply({content: null, ephemeral: true});
      await interaction.deferUpdate();
    } catch (err) {
      // Expect an error because content is null, so do nothing
    }
    if (pick) await this.#notify(interaction, (await done)?.text)
  }

  /** Show in the box what a preview level press did. Resolves to {result, text}. */
  async #previewLevel(press, pending) {
    const result = await pending
    if (!result) return null
    const text = describePreviewLevel(result, this.obs.muteOn)
    this.#showPress(press, text, result.failed ? undefined : result.targetDB)
    return {result, text}
  }

  // A nudge is pressed again and again: the presser is only told what the box's fader and target do not show.
  async #nudgePreview(interaction, pending) {
    const done = await this.#previewLevel(this.#startPress(interaction), pending)
    if (!done) return null
    const {result, text} = done
    return result.failed || result.noSource || this.obs.muteOn ? text : null
  }

  /** What a volume reply adds while the mute is on. */
  #mutedNote() {
    return this.obs.muteOn ? `. ${MUTED_PRESS}` : ''
  }

  #who(interaction) {
    return interaction.member?.displayName ?? interaction.user?.globalName ?? interaction.user?.username ?? 'someone'
  }

  /** Post a line in the control channel without pinging anyone. */
  #post(text) {
    return this.channel.send({ content: text, allowedMentions: { parse: [] } })
  }

  /** A button press, numbered so that an older one finishing late does not replace a newer one in the box. */
  #startPress(interaction) {
    const time = new Date().toLocaleTimeString('sv', {hour: '2-digit', minute: '2-digit'})
    return {n: ++this.#presses, by: `by ${escapeMarkdown(this.#who(interaction))}, ${time}`}
  }

  /** A press posts nothing: a new message would move the buttons away from the next press. */
  #showPress(press, what, target) {
    if (this.#lastPress?.n > press.n) return
    this.#lastPress = {n: press.n, line: `${what} ${press.by}`, target}
    this.#updateStatusTick()
  }

  /**
   * The Blur button (on === null: toggle) and /obs blur (on: true | false | 'auto'). Only the command makes the
   * blur manual. The command posts who did it in the control channel; the button shows it in the status box and
   * resolves to what only the presser is to be told, if anything.
   */
  async #blur(interaction, on) {
    const press = on === null ? this.#startPress(interaction) : null
    if (press && !this.obs.isConnected) return 'Blur: OBS is not connected.'
    try {
      let result
      if (on === 'auto') result = await this.obs.releaseBlurHold()
      else result = press ? await this.obs.toggleBlur() : await this.obs.setBlur(on, 'command')
      const missing = result?.missing?.length > 0
        ? `The scene collection lacks the Blur filter on: ${result.missing.join(', ')}.` : null
      if (press) {
        this.#showPress(press, `Blur ${result.on ? 'on' : 'off'}`)
        return missing
      }
      let text = on === 'auto'
        ? `${this.#who(interaction)} set blur to auto (now ${this.obs.blurOn ? 'on' : 'off'}).`
        : `${this.#who(interaction)} turned blur ${result.on ? 'on' : 'off'}.`
      if (on !== 'auto' && isManualBlur(this.obs.blurSource)) text += ` ${MANUAL_BLUR}.`
      if (missing) text += ` ${missing}`
      await this.#post(text)
    } catch (err) {
      console.log('Blur failed: '+err)
      const failed = `the switch failed (blur is ${this.obs.blurOn ? 'on' : 'off'}): ${err.message}`
      if (press) return `Blur: ${failed}`
      await this.#post(`${this.#who(interaction)} tried to turn blur ${on === 'auto' ? 'auto' : on ? 'on' : 'off'}, but ${failed}`).catch(() => {})
    }
    return null
  }

  /**
   * The Mute button (on === null: toggle) and /obs mute (on: true | false | 'auto'). As #blur.
   */
  async #mute(interaction, on) {
    const press = on === null ? this.#startPress(interaction) : null
    if (press && !this.obs.isConnected) return 'Mute: OBS is not connected.'
    try {
      let result
      if (on === 'auto') result = await this.obs.releaseMuteHold()
      else result = press ? await this.obs.toggleMute() : await this.obs.setMute(on)
      const unconfirmed = this.obs.muteUnconfirmed ? 'The faders are not confirmed yet: check the levels.' : null
      const state = (result?.on ?? this.obs.muteOn) ? 'on' : 'off'
      if (press) {
        this.#showPress(press, `Mute ${state}`)
        return unconfirmed
      }
      const text = on === 'auto'
        ? `${this.#who(interaction)} set mute to auto (now ${this.obs.muteOn ? 'on' : 'off'}).`
        : `${this.#who(interaction)} turned mute ${state}.`
      await this.#post(unconfirmed ? `${text} ${unconfirmed}` : text)
    } catch (err) {
      console.log('Mute failed: '+err)
      const failed = `the switch failed (mute is ${this.obs.muteOn ? 'on' : 'off'}): ${err.message}`
      if (press) return `Mute: ${failed}`
      await this.#post(`${this.#who(interaction)} tried to turn mute ${on === 'auto' ? 'auto' : on ? 'on' : 'off'}, but ${failed}`).catch(() => {})
    }
    return null
  }

  /**
   * @param {ButtonInteraction} interaction
   */
  async #button(interaction) {
    // A button that did nothing says why, to the presser only.
    let notice = null
    // What went wrong later, after the button was answered: a promise of a notice or null.
    let failure = null
    switch (interaction.customId) {
      case "upScene":
        this.obs.prevPreviewScene();
        break;
      case "downScene":
        this.obs.nextPreviewScene();
        break;
      case "transition":
        {
          const result = await this.obs.transition()
          notice = result?.notice ?? null;
          failure = result?.failure ?? null;
        }
        break;
      case "progLouder":
        notice = await this.obs.nudgeProgramLouder();
        break;
      case "progSofter":
        notice = await this.obs.nudgeProgramSofter();
        break;
      case "prevLouder":
        failure = this.#nudgePreview(interaction, this.obs.nudgePreviewLouder());
        break;
      case "prevSofter":
        failure = this.#nudgePreview(interaction, this.obs.nudgePreviewSofter());
        break;
      case "prevMute":
        failure = this.#mutePreview();
        break;
      case "prevPlayPause":
        failure = this.#named(interaction, this.obs.playPausePreviewSource());
        break;
      case "prevReload":
        failure = this.#named(interaction, this.obs.reloadPreviewSource());
        break;
      case "prevRetransform":
        this.obs.retransformPreviewSource()?.catch(logFailure);
        break;
      case "progPlayPause":
        failure = this.#named(interaction, this.obs.playPauseProgramSource());
        break;
      case "progReload":
        failure = this.#named(interaction, this.obs.reloadProgramSource());
        break;
      case "ttAdvance":
        failure = this.#named(interaction, this.obs.ttAdvance());
        break;
      case "ttRetract":
        failure = this.#named(interaction, this.obs.ttRetract());
        break;
      case "blur":
        failure = this.#blur(interaction, null);
        break;
      case "mute":
        failure = this.#mute(interaction, null);
        break;
      default:
        console.log("Button click id: "+interaction.customId)
    }

    try {
      // await interaction.reply({content: null, ephemeral: true});
      await interaction.deferUpdate();
    } catch (err) {
      // Expect an error because content is null, so do nothing
    }

    await this.#notify(interaction, notice)
    if (failure) await this.#notify(interaction, await failure)
  }

  // The presser is only told what was not silenced.
  async #mutePreview() {
    const result = await this.obs.mutePreviewSource()
    if (result && !result.refused && result.failed.length === 0 && result.shared.length === 0) return null
    return `Preview mute (🔇): ${describePreviewMute(result)}`
  }

  // Not awaited before the click is acknowledged: OBS may take longer than Discord waits.
  async #named(interaction, outcome) {
    const why = await outcome
    return why ? `${BUTTON_NAMES[interaction.customId]}: ${why}` : null
  }

  async #notify(interaction, notice) {
    if (!notice) return
    try {
      await interaction.followUp({ content: notice, ephemeral: true });
    } catch (err) {
      console.log('Button notice failed: '+err)
    }
  }

  /**
   * @param {Interaction} interaction
   */
  async #command(interaction) {
    if (interaction.commandName === 'obs') {
      switch (interaction.options.getSubcommand()) {
        case "list_scenes":
          let content = "";
          let scenes = await this.obs.fetchSceneList()
          if (!scenes) {
            interaction.reply("OBS is not connected.");
            break;
          }
          scenes.map((scene) => {
            content += scene.sceneName+"\n"
          })
          interaction.reply(content);
          break;
        case "blur":
          if (!this.obs.isConnected && interaction.options.getString('state') !== 'auto') {
            await interaction.reply({ content: 'OBS is not connected. Nothing changed.', ephemeral: true });
            break;
          }
          await interaction.reply({ content: "Blur: "+interaction.options.getString('state'), ephemeral: true });
          {
            const state = interaction.options.getString('state')
            this.#blur(interaction, state === 'auto' ? 'auto' : state === 'on');
          }
          break;
        case "mute":
          await interaction.reply({ content: "Mute: "+interaction.options.getString('state'), ephemeral: true });
          {
            const state = interaction.options.getString('state')
            this.#mute(interaction, state === 'auto' ? 'auto' : state === 'on');
          }
          break;
        case "target_volume":
          let db_target = interaction.options.getNumber('db')
          if (db_target > 0) {
            interaction.reply("Requested target greater than 0 dB. Ignoring...");
          } else {
            this.obs.transitionTargetDB = db_target;
            interaction.reply(`Transition target volume set to ${db_target} dB`)
            this.#updateStatusTick()
          }
          break;
          case "preview_volume":
            let db_prev = interaction.options.getNumber('db')
            if (db_prev > 0) {
              interaction.reply("Requested target greater than 0 dB. Ignoring...");
            } else {
              // Sent before Discord is answered: it is for the source in preview now. The write may take longer than
              // Discord waits for a reply.
              const done = this.#previewLevel(this.#startPress(interaction), this.obs.setPreviewSourceVolume(db_prev))
              await interaction.deferReply()
              await interaction.editReply({content: (await done).text})
            }
            break;
          case "mute_preview": {
            const muted = interaction.options.getBoolean('muted')
            const result = muted ? await this.obs.mutePreviewSource() : await this.obs.unmutePreviewSource()
            if (!result) {
              interaction.reply('No preview source')
            } else if (result.refused) {
              interaction.reply(`Nothing changed: ${result.refused}.`)
            } else if (result.shared === true) {
              interaction.reply(`Nothing changed. ${leftAlone([result.sourceName])}`)
            } else if (muted) {
              interaction.reply(describePreviewMute(result) + (result.silenced.length > 0 ? this.#mutedNote() : ''))
            } else {
              const mute = result.muteCleared ? ' (OBS mute cleared)' : ''
              interaction.reply((result.movedTo === null
                ? `Preview source ${result.sourceName} already at ${result.currentDB.toFixed(1)} dB${mute}`
                : `Preview source ${result.sourceName} set to ${result.movedTo} dB${mute}`) + this.#mutedNote())
            }
            break
          };
          case "reboot":
            process.exit();
            break;
          case "status":
        default:
          interaction.reply("Creating new status box...");
          this.obs.refreshTimetable?.();
          this.#replaceStatusBox({asked: true});
      }
    }  
  }

  /**
   * @param {Interaction} interaction
   */
  async interact(interaction) {
    if (!this.#ready) {
      return
    }

    if (interaction.isCommand()) {
      this.#command(interaction).catch(logFailure);
    } else if (interaction.isButton()) {
      this.#button(interaction)
    } else if (interaction.isStringSelectMenu()) {
      this.#select(interaction)
    }
  }

  /**
   * @param {Channel} channel
   */
  ready(channel) {
    this.channel = channel;
    this.#ready = true;
    this.#replaceStatusBox();
  }

  /** Post a line in the control channel (for the cover watcher). */
  announce(text) {
    return this.#post(text)
  }

  priorityUpdate() {
    console.log("Sending Discord priority update")
    this.#updateStatusTick();
  }

  /**
   * @param nconf
   * @param {ObsManager} obsManager
   * @param {{rest?: {put: Function}, statusIntervalMs?: number}} [options] test seams; defaults match production
   */
  constructor(nconf, obsManager, srsManager, options = {}) {
    this.obs = obsManager;
    this.srs = srsManager;

    const BOT_TOKEN = nconf.get('discord_bot_token')
    const CLIENT_ID = nconf.get('discord_bot_client_id')
    const GUILD_ID = nconf.get('control_server_id')

    // Without Discord settings (hub-check.cjs) the buttons still work; only the slash commands are unregistered.
    if (BOT_TOKEN && CLIENT_ID && GUILD_ID) {
      const rest = options.rest ?? new REST({ version: '10' }).setToken(BOT_TOKEN);

      (async () => {
        try {
          console.log('Started refreshing application (/) commands.');

          await rest.put(
            Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID),
            { body: commands },
          );

          console.log('Successfully reloaded application (/) commands.');
        } catch (error) {
          console.error(error);
        }
      })();
    }

    this.#statusInterval = setInterval(() => {
      // Not awaited: a changed timetable line redraws the box by itself.
      this.obs.refreshTimetable?.()
      this.#updateStatusTick()
    }, options.statusIntervalMs ?? STATUSBOX_UPDATE_INTERVAL_MS);
  }

  /** Stops the status refresh timer. Used by tests; the bot itself never calls it. */
  close() {
    clearInterval(this.#statusInterval)
    for (const timer of this.#timers) clearTimeout(timer)
  }
  
}



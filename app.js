const nconf = require('nconf')
// const axios = require('axios')

// dev-spark.cjs configures the file store (and overrides) before requiring this file
if (!nconf.stores.file) {
  try {
    nconf.file({
      file: 'config.yaml',
      format: require('nconf-yaml')
    });
  } catch (err) {
    // The parser's message quotes the file around the mistake, tokens included: print only the position.
    const at = /line \d+, column \d+/.exec(err?.message)?.[0]
    console.error(`Could not load config.yaml${at ? ` (check ${at})` : ''}.`)
    process.exit(1)
  }
}

const { ObsManager } = require('./obs.cjs')
const obs = new ObsManager(nconf, priorityUpdate)

const { SrsManager } = require('./srs.cjs')
const srs = new SrsManager(nconf.get('srs_server_host'), priorityUpdate)

const { CommandManager } = require('./commands.cjs')
const commands = new CommandManager(nconf, obs, srs)


const { CoverWatcher } = require('./cover.cjs')
const cover = new CoverWatcher(nconf, obs, text => commands.announce(text))

const { Client, GatewayIntentBits } = require('discord.js')
const BOT_TOKEN = nconf.get('discord_bot_token')
const CHANNEL_ID = nconf.get('control_channel_id')

function priorityUpdate() {
  commands.priorityUpdate();
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.on('clientReady', async () => {
  let channel = await client.channels.fetch(CHANNEL_ID)
  console.log(`Logged in as ${client.user.tag}!`);
  commands.ready(channel)
  cover.start()
});

client.on('interactionCreate', async interaction => {
  if (interaction.channelId !== CHANNEL_ID) {
    return;
  }

  commands.interact(interaction);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { cover.stop(); process.exit(0) })
}

client.login(BOT_TOKEN)

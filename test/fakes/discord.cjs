// Stubs for the parts of discord.js that CommandManager touches: the control
// channel, the status message, and slash-command / button / select-menu
// interactions. No network, no real ids or tokens.

/** Records calls as { name, args } in `calls`, so tests can assert on order and arguments. */
class Recorder {
  calls = []
  record(name, args) {
    this.calls.push({ name, args })
  }
  of(name) {
    return this.calls.filter((c) => c.name === name)
  }
}

class FakeMessage extends Recorder {
  editable = true
  createdAt = new Date()
  failEdits = false
  failDelete = false
  deleted = false

  constructor(payload) {
    super()
    this.payload = payload
  }

  async delete() {
    this.record('delete', [])
    if (this.failDelete) throw new Error('synthetic: missing permissions')
    this.deleted = true
  }

  async edit(payload) {
    this.record('edit', [payload])
    if (this.failEdits) throw new Error('synthetic: message was deleted')
    return this
  }
}

class FakeChannel extends Recorder {
  /** Messages created by send(), oldest first. */
  messages = []

  async send(payload) {
    this.record('send', [payload])
    const message = new FakeMessage(payload)
    this.messages.push(message)
    return message
  }

  get lastMessage() {
    return this.messages[this.messages.length - 1]
  }
}

class FakeInteraction extends Recorder {
  #kind
  deferUpdateThrows = false

  constructor(kind, fields) {
    super()
    this.#kind = kind
    Object.assign(this, fields)
  }

  isCommand() { return this.#kind === 'command' }
  isButton() { return this.#kind === 'button' }
  isStringSelectMenu() { return this.#kind === 'select' }

  async reply(content) {
    this.record('reply', [content])
  }

  async deferReply() {
    this.record('deferReply', [])
  }

  async editReply(payload) {
    this.record('editReply', [payload])
  }

  async followUp(payload) {
    this.record('followUp', [payload])
  }

  async deferUpdate() {
    this.record('deferUpdate', [])
    if (this.deferUpdateThrows) throw new Error('synthetic: interaction already acknowledged')
  }
}

function buttonInteraction(customId) {
  return new FakeInteraction('button', { customId, member: { displayName: 'Synthetic User' } })
}

function selectInteraction(customId, values) {
  return new FakeInteraction('select', { customId, values })
}

/** `/obs <subcommand> [option: value ...]` */
function slashInteraction(subcommand, options = {}) {
  return new FakeInteraction('command', {
    commandName: 'obs',
    member: { displayName: 'Synthetic User' },
    options: {
      getSubcommand: () => subcommand,
      getNumber: (name) => options[name],
      getBoolean: (name) => options[name],
      getString: (name) => options[name],
    },
  })
}

/** A discord.js REST stand-in that records PUTs instead of calling Discord. */
class FakeRest extends Recorder {
  failWith = null
  async put(route, init) {
    this.record('put', [route, init])
    if (this.failWith) throw this.failWith
    return []
  }
}

/** Custom ids of every component in the message payload's action rows. */
function componentIds(payload) {
  return payload.components.flatMap((row) => row.components.map((c) => c.data.custom_id))
}

module.exports = { FakeChannel, FakeMessage, FakeRest, buttonInteraction, selectInteraction, slashInteraction, componentIds }

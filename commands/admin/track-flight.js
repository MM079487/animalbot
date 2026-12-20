const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require("discord.js")
const flights = require("../../functions/flightApi")
const tracker = require("../../handlers/flightTracker")

const embed = (title, description, color = "Red") =>
  new EmbedBuilder().setTitle(title).setDescription(description).setColor(color)

module.exports = {
  data: new SlashCommandBuilder()
    .setName("track-flight")
    .setDescription("Track a flight in this channel and post updates until it lands (admin only)")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o
        .setName("flight_number")
        .setDescription("Flight number, e.g. MH370, SQ318 or the callsign SIA318")
        .setRequired(true)
        .setMaxLength(12)
    )
    .addBooleanOption((o) =>
      o.setName("stop").setDescription("Stop tracking this flight in this channel instead of starting")
    ),

  async execute(interaction, client) {
    if (!interaction.inGuild()) {
      return interaction.reply({ content: "Use this in a server.", ephemeral: true })
    }
    // Discord hides the command from non-admins by default, but server owners can override that,
    // so check again here.
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return interaction.reply({ embeds: [embed("Admins only", "Only server admins can track flights.")], ephemeral: true })
    }

    const parsed = flights.parseFlightInput(interaction.options.getString("flight_number", true))
    if (!parsed) {
      return interaction.reply({
        embeds: [embed("That doesn't look like a flight number", "Try something like `MH370`, `SQ318` or `AK6123`.")],
        ephemeral: true,
      })
    }

    if (interaction.options.getBoolean("stop")) {
      const stopped = tracker.stopTracking(interaction.channelId, parsed.display)
      return interaction.reply({
        embeds: [stopped
          ? embed("⏹️ Stopped tracking", `No more updates for ${parsed.display} in this channel.`, "Grey")
          : embed("Not tracking that flight", `${parsed.display} isn't being tracked in this channel.`)],
        ephemeral: !stopped,
      })
    }

    // The tracker posts later with the bot's own permissions, so make sure it can.
    const perms = interaction.appPermissions
    if (perms && !perms.has([PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
      return interaction.reply({
        embeds: [embed("I can't post here", "I need the **Send Messages** and **Embed Links** permissions in this channel to post flight updates.")],
        ephemeral: true,
      })
    }

    await interaction.deferReply()

    try {
      const callsigns = await flights.resolveCallsigns(parsed)
      if (!callsigns.length) {
        return interaction.editReply({
          embeds: [embed(
            `Couldn't work out the callsign for ${parsed.display}`,
            `I don't know airline \`${parsed.airline}\`. Try the airline's 3-letter ICAO callsign instead, e.g. \`MAS370\` for MH370.`
          )],
        })
      }

      const result = await tracker.startTracking(interaction.client, {
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        userId: interaction.user.id,
        parsed,
        callsigns,
      })

      if (result.status === "duplicate") {
        return interaction.editReply({
          embeds: [embed("Already tracking", `${parsed.display} is already being tracked in this channel. Use \`stop: true\` to stop it.`)],
        })
      }
      if (result.status === "limit") {
        return interaction.editReply({
          embeds: [embed("Too many flights tracked", `At most ${tracker.MAX_PER_GUILD} flights can be tracked per server at once. Stop one with \`/track-flight stop: true\` first.`)],
        })
      }

      return interaction.editReply({ embeds: [result.embed] })
    } catch (err) {
      if (err.sourceFailure) {
        console.error("/track-flight:", err.message)
        return interaction.editReply({
          embeds: [embed("Flight data is unavailable right now", "The free flight-data services didn't respond, so tracking wasn't started. Try again in a minute.")],
        })
      }
      throw err
    }
  },
}

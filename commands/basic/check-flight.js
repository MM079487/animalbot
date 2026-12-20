const { SlashCommandBuilder, EmbedBuilder } = require("discord.js")
const flights = require("../../functions/flightApi")

const errorEmbed = (title, description) =>
  new EmbedBuilder().setTitle(title).setDescription(description).setColor("Red")

module.exports = {
  data: new SlashCommandBuilder()
    .setName("check-flight")
    .setDescription("Show a flight's live status: altitude, speed, and whether it's taking off, cruising or landing")
    .addStringOption((o) =>
      o
        .setName("flight_number")
        .setDescription("Flight number, e.g. MH370, SQ318 or the callsign SIA318")
        .setRequired(true)
        .setMaxLength(12)
    ),

  async execute(interaction, client) {
    const parsed = flights.parseFlightInput(interaction.options.getString("flight_number", true))
    if (!parsed) {
      return interaction.reply({
        embeds: [errorEmbed("That doesn't look like a flight number", "Try something like `MH370`, `SQ318` or `AK6123`.")],
        ephemeral: true,
      })
    }

    await interaction.deferReply()

    try {
      const callsigns = await flights.resolveCallsigns(parsed)
      if (!callsigns.length) {
        return interaction.editReply({
          embeds: [errorEmbed(
            `Couldn't work out the callsign for ${parsed.display}`,
            `I don't know airline \`${parsed.airline}\`. Try the airline's 3-letter ICAO callsign instead, e.g. \`MAS370\` for MH370.`
          )],
        })
      }

      let found = null
      let callsign = callsigns[0]
      for (const cs of callsigns) {
        const result = await flights.fetchAircraft(cs, { fallbackOnEmpty: true })
        if (result.aircraft) {
          found = result
          callsign = cs
          break
        }
      }

      if (!found) {
        return interaction.editReply({
          embeds: [errorEmbed(
            `No live data for ${parsed.display}`,
            `Nothing is broadcasting the callsign \`${callsigns.join("` / `")}\` right now.\n\n` +
              "• The flight may not have departed yet, or has already landed and switched off.\n" +
              "• It may be out of range of ground receivers (common over oceans).\n" +
              "• Some airlines use a callsign that differs from the flight number. If you know it, enter that instead."
          )],
        })
      }

      const ac = found.aircraft
      const phase = flights.classify(ac, null)

      let region = null
      if (ac.lat != null && ac.lon != null) {
        try {
          region = await flights.reverseCountry(Number(ac.lat), Number(ac.lon))
        } catch (err) { /* the country is a nice-to-have */ }
      }
      const route = ac.lat != null && ac.lon != null ? await flights.fetchRoute(callsign, Number(ac.lat), Number(ac.lon)) : null

      return interaction.editReply({
        embeds: [flights.buildFlightEmbed({
          aircraft: ac,
          phase,
          callsign,
          display: parsed.display,
          region,
          route,
          source: found.source,
        })],
      })
    } catch (err) {
      if (err.sourceFailure) {
        console.error("/check-flight:", err.message)
        return interaction.editReply({
          embeds: [errorEmbed("Flight data is unavailable right now", "The free flight-data services didn't respond. Try again in a minute.")],
        })
      }
      throw err // the interaction handler logs it and replies with a generic error
    }
  },
}

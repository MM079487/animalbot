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
        embeds: [errorEmbed("这看起来不像航班号", "请输入航班号或呼号，例如 `MH370`、`SQ318`、`AK6123`，或军用呼号如 `TEGUH02`。")],
        ephemeral: true,
      })
    }

    await interaction.deferReply()

    // Always answer within 45s, even if a request hangs, so Discord never sits on "thinking..." forever.
    const watchdog = setTimeout(() => {
      interaction.editReply({ embeds: [errorEmbed("查询超时", "航班数据服务响应太慢，请稍后再试。")] }).catch(() => {})
    }, 45000)

    try {
      const callsigns = await flights.resolveCallsigns(parsed)
      if (!callsigns.length) {
        return interaction.editReply({
          embeds: [errorEmbed(
            `无法确定 ${parsed.display} 的呼号`,
            `我不认识航空公司代码 \`${parsed.airline}\`。请改用该航空公司的 3 字母 ICAO 呼号，例如 MH370 对应 \`MAS370\`。`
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
            `暂无 ${parsed.display} 的实时数据`,
            `目前没有任何飞机在广播呼号 \`${callsigns.join("` / `")}\`。\n\n` +
              "• 该航班可能尚未起飞，或已经降落并关闭了应答机。\n" +
              "• 它可能不在地面接收站的覆盖范围内（海洋上空很常见）。\n" +
              "• 有些航空公司使用的呼号与航班号不同。如果你知道呼号，请直接输入呼号。"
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
      const photo = await flights.fetchPhoto(ac.hex, ac.r).catch(() => null)

      const embed = flights.buildFlightEmbed({
        aircraft: ac,
        phase,
        callsign,
        display: parsed.display,
        region,
        route,
        photo,
        source: found.source,
      })
      const files = await flights.mapFiles(embed)
      return interaction.editReply({ embeds: [embed], files })
    } catch (err) {
      if (err.sourceFailure) {
        console.error("/check-flight:", err.message)
        return interaction.editReply({
          embeds: [errorEmbed("目前无法获取航班数据", "免费的航班数据服务没有响应，请稍后再试。" + (err.detail ? `\n\n错误详情：\n\`\`\`${err.detail}\`\`\`` : ""))],
        })
      }
      console.error("/check-flight unexpected error:", err)
      return interaction.editReply({ embeds: [errorEmbed("出错了", "查询航班时发生意外错误，请稍后再试。")] }).catch(() => {})
    } finally {
      clearTimeout(watchdog)
    }
  },
}

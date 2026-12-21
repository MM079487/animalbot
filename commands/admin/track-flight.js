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
      return interaction.reply({ content: "请在服务器中使用此命令。", ephemeral: true })
    }
    // Discord hides the command from non-admins by default, but server owners can override that,
    // so check again here.
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      return interaction.reply({ embeds: [embed("仅限管理员", "只有服务器管理员可以跟踪航班。")], ephemeral: true })
    }

    const parsed = flights.parseFlightInput(interaction.options.getString("flight_number", true))
    if (!parsed) {
      return interaction.reply({
        embeds: [embed("这看起来不像航班号", "请输入航班号或呼号，例如 `MH370`、`SQ318`、`AK6123`，或军用呼号如 `TEGUH02`。")],
        ephemeral: true,
      })
    }

    if (interaction.options.getBoolean("stop")) {
      const stopped = tracker.stopTracking(interaction.channelId, parsed.display)
      return interaction.reply({
        embeds: [stopped
          ? embed("⏹️ 已停止跟踪", `本频道不会再收到 ${parsed.display} 的更新。`, "Grey")
          : embed("没有在跟踪该航班", `本频道没有在跟踪 ${parsed.display}。`)],
        ephemeral: !stopped,
      })
    }

    // The tracker posts later with the bot's own permissions, so make sure it can.
    const perms = interaction.appPermissions
    if (perms && !perms.has([PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
      return interaction.reply({
        embeds: [embed("我无法在这里发言", "我需要在本频道拥有**发送消息**和**嵌入链接**权限，才能发布航班更新。")],
        ephemeral: true,
      })
    }

    await interaction.deferReply()

    // Always answer within 45s, even if a request hangs, so Discord never sits on "thinking..." forever.
    const watchdog = setTimeout(() => {
      interaction.editReply({ embeds: [embed("查询超时", "航班数据服务响应太慢，请稍后再试。")] }).catch(() => {})
    }, 45000)

    try {
      const callsigns = await flights.resolveCallsigns(parsed)
      if (!callsigns.length) {
        return interaction.editReply({
          embeds: [embed(
            `无法确定 ${parsed.display} 的呼号`,
            `我不认识航空公司代码 \`${parsed.airline}\`。请改用该航空公司的 3 字母 ICAO 呼号，例如 MH370 对应 \`MAS370\`。`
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
          embeds: [embed("已在跟踪", `本频道已经在跟踪 ${parsed.display}。可使用 \`stop: true\` 停止跟踪。`)],
        })
      }
      if (result.status === "limit") {
        return interaction.editReply({
          embeds: [embed("跟踪的航班太多", `每个服务器最多同时跟踪 ${tracker.MAX_PER_GUILD} 个航班。请先用 \`/track-flight stop: true\` 停止一个。`)],
        })
      }

      const files = await flights.mapFiles(result.embed)
      return interaction.editReply({ embeds: [result.embed], files })
    } catch (err) {
      if (err.sourceFailure) {
        console.error("/track-flight:", err.message)
        return interaction.editReply({
          embeds: [embed("目前无法获取航班数据", "免费的航班数据服务没有响应，因此没有开始跟踪。请稍后再试。" + (err.detail ? `\n\n错误详情：\n\`\`\`${err.detail}\`\`\`` : ""))],
        })
      }
      console.error("/track-flight unexpected error:", err)
      return interaction.editReply({ embeds: [embed("出错了", "开始跟踪航班时发生意外错误，请稍后再试。")] }).catch(() => {})
    } finally {
      clearTimeout(watchdog)
    }
  },
}

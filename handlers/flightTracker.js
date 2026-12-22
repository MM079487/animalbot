// Keeps polling a flight and posts an embed in a channel whenever something notable happens:
// taking off, reaching cruise, entering another country's airspace, descending, approaching, landing,
// plus (see checkEvents) big turns, holding patterns, big altitude changes, rapid climbs/descents,
// emergency transponder codes, distance-to-destination milestones and a periodic status update.
//
// Trackers live in memory, so a bot restart / redeploy stops them (admins can just run /track-flight again).

const { EmbedBuilder } = require("discord.js")
const api = require("../functions/flightApi")

const POLL_FAST_MS = 20_000      // on the ground, taking off, approaching, turning, climbing/descending fast
const POLL_NORMAL_MS = 45_000    // steady cruise
const POLL_WAITING_MS = 120_000  // flight not visible yet
const POLL_LOST_MS = 180_000     // signal lost mid-flight (e.g. over the ocean)

const CONFIRM_POLLS = 2                 // a new phase must be seen this many polls in a row before we announce it
const LOST_AFTER_MS = 4 * 60_000        // no data for this long = signal lost
const GIVE_UP_AFTER_LOST_MS = 6 * 3600_000
const MAX_WAIT_FOR_FLIGHT_MS = 8 * 3600_000
const MAX_TRACK_MS = 24 * 3600_000
const STALE_SEC = 300                   // a position older than this counts as "not visible"

// ---- How eagerly extra updates are posted (edit these to taste) ----
const TURN_DEG = 30                   // post when the heading differs this much from the last posted heading
const TURN_SETTLED_DEG = 8            // ...once the heading moved less than this since the last poll (turn finished)
const TURN_MAX_WAIT_POLLS = 3         // ...or after this many polls of still turning
const TURN_COOLDOWN_MS = 3 * 60_000   // at most one turn update per 3 minutes
const HOLD_WINDOW_MS = 10 * 60_000    // holding pattern = this much total turning...
const HOLD_TOTAL_DEG = 330            // ...within the window (about one full circle)
const HOLD_END_RECENT_DEG = 20        // holding ends when the last 3 minutes turned less than this
const ALT_STEP_LEVEL_FT = 2000        // altitude change that gets posted while flying level (step climbs)
const ALT_STEP_CHANGING_FT = 5000     // ...while climbing/descending steadily (so a climb isn't one post per 1000 ft)
const ALT_CHANGING_FPM = 500          // vertical rate that counts as climbing/descending
const ALT_MIN_FT = 3000               // no altitude updates when everything is below this (takeoff/landing are covered already)
const ALT_COOLDOWN_MS = 3 * 60_000
const RAPID_FPM = 4500                // climbing/descending faster than this is "rapid"
const RAPID_COOLDOWN_MS = 10 * 60_000
const DISTANCE_MILESTONES_KM = [1000, 500, 200, 100] // "xxx km to destination"
const PERIODIC_MS = 20 * 60_000       // status update when nothing else was posted for this long
const EXTRA_POSTS_PER_HOUR = 15       // cap on turn/altitude/milestone/periodic posts per flight (each one costs a Google map)

const MAX_PER_GUILD = 5
const MAX_TOTAL = 25
const GEO_MIN_MOVE_KM = 25              // only look up the country again after moving this far

// Phases only move forward during a flight, so each one is announced at most once.
const RANK = { ground: 0, takeoff: 1, climbing: 2, level: 2, cruising: 3, descending: 4, approach: 5 }
const ANNOUNCE = new Set(["takeoff", "cruising", "descending", "approach"])
const AIRBORNE = new Set(["takeoff", "climbing", "level", "cruising", "descending", "approach"])

const ANNOUNCE_TEXT = {
  takeoff: (n) => `🛫 ${n} 已起飞`,
  cruising: (n) => `✈️ ${n} 已到达巡航高度`,
  descending: (n) => `📉 ${n} 开始下降`,
  approach: (n) => `🛬 ${n} 正在进近`,
}

const trackers = new Map() // `${channelId}:${FLIGHT}` -> tracker

const keyOf = (channelId, display) => `${channelId}:${display}`
const nameOf = (t) => (t.display !== t.callsign && t.callsign ? `${t.display} (${t.callsign})` : t.display)

function formatDuration(ms) {
  const mins = Math.max(1, Math.round(ms / 60000))
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return h ? `${h}小时${String(m).padStart(2, "0")}分钟` : `${m}分钟`
}

// ---------- sending ----------

async function post(t, embed) {
  try {
    const channel = await t.client.channels.fetch(t.channelId)
    if (!channel || !channel.isTextBased() || typeof channel.send !== "function") throw new Error("channel not available")
    const files = await api.mapFiles(embed) // adds the Google map image when the embed has a position
    await channel.send({ embeds: [embed], files })
    t.sendFailures = 0
    t.lastPostAt = Date.now()
  } catch (err) {
    console.error(`flight tracker ${t.key}: couldn't post:`, err.message)
    if (++t.sendFailures >= 3) {
      console.error(`flight tracker ${t.key}: giving up after 3 failed posts`)
      stopTracking(t.channelId, t.display)
    }
  }
}

function snapshot(t, aircraft, phase) {
  return {
    aircraft,
    phase,
    callsign: t.callsign,
    display: t.display,
    region: t.regionKnown ? t.region : null,
    route: t.route,
    trail: t.trail,
    photo: t.photo || null,
    source: t.source,
  }
}

function notice(t, title, description, color = 0x7f8c8d) {
  const embed = new EmbedBuilder().setTitle(title).setDescription(description).setColor(color).setTimestamp()
  if (t.source) embed.setFooter({ text: `数据来源：${t.source}` })
  return embed
}

// ---------- lookups ----------

const isStale = (ac) => (Number(ac.seen_pos ?? ac.seen) || 0) > STALE_SEC

// Tries each candidate callsign until one is broadcasting. Resolves null when none is visible.
async function lookupAny(t) {
  const candidates = t.callsign ? [t.callsign] : t.callsigns
  let failure = null
  for (const cs of candidates) {
    try {
      const { source, aircraft } = await api.fetchAircraft(cs)
      if (aircraft && !isStale(aircraft)) {
        t.callsign = cs
        return { source, aircraft }
      }
    } catch (err) {
      failure = err
    }
  }
  if (failure) throw failure
  return null
}

// Looks up the country under the aircraft. Returns { from, to } when it changed since last time, else null.
async function refreshRegion(t, ac) {
  const lat = Number(ac.lat)
  const lon = Number(ac.lon)
  if (ac.lat == null || ac.lon == null || !Number.isFinite(lat) || !Number.isFinite(lon)) return null
  const here = { lat, lon }
  if (t.geoPoint && api.distanceKm(t.geoPoint, here) < GEO_MIN_MOVE_KM) return null

  let geo
  try {
    geo = await api.reverseCountry(lat, lon)
  } catch (err) {
    return null // keep what we knew
  }
  t.geoPoint = here

  const previous = t.regionKnown ? t.region : null
  t.region = geo
  t.regionKnown = true
  if (previous && previous.code !== geo.code) return { from: previous, to: geo }
  return null
}

// Remembers where the plane has been (a point every 15+ km) so the map can draw the path it really flew.
function pushTrail(t, ac) {
  const lat = Number(ac.lat)
  const lon = Number(ac.lon)
  if (ac.lat == null || ac.lon == null || !Number.isFinite(lat) || !Number.isFinite(lon)) return
  t.trail = t.trail || []
  const last = t.trail[t.trail.length - 1]
  if (last && api.distanceKm(last, { lat, lon }) < 15) return
  t.trail.push({ lat, lon })
  if (t.trail.length > 120) t.trail = t.trail.filter((_, i, arr) => i % 2 === 0 || i === arr.length - 1)
}

// Photo of the aircraft, looked up once (a couple of retries if the lookup failed).
async function refreshPhoto(t, ac) {
  if (t.photo || (t.photoTries || 0) >= 3) return
  t.photoTries = (t.photoTries || 0) + 1
  t.photo = await api.fetchPhoto(ac.hex, ac.r).catch(() => null)
}

async function refreshRoute(t, ac) {
  if (t.route || ac.lat == null || ac.lon == null) return
  t.route = await api.fetchRoute(t.callsign, Number(ac.lat), Number(ac.lon))
}

// ---------- state updates ----------

// First time we see the flight: record where it stands without announcing past events.
async function applyInitial(t, found) {
  const ac = found.aircraft
  t.source = found.source
  t.lastAircraft = ac
  t.lastSeenAt = Date.now()
  t.phase = api.classify(ac, null)
  t.maxRank = RANK[t.phase] ?? -1
  if (AIRBORNE.has(t.phase)) {
    t.hasFlown = true
    t.airborneSince = Date.now()
  }
  await refreshRegion(t, ac)
  await refreshRoute(t, ac)
  await refreshPhoto(t, ac)
  pushTrail(t, ac)
}

function landedEmbed(t, ac, note) {
  const lines = []
  if (t.airborneSince) lines.push(`跟踪期间的空中时间：${formatDuration(Date.now() - t.airborneSince)}`)
  if (note) lines.push(note)
  return api.buildFlightEmbed(snapshot(t, ac, "landed"), {
    title: `✅ ${nameOf(t)} 已降落`,
    description: lines.join("\n") || undefined,
  })
}

// ---------- extra updates: turns, altitude, emergencies, milestones ----------

const num = (v) => {
  if (v === null || v === undefined || v === "") return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
const fmtInt = (n) => Math.round(n).toLocaleString("en-US")

const EMERGENCY_CODES = { "7500": "遭劫持 / 非法干扰", "7600": "无线电通讯失效", "7700": "一般紧急情况" }

function eventEmbed(t, ac, title, description, color) {
  return api.buildFlightEmbed(snapshot(t, ac, t.phase), { title, description, color })
}

function canPostExtra(t) {
  const cutoff = Date.now() - 3600_000
  t.extraPosts = t.extraPosts.filter((x) => x > cutoff)
  return t.extraPosts.length < EXTRA_POSTS_PER_HOUR
}

async function postExtra(t, embed) {
  t.extraPosts.push(Date.now())
  await post(t, embed)
}

/**
 * Looks at the newest reading for things worth an extra post. Emergencies and rapid climbs/descents are posted
 * straight away; everything else has cooldowns and an hourly cap, and at most one extra post is made per poll.
 */
async function checkEvents(t, ac) {
  const now = Date.now()
  const name = nameOf(t)
  const alt = api.altitudeFt(ac)
  const gs = num(ac.gs)
  const rate = num(ac.baro_rate) ?? num(ac.geom_rate)
  const heading = num(ac.track) ?? num(ac.true_heading) ?? num(ac.mag_heading)
  const lat = num(ac.lat)
  const lon = num(ac.lon)
  t.busy = false

  // 1. Emergency transponder code (always posted, once per code)
  const squawk = String(ac.squawk || "")
  if (EMERGENCY_CODES[squawk]) {
    t.busy = true
    if (t.lastSquawk !== squawk) {
      t.lastSquawk = squawk
      await post(t, eventEmbed(
        t, ac, `🚨 ${name} 应答机发出紧急代码 ${squawk}`,
        `代码含义：${EMERGENCY_CODES[squawk]}。\n这只是飞机应答机发出的信号，不一定代表真的发生了紧急情况，也可能是误操作或演练。`,
        0xe74c3c,
      ))
    }
  } else {
    t.lastSquawk = null
  }

  // 2. Rapid climb / descent (two polls in a row, so one noisy reading doesn't count)
  let posted = false
  if (alt !== null && alt >= ALT_MIN_FT && rate !== null && Math.abs(rate) >= RAPID_FPM) {
    t.busy = true
    t.rapidPolls++
    if (t.rapidPolls >= 2 && now - t.lastRapidAt >= RAPID_COOLDOWN_MS) {
      t.lastRapidAt = now
      posted = true
      await post(t, eventEmbed(
        t, ac, `⚠️ ${name} 正在${rate < 0 ? "急速下降" : "急速爬升"}`,
        `垂直速度 ${rate > 0 ? "+" : ""}${fmtInt(rate)} 英尺/分钟，当前高度 ${fmtInt(alt)} 英尺。`,
        0xe67e22,
      ))
    }
  } else {
    t.rapidPolls = 0
  }

  // 3. Heading: big turns and holding patterns
  let turn = null
  let holdStart = null
  let holdEnd = false
  if (heading !== null && gs !== null && gs >= 80 && alt !== null && alt >= 500) {
    if (t.headingRef === null) t.headingRef = heading
    const step = t.lastHeading === null ? 0 : Math.abs(api.headingDelta(t.lastHeading, heading))
    t.lastHeading = heading
    t.headingLog.push({ at: now, step })
    t.headingLog = t.headingLog.filter((x) => now - x.at <= HOLD_WINDOW_MS)
    const turned = t.headingLog.reduce((sum, x) => sum + x.step, 0)
    const recent = t.headingLog.filter((x) => now - x.at <= 3 * 60_000).reduce((sum, x) => sum + x.step, 0)

    if (!t.holding && turned >= HOLD_TOTAL_DEG) {
      t.holding = true
      holdStart = turned
    } else if (t.holding && recent < HOLD_END_RECENT_DEG) {
      t.holding = false
      holdEnd = true
      t.headingRef = heading
    }

    const dev = api.headingDelta(t.headingRef, heading)
    if (t.holding) {
      t.busy = true
      t.headingRef = heading // no turn posts while circling
      t.turnPolls = 0
    } else if (Math.abs(dev) >= TURN_DEG) {
      t.busy = true
      t.turnPolls++
      if (step < TURN_SETTLED_DEG || t.turnPolls >= TURN_MAX_WAIT_POLLS) turn = { dev, from: t.headingRef, to: heading }
    } else {
      t.turnPolls = 0
    }
  }

  const extra = async (embed) => {
    posted = true
    await postExtra(t, embed)
  }

  if (!posted && holdStart !== null && canPostExtra(t)) {
    await extra(eventEmbed(
      t, ac, `🔄 ${name} 正在盘旋（等待航线）`,
      `过去 ${Math.round(HOLD_WINDOW_MS / 60000)} 分钟内累计转向约 ${fmtInt(holdStart)}°，可能在等待降落或绕飞。盘旋期间我会暂停发布转向更新。`,
      0x9b59b6,
    ))
  }
  if (!posted && holdEnd && canPostExtra(t)) {
    await extra(eventEmbed(t, ac, `➡️ ${name} 已结束盘旋`, `现朝向 ${Math.round(heading)}°（${api.cardinal(heading)}）。`, 0x9b59b6))
  }

  // 4. Big turn
  if (!posted && turn && now - t.lastTurnAt >= TURN_COOLDOWN_MS && canPostExtra(t)) {
    t.lastTurnAt = now
    t.headingRef = turn.to
    t.turnPolls = 0
    const deg = Math.round(Math.abs(turn.dev))
    await extra(eventEmbed(
      t, ac, `🧭 ${name} 航向改变：${Math.round(turn.from)}° → ${Math.round(turn.to)}°（${turn.dev > 0 ? "右转" : "左转"} ${deg}°）`,
      `现朝向${api.cardinal(turn.to)}。`,
      0xe67e22,
    ))
  }

  // 5. Big altitude change since the last altitude we posted
  if (alt !== null) {
    if (t.altRef === null) t.altRef = alt
    const changing = rate !== null && Math.abs(rate) >= ALT_CHANGING_FPM
    if (changing) t.busy = true
    const diff = alt - t.altRef
    const stepFt = changing ? ALT_STEP_CHANGING_FT : ALT_STEP_LEVEL_FT
    if (!posted && Math.abs(diff) >= stepFt && Math.max(alt, t.altRef) >= ALT_MIN_FT && now - t.lastAltAt >= ALT_COOLDOWN_MS && canPostExtra(t)) {
      const from = t.altRef
      t.altRef = alt
      t.lastAltAt = now
      await extra(eventEmbed(
        t, ac, `${diff > 0 ? "⬆️" : "⬇️"} ${name} 高度${diff > 0 ? "上升" : "下降"}：${fmtInt(from)} → ${fmtInt(alt)} 英尺（${diff > 0 ? "+" : "-"}${fmtInt(Math.abs(diff))}）`,
        changing ? `仍在${rate > 0 ? "爬升" : "下降"}，垂直速度 ${rate > 0 ? "+" : ""}${fmtInt(rate)} 英尺/分钟。` : "已改平。",
        diff > 0 ? 0x3498db : 0xf1c40f,
      ))
    }
  }

  // 6. Distance-to-destination milestones (only with a usable route; each one at most once)
  if (t.route && lat !== null && lon !== null) {
    const prog = api.routeProgress(t.route, lat, lon, gs)
    if (prog) {
      const crossed = DISTANCE_MILESTONES_KM.filter((m) => prog.remainingKm <= m && !t.doneMilestones.has(m))
      if (crossed.length) {
        crossed.forEach((m) => t.doneMilestones.add(m))
        const target = Math.min(...crossed)
        if (!posted && prog.totalKm > target * 1.5 && canPostExtra(t)) {
          await extra(eventEmbed(t, ac, `🎯 ${name} 距离目的地约 ${fmtInt(prog.remainingKm)} 公里`, undefined, 0x2ecc71))
        }
      }
    }
  }

  // 7. Nothing else for a while: a plain status update
  if (!posted && now - t.lastPostAt >= PERIODIC_MS && canPostExtra(t)) {
    await extra(eventEmbed(t, ac, `📍 ${name} 定期更新`, `距上次更新已过 ${formatDuration(now - t.lastPostAt)}，这段时间没有重大变化。`, 0x1abc9c))
  }
}

async function handleSighting(t, found) {
  const ac = found.aircraft
  t.source = found.source

  // First sighting after waiting for the flight to show up.
  if (t.phase === null) {
    await applyInitial(t, found)
    const meta = api.PHASES[t.phase]
    await post(t, api.buildFlightEmbed(snapshot(t, ac, t.phase), {
      title: `📡 ${nameOf(t)} 现已出现在雷达上 — ${meta.label}`,
    }))
    return
  }

  const regained = t.lostNotified
  t.lostNotified = false
  t.lastAircraft = ac
  t.lastSeenAt = Date.now()

  const regionChange = await refreshRegion(t, ac)
  await refreshRoute(t, ac)
  await refreshPhoto(t, ac)
  pushTrail(t, ac)

  // Confirm a phase change over CONFIRM_POLLS polls so one noisy reading doesn't trigger an announcement.
  const raw = api.classify(ac, t.phase)
  let confirmed = null
  if (raw === t.phase) {
    t.pending = null
    t.pendingCount = 0
  } else {
    if (raw === t.pending) t.pendingCount++
    else { t.pending = raw; t.pendingCount = 1 }
    if (t.pendingCount >= CONFIRM_POLLS) {
      confirmed = raw
      t.pending = null
      t.pendingCount = 0
    }
  }

  if (regained) {
    await post(t, api.buildFlightEmbed(snapshot(t, ac, t.phase), { title: `📡 ${nameOf(t)} — 信号已恢复` }))
  }

  if (confirmed) {
    t.phase = confirmed

    if (confirmed === "ground") {
      if (t.hasFlown) {
        await post(t, landedEmbed(t, ac))
        stopTracking(t.channelId, t.display)
        return
      }
    } else if (AIRBORNE.has(confirmed)) {
      if (!t.hasFlown) { t.hasFlown = true; t.airborneSince = Date.now() }
      if (ANNOUNCE.has(confirmed) && RANK[confirmed] > t.maxRank) {
        await post(t, api.buildFlightEmbed(snapshot(t, ac, confirmed), { title: ANNOUNCE_TEXT[confirmed](nameOf(t)) }))
        t.altRef = api.altitudeFt(ac)
        t.lastAltAt = Date.now()
      }
    }
    if (RANK[confirmed] !== undefined) t.maxRank = Math.max(t.maxRank, RANK[confirmed])
  }

  if (regionChange && AIRBORNE.has(t.phase)) {
    const { from, to } = regionChange
    const title = to.name
      ? `🌍 ${nameOf(t)} 正进入${to.name}领空`
      : `🌊 ${nameOf(t)} 现位于国际水域上空`
    await post(t, api.buildFlightEmbed(snapshot(t, ac, t.phase), {
      title,
      description: `此前位于${from.name || "国际水域"}上空。`,
      color: 0x3498db,
    }))
  }

  if (AIRBORNE.has(t.phase) && !t.stopped) await checkEvents(t, ac)
}

async function handleMiss(t) {
  if (!t.lastAircraft) return // still waiting for the flight to appear
  const silentFor = Date.now() - t.lastSeenAt
  if (silentFor < LOST_AFTER_MS) return

  const alt = api.altitudeFt(t.lastAircraft)
  const wasLanding =
    t.hasFlown && (t.phase === "approach" || (alt !== null && alt < 2500 && t.phase !== "takeoff" && t.phase !== "climbing"))

  if (wasLanding) {
    await post(t, landedEmbed(t, t.lastAircraft, "信号在低空丢失，很可能是已经降落（飞机应答机在接近地面时经常会掉线）。"))
    stopTracking(t.channelId, t.display)
    return
  }

  if (!t.lostNotified) {
    t.lostNotified = true
    await post(t, api.buildFlightEmbed(snapshot(t, t.lastAircraft, "lost"), {
      title: `📡 ${nameOf(t)} — 信号丢失`,
      description: `已有 ${formatDuration(silentFor)} 没有收到数据，这在海洋和偏远地区很正常。以下是最后已知的状态，我会继续监视。`,
    }))
  } else if (silentFor > GIVE_UP_AFTER_LOST_MS) {
    await post(t, notice(t, `⏹️ 已停止跟踪 ${nameOf(t)}`, `已有 ${formatDuration(silentFor)} 没有收到数据。`))
    stopTracking(t.channelId, t.display)
  }
}

function nextDelay(t) {
  if (t.phase === "ground" || t.phase === "takeoff" || t.phase === "approach" || t.pending || t.busy) return POLL_FAST_MS
  return POLL_NORMAL_MS
}

async function tick(t) {
  t.timer = null
  if (t.stopped) return

  let delay = POLL_NORMAL_MS
  try {
    const found = await lookupAny(t)
    if (t.stopped) return
    if (found) {
      await handleSighting(t, found)
      delay = nextDelay(t)
    } else {
      await handleMiss(t)
      delay = !t.lastAircraft ? POLL_WAITING_MS : t.lostNotified ? POLL_LOST_MS : POLL_FAST_MS
    }
  } catch (err) {
    console.error(`flight tracker ${t.key}:`, err.message) // data sources down: just try again later
  }
  if (t.stopped) return

  const age = Date.now() - t.startedAt
  if (!t.lastAircraft && age > MAX_WAIT_FOR_FLIGHT_MS) {
    await post(t, notice(t, `⏹️ 已停止跟踪 ${t.display}`, `该航班在 ${formatDuration(MAX_WAIT_FOR_FLIGHT_MS)} 内一直没有出现在雷达上。`))
    return stopTracking(t.channelId, t.display)
  }
  if (age > MAX_TRACK_MS) {
    await post(t, notice(t, `⏹️ 已停止跟踪 ${nameOf(t)}`, `已达到 ${formatDuration(MAX_TRACK_MS)} 的跟踪时限。`))
    return stopTracking(t.channelId, t.display)
  }
  if (t.stopped) return
  t.timer = setTimeout(() => tick(t), delay)
}

// ---------- public API ----------

/**
 * Starts tracking in a channel. Resolves one of:
 *   { status: "duplicate" } | { status: "limit" }
 *   { status: "started", embed, visible } — `embed` is for the command's own reply.
 * Throws if the flight data sources can't be reached.
 */
async function startTracking(client, { guildId, channelId, userId, parsed, callsigns }) {
  const key = keyOf(channelId, parsed.display)
  if (trackers.has(key)) return { status: "duplicate" }
  const inGuild = [...trackers.values()].filter((t) => t.guildId === guildId).length
  if (inGuild >= MAX_PER_GUILD || trackers.size >= MAX_TOTAL) return { status: "limit" }

  const t = {
    key, client, guildId, channelId, userId,
    display: parsed.display, callsigns, callsign: null,
    startedAt: Date.now(),
    phase: null, pending: null, pendingCount: 0, maxRank: -1,
    hasFlown: false, airborneSince: null,
    lastAircraft: null, lastSeenAt: 0, lostNotified: false,
    region: null, regionKnown: false, geoPoint: null, route: null, source: null,
    trail: [], sendFailures: 0, stopped: false, timer: null,
    // state for checkEvents
    busy: false, lastPostAt: Date.now(), extraPosts: [], lastSquawk: null,
    rapidPolls: 0, lastRapidAt: 0,
    headingRef: null, lastHeading: null, headingLog: [], turnPolls: 0, lastTurnAt: 0, holding: false,
    altRef: null, lastAltAt: 0, doneMilestones: new Set(),
  }
  trackers.set(key, t) // reserve the slot before awaiting so a double-click can't start two

  let embed
  try {
    const found = await lookupAny(t)
    if (found) {
      await applyInitial(t, found)
      const meta = api.PHASES[t.phase]
      embed = api.buildFlightEmbed(snapshot(t, found.aircraft, t.phase), {
        title: `📡 开始跟踪 ${nameOf(t)} — ${meta.label}`,
        description: "起飞、进入其他国家领空、到达巡航高度、大幅转向、高度明显变化、开始下降和降落时，我会在这里发布更新；出现紧急代码或急速升降也会立即通知。",
      })
    } else {
      embed = notice(
        t,
        `⏳ 正在跟踪 ${t.display}`,
        `雷达上暂时看不到该航班（可能尚未起飞、应答机未开启，或不在接收范围内）。它一出现我就会开始发布更新，最多等待 ${formatDuration(MAX_WAIT_FOR_FLIGHT_MS)}。`,
        0x3498db,
      )
    }
  } catch (err) {
    trackers.delete(key)
    throw err
  }

  t.lastPostAt = Date.now() // the reply to the command counts as the latest update
  const delay = t.lastAircraft ? nextDelay(t) : POLL_WAITING_MS
  t.timer = setTimeout(() => tick(t), delay)
  return { status: "started", embed, visible: !!t.lastAircraft }
}

/** Stops tracking; returns true if something was being tracked. */
function stopTracking(channelId, display) {
  const key = keyOf(channelId, display)
  const t = trackers.get(key)
  if (!t) return false
  t.stopped = true
  if (t.timer) clearTimeout(t.timer)
  trackers.delete(key)
  return true
}

module.exports = { startTracking, stopTracking, MAX_PER_GUILD, _internals: { trackers, tick } }
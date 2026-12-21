// Keeps polling a flight and posts an embed in a channel whenever something notable happens:
// taking off, reaching cruise, entering another country's airspace, descending, approaching, landing.
//
// Trackers live in memory, so a bot restart / redeploy stops them (admins can just run /track-flight again).

const { EmbedBuilder } = require("discord.js")
const api = require("../functions/flightApi")

const POLL_FAST_MS = 30_000      // on the ground, taking off, approaching, or a change is being confirmed
const POLL_NORMAL_MS = 60_000    // cruising / climbing / descending
const POLL_WAITING_MS = 120_000  // flight not visible yet
const POLL_LOST_MS = 180_000     // signal lost mid-flight (e.g. over the ocean)

const CONFIRM_POLLS = 2                 // a new phase must be seen this many polls in a row before we announce it
const LOST_AFTER_MS = 4 * 60_000        // no data for this long = signal lost
const GIVE_UP_AFTER_LOST_MS = 6 * 3600_000
const MAX_WAIT_FOR_FLIGHT_MS = 8 * 3600_000
const MAX_TRACK_MS = 24 * 3600_000
const STALE_SEC = 300                   // a position older than this counts as "not visible"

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
  if (t.phase === "ground" || t.phase === "takeoff" || t.phase === "approach" || t.pending) return POLL_FAST_MS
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
        description: "起飞、进入其他国家领空、到达巡航高度、开始下降和降落时，我会在这里发布更新。",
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
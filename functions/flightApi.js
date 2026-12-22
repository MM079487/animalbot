// Flight lookup helpers shared by /check-flight and /track-flight.
//
// Data comes from free, keyless ADS-B aggregators that all speak the same "readsb v2" JSON:
//   - airplanes.live  (primary: 1 request/second, non-commercial use)
//   - adsb.lol        (fallback: about 500 requests/day per IP without a key)
// Country-under-the-aircraft comes from OpenStreetMap Nominatim (max 1 request/second),
// and the route (origin -> destination) from adsb.lol's free routeset endpoint (best effort).
//
// Aircraft are looked up by ICAO *callsign* (e.g. MAS370), which is what the transponder
// broadcasts. People type IATA flight numbers (MH370), so we convert MH -> MAS first.

const { EmbedBuilder, AttachmentBuilder } = require("discord.js")
// node-fetch (already a dependency of this bot) instead of the global fetch: package.json pins node 16
// as a devDependency, and Node 16 has no global fetch.
const fetch = require("node-fetch")

// fetch() + reading the body, all under ONE timeout (works on Node 16 too). The timer stays armed while the
// body downloads, so a server that sends headers and then stalls can't hang the bot.
// Resolves { ok, status, text }.
async function fetchWithTimeout(url, init = {}, ms = 10000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    const res = await fetch(url, { ...init, signal: controller.signal })
    const text = await res.text()
    return { ok: res.ok, status: res.status, text }
  } catch (err) {
    if (err.name === "AbortError") throw new Error(`timed out after ${ms / 1000}s`)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/** Rejects with a timeout error if `promise` takes longer than `ms`, so a command can always answer. */
function withDeadline(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`timed out after ${ms / 1000}s`)
      err.deadline = true
      reject(err)
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const USER_AGENT = "animalbot-discord-bot/1.0 (flight status command)"

// airplanes.live is not listed: it stopped serving non-feeders (403 "API key invalid").
// adsb.lol is not listed either, because it did not work for this bot's host. Add it back here to use it as a fallback:
//   { name: "adsb.lol", base: "https://api.adsb.lol/v2", gapMs: 1100 },
const SOURCES = [
  { name: "adsb.fi", base: "https://opendata.adsb.fi/api/v2", gapMs: 1100 },
]

const OPENFLIGHTS_AIRLINES_URL =
  "https://raw.githubusercontent.com/jpatokal/openflights/master/data/airlines.dat"

// ---- Thresholds used to decide what the aircraft is doing ----
const LOW_ALT_FT = 3000        // below this and airborne: just took off or on approach
const CRUISE_ALT_FT = 20000    // at/above this and roughly level: cruising
const LEVEL_OFF_ALT_FT = 10000 // level between LOW_ALT and CRUISE_ALT: cruising above this, "level flight" below
const VERTICAL_RATE_FPM = 300  // |rate| above this counts as climbing / descending
const CRUISE_DESCENT_FPM = 800 // while cruising, only a descent faster than this ends the cruise
const RUNWAY_SPEED_KT = 40     // on the ground and faster than this: rolling on the runway
const TAXI_SPEED_KT = 3        // on the ground and faster than this: taxiing
const STALE_POSITION_SEC = 120 // warn in the embed when the last position is older than this

// Common IATA -> ICAO airline codes so most lookups need no network call.
// Anything missing falls back to the OpenFlights airline list.
const IATA_TO_ICAO = {
  // Malaysia / Singapore / Southeast Asia
  MH: "MAS", AK: "AXM", D7: "XAX", FY: "FFM", OD: "MXD", SQ: "SIA", TR: "TGW", "3K": "JSA", MI: "SLK",
  BI: "RBA", TG: "THA", FD: "AIQ", SL: "TLM", VZ: "TVJ", DD: "NOK", GA: "GIA", JT: "LNI", ID: "BTK",
  QZ: "AWQ", VN: "HVN", VJ: "VJC", PR: "PAL", "5J": "CEB",
  // North Asia / Oceania
  CX: "CPA", HX: "CRK", UO: "HKE", CI: "CAL", BR: "EVA", JL: "JAL", NH: "ANA", KE: "KAL", OZ: "AAR",
  CA: "CCA", MU: "CES", CZ: "CSN", HU: "CHH", ZH: "CSZ", "3U": "CSC", MF: "CXA", QF: "QFA", JQ: "JST",
  NZ: "ANZ", VA: "VOZ",
  // India / Middle East / Africa
  AI: "AIC", "6E": "IGO", EK: "UAE", QR: "QTR", EY: "ETD", SV: "SVA", MS: "MSR", ET: "ETH", SA: "SAA",
  // Europe
  BA: "BAW", LH: "DLH", AF: "AFR", KL: "KLM", TK: "THY", LX: "SWR", OS: "AUA", AY: "FIN", IB: "IBE",
  TP: "TAP", AZ: "ITY", SK: "SAS", EI: "EIN", SU: "AFL",
  // Americas
  UA: "UAL", AA: "AAL", DL: "DAL", AC: "ACA", WN: "SWA", B6: "JBU", AS: "ASA", NK: "NKS", F9: "FFT",
  // Cargo
  FX: "FDX", "5X": "UPS",
}

// ============================================================
// Request plumbing (timeouts + spacing so we respect each API's rate limit)
// ============================================================

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const queues = new Map()
const lastRun = new Map()

// Runs `task` after any earlier task with the same key, at least `gapMs` after the previous one started.
function throttled(key, gapMs, task) {
  const previous = queues.get(key) || Promise.resolve()
  const run = previous.then(async () => {
    const wait = (lastRun.get(key) || 0) + gapMs - Date.now()
    if (wait > 0) await sleep(wait)
    lastRun.set(key, Date.now())
    return task()
  })
  queues.set(key, run.catch(() => {}))
  return run
}

function getJson(url, queueKey, gapMs, init = {}) {
  return throttled(queueKey, gapMs, async () => {
    const res = await fetchWithTimeout(url, {
      ...init,
      headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...(init.headers || {}) },
    })
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`)
      err.status = res.status
      throw err
    }
    try {
      return JSON.parse(res.text)
    } catch (e) {
      throw new Error(`bad JSON: ${res.text.slice(0, 60).replace(/\s+/g, " ")}`)
    }
  })
}

// ============================================================
// Flight number -> callsign
// ============================================================

/** "mh 370" -> { display: "MH370", airline: "MH", ident: "370", kind: "iata" }, or null if it isn't a flight number. */
function parseFlightInput(raw) {
  const s = String(raw || "").toUpperCase().replace(/[\s\-_]/g, "")
  let m = s.match(/^([A-Z]{3})0*(\d{1,4}[A-Z]{0,2})$/)
  if (m) return { display: s, airline: m[1], ident: m[2], kind: "icao" }
  // IATA airline codes are 2 characters with at least one letter (MH, 6E, 3K), never two digits.
  m = s.match(/^((?=[A-Z0-9]*[A-Z])[A-Z0-9]{2})0*(\d{1,4}[A-Z]{0,2})$/)
  if (m) return { display: s, airline: m[1], ident: m[2], kind: "iata" }
  // Anything else that looks like a callsign is used exactly as typed: military and government flights
  // (TEGUH02, FORTE11, RCH123, NAVY1), private and cargo callsigns. 3-8 letters/digits with at least one of each.
  if (/^(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{3,8}$/.test(s)) return { display: s, airline: null, ident: null, kind: "callsign" }
  return null
}

function parseCsvLine(line) {
  const out = []
  let cur = ""
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++ } else quoted = false
      } else cur += c
    } else if (c === '"') quoted = true
    else if (c === ",") { out.push(cur); cur = "" }
    else cur += c
  }
  out.push(cur)
  return out
}

let airlineDbPromise = null

// Lazy, cached IATA -> [ICAO,...] map of active airlines from OpenFlights.
function loadAirlineDb() {
  if (!airlineDbPromise) {
    airlineDbPromise = (async () => {
      const res = await fetchWithTimeout(OPENFLIGHTS_AIRLINES_URL, { headers: { "User-Agent": USER_AGENT } }, 15000)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const map = new Map()
      for (const line of res.text.split("\n")) {
        // id, name, alias, iata, icao, callsign, country, active
        const f = parseCsvLine(line)
        if (f.length < 8) continue
        const iata = f[3].trim()
        const icao = f[4].trim()
        if (f[7].trim() !== "Y" || !/^[A-Z0-9]{2}$/.test(iata) || !/^[A-Z]{3}$/.test(icao)) continue
        if (!map.has(iata)) map.set(iata, [])
        map.get(iata).push(icao)
      }
      return map
    })().catch((err) => {
      airlineDbPromise = null // try again next time
      throw err
    })
  }
  return airlineDbPromise
}

/** Callsigns worth trying for this input (usually one). */
async function resolveCallsigns(parsed) {
  const raw = parsed.display // exactly what was typed, minus spaces and dashes

  // A callsign typed directly is looked up as typed. Leading zeros can matter (TEGUH02, RCH012).
  if (parsed.kind === "callsign") return [raw]
  if (parsed.kind === "icao") {
    const stripped = parsed.airline + parsed.ident
    return stripped === raw ? [raw] : [raw, stripped]
  }

  // A flight number (MH370): airline code -> callsign prefix (MAS370).
  const known = IATA_TO_ICAO[parsed.airline]
  if (known) return [known + parsed.ident]

  try {
    const db = await loadAirlineDb()
    const found = (db.get(parsed.airline) || []).slice(0, 3).map((icao) => icao + parsed.ident)
    if (found.length) return found
  } catch (err) {
    console.error("Airline lookup failed:", err.message)
  }
  return [raw] // unknown airline code: it may itself be a callsign
}

// ============================================================
// Live aircraft data
// ============================================================

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null)

function pickBest(list) {
  if (!list.length) return null
  const hasPos = (a) => num(a.lat) !== null && num(a.lon) !== null
  return [...list].sort((a, b) => {
    if (hasPos(a) !== hasPos(b)) return hasPos(a) ? -1 : 1
    return (num(a.seen) ?? 9999) - (num(b.seen) ?? 9999)
  })[0]
}

/**
 * Looks a callsign up. Resolves { source, aircraft } where aircraft is null when nothing is broadcasting
 * that callsign. Throws (err.sourceFailure = true) only when no data source could be reached.
 * The fallback source has a small daily quota, so it is only asked about empty results on request.
 */
async function fetchAircraft(callsign, { fallbackOnEmpty = false } = {}) {
  const failures = []
  let reached = 0
  for (const src of SOURCES) {
    try {
      const json = await getJson(`${src.base}/callsign/${encodeURIComponent(callsign)}`, src.name, src.gapMs)
      reached++
      const list = Array.isArray(json?.ac) ? json.ac : Array.isArray(json?.aircraft) ? json.aircraft : []
      const aircraft = pickBest(list.filter((a) => String(a.flight || "").trim().toUpperCase() === callsign))
      if (aircraft) return { source: src.name, aircraft }
      if (!fallbackOnEmpty) return { source: src.name, aircraft: null }
    } catch (err) {
      console.error(`[flight] ${src.name} failed for ${callsign}: ${err.message}`)
      failures.push(`${src.name}: ${String(err.message).slice(0, 120)}`)
    }
  }
  if (!reached) {
    const err = new Error(`flight data unavailable (${failures.join("; ")})`)
    err.sourceFailure = true
    err.detail = failures.join("\n") // shown in the embed so the real cause is visible
    throw err
  }
  return { source: SOURCES[0].name, aircraft: null }
}

// ============================================================
// What is the aircraft doing?
// ============================================================

/** Altitude in feet (0 on the ground), or null when the aircraft doesn't report one. */
function altitudeFt(a) {
  if (!a) return null
  if (a.alt_baro === "ground") return 0
  return num(a.alt_baro) ?? num(a.alt_geom)
}

/**
 * ground | takeoff | climbing | cruising | level | descending | approach | unknown
 * `prev` is the previous phase; it stops the status flickering when the vertical rate is near zero.
 */
function classify(a, prev = null) {
  if (a.alt_baro === "ground") return "ground"

  const alt = altitudeFt(a)
  if (alt === null) return "unknown"

  const rate = num(a.baro_rate) ?? num(a.geom_rate)
  const climbing = rate !== null && rate > VERTICAL_RATE_FPM
  const sinking = rate !== null && rate < -VERTICAL_RATE_FPM

  if (alt < LOW_ALT_FT) {
    if (sinking) return "approach"
    if (climbing) return "takeoff"
    if (prev === "approach" || prev === "descending") return "approach"
    if (prev === "ground" || prev === "takeoff") return "takeoff"
    return "level"
  }

  // Already cruising: ignore step climbs and small bumps, only a real descent ends the cruise.
  if (prev === "cruising" && alt >= CRUISE_ALT_FT) {
    return rate !== null && rate < -CRUISE_DESCENT_FPM ? "descending" : "cruising"
  }

  if (climbing) return "climbing"
  if (sinking) return "descending"
  if (alt >= CRUISE_ALT_FT) return "cruising"
  if (prev === "climbing" || prev === "descending") return prev
  return alt >= LEVEL_OFF_ALT_FT ? "cruising" : "level"
}

const PHASES = {
  ground: { emoji: "🅿️", label: "地面", color: 0x95a5a6 },
  takeoff: { emoji: "🛫", label: "起飞中", color: 0x2ecc71 },
  climbing: { emoji: "📈", label: "爬升中", color: 0x3498db },
  cruising: { emoji: "✈️", label: "巡航中", color: 0x1abc9c },
  level: { emoji: "➡️", label: "平飞中", color: 0x3498db },
  descending: { emoji: "📉", label: "下降中", color: 0xf1c40f },
  approach: { emoji: "🛬", label: "进近 / 降落中", color: 0xe67e22 },
  unknown: { emoji: "❓", label: "飞行中（高度未知）", color: 0x7f8c8d },
  landed: { emoji: "✅", label: "已降落", color: 0x9b59b6 },
  lost: { emoji: "📡", label: "信号丢失", color: 0xe74c3c },
}

function groundDetail(a) {
  const gs = num(a.gs)
  if (gs !== null && gs >= RUNWAY_SPEED_KT) return "在跑道上滑跑（起飞或降落滑跑）"
  if (gs !== null && gs >= TAXI_SPEED_KT) return "滑行中"
  return "静止（停靠或等待）"
}

// ============================================================
// Where is it? (country below the aircraft, route)
// ============================================================

function distanceKm(a, b) {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad
  const dLon = (b.lon - a.lon) * rad
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2
  return 2 * 6371 * Math.asin(Math.sqrt(h))
}

/**
 * Country under a position: { code, name }. { code: null, name: null } means open sea / no country.
 * Throws on network errors so callers can keep their previous answer instead of guessing.
 */
async function reverseCountry(lat, lon) {
  const url = new URL("https://nominatim.openstreetmap.org/reverse")
  url.search = new URLSearchParams({
    format: "jsonv2",
    lat: String(lat),
    lon: String(lon),
    zoom: "3",
    addressdetails: "1",
    "accept-language": "zh-CN",
  }).toString()

  const json = await getJson(url.toString(), "nominatim", 1100)
  if (json?.error) return { code: null, name: null } // "Unable to geocode" = nothing but sea here
  const country = json?.address?.country
  if (!country) return { code: null, name: null }
  return { code: String(json.address.country_code || country).toUpperCase(), name: country }
}

const routeCache = new Map() // callsign -> { value, expires }

const airportPoint = (ap) => {
  const lat = Number(ap?.latitude ?? ap?.lat)
  const lon = Number(ap?.longitude ?? ap?.lon ?? ap?.lng)
  return Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0) ? { lat, lon } : null
}

const airportLabel = (ap) => {
  if (!ap) return null
  const code = ap.iata || ap.icao
  const name = ap.name || ap.location || ap.country_code
  return [code, name].filter(Boolean).join(" ") || null
}

// Route providers resolve { origin, destination } (text labels) or null when the callsign isn't in their database.
const ROUTE_PROVIDERS = [
  {
    // hexdb.io: free for hobby use, no key. Looks the callsign up in a route database.
    name: "hexdb.io",
    run: async (callsign) => {
      let json
      try {
        json = await getJson(`https://hexdb.io/api/v2/routes/${encodeURIComponent(callsign)}`, "hexdb", 1100)
      } catch (err) {
        if (err.status === 404) return null // route_not_found
        throw err
      }
      const origin = airportLabel(json?.origin)
      const destination = airportLabel(json?.destination)
      if (!origin || !destination) return null
      return {
        origin,
        destination,
        originPos: airportPoint(json.origin),
        destPos: airportPoint(json.destination),
      }
    },
  },
  {
    name: "adsb.lol",
    run: async (callsign, lat, lon) => {
      const json = await getJson("https://api.adsb.lol/api/0/routeset", "adsb.lol-route", 1100, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planes: [{ callsign, lat, lng: lon }] }),
      })
      const item = Array.isArray(json) ? json[0] : json
      const codes = String(item?._airport_codes_iata || "").split("-").filter((c) => /^[A-Z]{3}$/.test(c))
      if (codes.length < 2 || item.plausible === false || item.plausible === 0) return null
      const airports = Array.isArray(item._airports) && item._airports.length === codes.length ? item._airports : null
      const label = (i) => [codes[i], airports?.[i]?.location || airports?.[i]?.name].filter(Boolean).join(" ")
      return {
        origin: label(0),
        destination: label(codes.length - 1),
        originPos: airportPoint(airports?.[0]),
        destPos: airportPoint(airports?.[codes.length - 1]),
      }
    },
  },
]

/**
 * Origin and destination for a callsign: { origin, destination } or null. ADS-B itself doesn't carry the route,
 * so this comes from route databases, matched by callsign. It can be wrong when an airline reuses a callsign
 * for different legs, or after a diversion.
 */
async function fetchRoute(callsign, lat, lon) {
  const cached = routeCache.get(callsign)
  if (cached && cached.expires > Date.now()) return cached.value

  let value = null
  let ttl = 30 * 60 * 1000
  for (const provider of ROUTE_PROVIDERS) {
    try {
      value = await provider.run(callsign, lat, lon)
      console.log(`[flight] route ${provider.name} ${callsign}: ${value ? `${value.origin} -> ${value.destination}` : "not found"}`)
      if (value) break
    } catch (err) {
      ttl = 5 * 60 * 1000 // don't hammer a failing endpoint
      console.error(`[flight] route ${provider.name} ${callsign} failed: ${err.message}`)
    }
  }
  routeCache.set(callsign, { value, expires: Date.now() + ttl })
  return value
}

const photoCache = new Map() // lookup key -> { value, expires }

const isHttps = (u) => typeof u === "string" && /^https:\/\//.test(u)

// Each provider resolves { url, link, photographer } or null (no photo). Network/HTTP problems throw.
const PHOTO_PROVIDERS = [
  {
    name: "planespotters/hex",
    wants: (hex) => !!hex,
    run: async (hex) => {
      const json = await getJson(`https://api.planespotters.net/pub/photos/hex/${hex}`, "planespotters", 1100)
      const p = Array.isArray(json?.photos) ? json.photos[0] : null
      const url = p?.thumbnail_large?.src || p?.thumbnail?.src
      return isHttps(url) ? { url, link: p.link, photographer: p.photographer } : null
    },
  },
  {
    // hexdb.io: free for hobby use, no key. Falls back to Planespotters/airport-data photos on its side.
    name: "hexdb.io",
    wants: (hex) => !!hex,
    run: async (hex) => {
      const json = await getJson(`https://hexdb.io/api/v2/aircraft/${hex}`, "hexdb", 1100)
      const img = json?.images || json?.aircraft?.images || (Array.isArray(json) ? json[0]?.images : null)
      const url = img?.full || img?.thumbnail
      return isHttps(url) ? { url, link: img.link, photographer: img.photographer } : null
    },
  },
  {
    name: "planespotters/reg",
    wants: (hex, reg) => !!reg,
    run: async (hex, reg) => {
      const json = await getJson(`https://api.planespotters.net/pub/photos/reg/${encodeURIComponent(reg)}`, "planespotters", 1100)
      const p = Array.isArray(json?.photos) ? json.photos[0] : null
      const url = p?.thumbnail_large?.src || p?.thumbnail?.src
      return isHttps(url) ? { url, link: p.link, photographer: p.photographer } : null
    },
  },
]

/**
 * Best-effort photo of the aircraft. Returns { url, link, photographer } or null.
 * Tries Planespotters (by transponder hex), then hexdb.io, then Planespotters by registration.
 * Every outcome is logged as "[flight] photo ..." so a missing photo can be diagnosed from the host's console.
 */
async function fetchPhoto(hexRaw, regRaw) {
  const hex = /^[0-9a-f]{6}$/i.test(String(hexRaw || "")) ? String(hexRaw).toLowerCase() : null
  const reg = /^[A-Z0-9-]{2,10}$/i.test(String(regRaw || "")) ? String(regRaw).toUpperCase() : null
  if (!hex && !reg) {
    console.log(`[flight] photo: aircraft has no usable hex/registration (hex=${hexRaw}, reg=${regRaw})`)
    return null
  }

  for (const provider of PHOTO_PROVIDERS) {
    if (!provider.wants(hex, reg)) continue
    const id = provider.name.endsWith("/reg") ? reg : hex
    const key = `${provider.name}:${id}`
    const cached = photoCache.get(key)
    if (cached && cached.expires > Date.now()) {
      if (cached.value) return cached.value
      continue
    }

    let value = null
    let ttl = 6 * 3600 * 1000
    try {
      value = await provider.run(hex, reg)
      console.log(`[flight] photo ${provider.name} ${id}: ${value ? "found" : "no photo"}`)
    } catch (err) {
      ttl = 10 * 60 * 1000 // don't hammer a failing endpoint
      console.error(`[flight] photo ${provider.name} ${id} failed: ${err.message}`)
    }
    photoCache.set(key, { value, expires: Date.now() + ttl })
    if (value) {
      return {
        url: value.url,
        link: isHttps(value.link) ? value.link : null,
        photographer: value.photographer || null,
        credit: provider.name.startsWith("planespotters") ? "Planespotters.net" : "hexdb.io",
      }
    }
  }
  return null
}

// Google Static Maps image of the aircraft (same service and key, GOOGLE_MAPS_API, as the earthquake report).
const toRad = (d) => (d * Math.PI) / 180
const toDeg = (r) => (r * 180) / Math.PI

/** Point `km` away from (lat, lon) along a compass bearing (great-circle). */
function destinationPoint(lat, lon, bearingDeg, km) {
  const d = km / 6371
  const b = toRad(bearingDeg)
  const p1 = toRad(lat)
  const l1 = toRad(lon)
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b))
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2))
  return { lat: toDeg(p2), lon: ((toDeg(l2) + 540) % 360) - 180 }
}

const validPoint = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon)

/** Signed difference between two compass headings, -180..180 (positive = a right turn from `from` to `to`). */
function headingDelta(from, to) {
  return ((((to - from) % 360) + 540) % 360) - 180
}

/**
 * The route { o, d, total } if both airports have coordinates AND the plane is plausibly on it.
 * The route comes from a callsign database and can be wrong (reused callsigns, diversions); a plane far
 * from the line between the two airports is treated as "route unknown" instead of drawing nonsense.
 */
function plausibleRoute(routeObj, plane) {
  if (!routeObj || !validPoint(routeObj.originPos) || !validPoint(routeObj.destPos) || !validPoint(plane)) return null
  const o = routeObj.originPos
  const d = routeObj.destPos
  const total = distanceKm(o, d)
  const via = distanceKm(o, plane) + distanceKm(plane, d)
  return total > 30 && via <= total * 1.35 + 100 ? { o, d, total } : null
}

/** { remainingKm, totalKm, etaMin } to the destination in a straight line, or null when the route isn't usable. */
function routeProgress(routeObj, lat, lon, gsKt) {
  const plane = { lat, lon }
  const r = plausibleRoute(routeObj, plane)
  if (!r) return null
  const remainingKm = distanceKm(plane, r.d)
  const etaMin = Number.isFinite(gsKt) && gsKt >= 100 ? (remainingKm / (gsKt * 1.852)) * 60 : null
  return { remainingKm, totalKm: r.total, etaMin }
}

/**
 * Google Static Maps URL for a flight: the plane, an arrow along its heading, the route origin -> destination
 * (flown part in white, remaining part in yellow) and A/B markers. Returns { url, legend }.
 * pos = { lat, lon, heading?, route?: { originPos, destPos }, trail?: [{lat, lon}] }
 *
 * The route comes from a callsign database and can be wrong (reused callsigns, diversions), so it is only
 * drawn when the plane is plausibly on it. The heading arrow and the plane marker are always drawn.
 */
function buildMapUrl(pos, key) {
  const P = "%7C" // "|" in a URL
  const f = (p) => `${p.lat.toFixed(4)},${p.lon.toFixed(4)}`
  const plane = { lat: pos.lat, lon: pos.lon }
  const legend = []
  const query = ["size=600x400", "maptype=hybrid"]

  const route = plausibleRoute(pos.route, plane)

  const trail = Array.isArray(pos.trail) ? pos.trail.filter(validPoint) : []
  if (route) {
    if (trail.length >= 2) {
      query.push(`path=color:0xffffffdd${P}weight:4${P}${[...trail, plane].map(f).join(P)}`)
    } else {
      query.push(`path=color:0xffffffdd${P}weight:4${P}geodesic:true${P}${f(route.o)}${P}${f(plane)}`)
    }
    query.push(`path=color:0xffd400cc${P}weight:3${P}geodesic:true${P}${f(plane)}${P}${f(route.d)}`)
    query.push(`markers=color:green${P}label:A${P}${f(route.o)}`)
    query.push(`markers=color:blue${P}label:B${P}${f(route.d)}`)
    legend.push("🟢A 出发地", "🔵B 目的地", "白线：已飞行", "黄线：剩余航线")
  } else if (trail.length >= 2) {
    query.push(`path=color:0xffffffdd${P}weight:4${P}${[...trail, plane].map(f).join(P)}`)
    legend.push("白线：已飞行路线")
  }

  if (Number.isFinite(pos.heading)) {
    const len = route ? Math.min(250, Math.max(60, route.total * 0.08)) : 120
    const tip = destinationPoint(plane.lat, plane.lon, pos.heading, len)
    const left = destinationPoint(tip.lat, tip.lon, pos.heading + 180 - 25, len * 0.3)
    const right = destinationPoint(tip.lat, tip.lon, pos.heading + 180 + 25, len * 0.3)
    query.push(`path=color:0xff3b30ff${P}weight:4${P}${f(plane)}${P}${f(tip)}`)
    query.push(`path=color:0xff3b30ff${P}weight:4${P}${f(left)}${P}${f(tip)}${P}${f(right)}`)
    legend.push("红色箭头：当前航向")
  }

  query.push(`markers=color:red${P}size:mid${P}${f(plane)}`) // last, so it sits on top
  if (!route) query.push(`center=${f(plane)}`, "zoom=7") // with a route Google fits the whole route in view
  query.push(`key=${encodeURIComponent(key)}`)

  return { url: "https://maps.googleapis.com/maps/api/staticmap?" + query.join("&"), legend }
}

// Downloaded here (not handed to Discord as a URL) so a Google error can never break the whole message,
// and the API key never appears in a link. Resolves { buffer, legend } or null.
async function fetchMapImage(pos) {
  const key = process.env.GOOGLE_MAPS_API
  if (!key || !validPoint(pos)) return null
  const { url, legend } = buildMapUrl(pos, key)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  try {
    const res = await fetch(url, { signal: controller.signal })
    const type = String(res.headers.get("content-type") || "")
    if (!res.ok || !type.startsWith("image/")) throw new Error(`HTTP ${res.status}`)
    return { buffer: await res.buffer(), legend }
  } catch (err) {
    console.error("[flight] map image failed:", err.name === "AbortError" ? "timed out" : err.message)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Call right before sending an embed made by buildFlightEmbed. Returns the `files` to send with it
 * ([] when there is no position, no API key, or Google failed). When a map is attached it becomes the
 * embed's main image, the plane photo moves to the thumbnail corner, and a one-line legend is added.
 */
async function mapFiles(embed) {
  const pos = embed && embed.mapPos
  if (!pos) return []
  const map = await fetchMapImage(pos)
  if (!map) return []
  if (embed.photoUrl) embed.setThumbnail(embed.photoUrl)
  embed.setImage("attachment://flight-map.png")
  if (map.legend.length) {
    const existing = embed.data.description ? embed.data.description + "\n\n" : ""
    embed.setDescription(existing + "🗺️ " + map.legend.join(" · "))
  }
  return [new AttachmentBuilder(map.buffer, { name: "flight-map.png" })]
}

// ============================================================
// Embed
// ============================================================

const fmtInt = (n) => Math.round(n).toLocaleString("en-US")

function cardinal(deg) {
  return ["北", "东北", "东", "东南", "南", "西南", "西", "西北"][Math.round(deg / 45) % 8]
}

function fmtAltitude(a) {
  if (a.alt_baro === "ground") return "地面"
  const alt = altitudeFt(a)
  if (alt === null) return "未报告"
  return `${fmtInt(alt)} 英尺 (${fmtInt(alt * 0.3048)} 米)`
}

function fmtRate(rate) {
  if (Math.abs(rate) < 100) return "平飞"
  return `${rate > 0 ? "▲ +" : "▼ "}${fmtInt(rate)} 英尺/分钟`
}

function fmtEta(min) {
  const m = Math.max(1, Math.round(min))
  return m < 60 ? `${m}分钟` : `${Math.floor(m / 60)}小时${String(m % 60).padStart(2, "0")}分钟`
}

function fmtAge(sec) {
  if (sec < 90) return `${Math.round(sec)} 秒前`
  if (sec < 5400) return `${Math.round(sec / 60)} 分钟前`
  return `${(sec / 3600).toFixed(1)} 小时前`
}

/**
 * info: { aircraft, phase, callsign, display, region, route, source }
 *   region: null = unknown, { code: null, name: null } = open sea, { code, name } = a country
 * opts: { title, description, color }
 */
function buildFlightEmbed(info, opts = {}) {
  const { aircraft: a, phase, callsign, display, region, route, source, photo } = info
  const meta = PHASES[phase] || PHASES.unknown
  const name = display && display !== callsign ? `${display} (${callsign})` : callsign

  const embed = new EmbedBuilder()
    .setColor(opts.color ?? meta.color)
    .setTitle(opts.title ?? `${meta.emoji} ${name} — ${meta.label}`)
    .setTimestamp()

  const lines = []
  if (opts.description) lines.push(opts.description)

  if (a) {
    const age = num(a.seen_pos) ?? num(a.seen)
    if (age !== null && age > STALE_POSITION_SEC) {
      lines.push(`⚠️ 最后一次位置更新是 ${fmtAge(age)}，数据可能已过时。`)
    }

    const fields = []
    if (a.alt_baro === "ground") fields.push({ name: "状态", value: groundDetail(a), inline: false })
    fields.push({ name: "高度", value: fmtAltitude(a), inline: true })

    const gs = num(a.gs)
    fields.push({ name: "地速", value: gs === null ? "—" : `${fmtInt(gs)} 节 (${fmtInt(gs * 1.852)} 公里/小时)`, inline: true })

    const rate = num(a.baro_rate) ?? num(a.geom_rate)
    if (a.alt_baro !== "ground") fields.push({ name: "垂直速度", value: rate === null ? "—" : fmtRate(rate), inline: true })

    const track = num(a.track)
    if (track !== null) fields.push({ name: "航向", value: `${Math.round(track)}° ${cardinal(track)}`, inline: true })

    const lat = num(a.lat)
    const lon = num(a.lon)
    if (lat !== null && lon !== null) {
      fields.push({
        name: "位置",
        value: `[${lat.toFixed(3)}, ${lon.toFixed(3)}](https://www.google.com/maps?q=${lat},${lon})`,
        inline: true,
      })
    }
    if (region) fields.push({ name: "所在地区", value: region.name || "国际水域", inline: true })

    const aircraftBits = [a.t, a.r].filter(Boolean)
    if (aircraftBits.length) fields.push({ name: "飞机", value: aircraftBits.join(" • "), inline: true })
    if (route && typeof route === "object") {
      fields.push({ name: "出发地", value: route.origin, inline: true })
      fields.push({ name: "目的地", value: route.destination, inline: true })
    } else if (route) {
      fields.push({ name: "航线（估算）", value: route, inline: false })
    }

    const prog = a.alt_baro !== "ground" && lat !== null && lon !== null && route && typeof route === "object"
      ? routeProgress(route, lat, lon, gs ?? 0)
      : null
    if (prog) {
      fields.push({ name: "距目的地", value: `约 ${fmtInt(prog.remainingKm)} 公里`, inline: true })
      if (prog.etaMin !== null) fields.push({ name: "预计到达（估算）", value: `约 ${fmtEta(prog.etaMin)}后`, inline: true })
    }

    embed.addFields(fields)
  }

  if (lines.length) embed.setDescription(lines.join("\n"))
  if (photo?.url) embed.setImage(photo.url)
  if (photo?.url) embed.photoUrl = photo.url
  if (a && num(a.lat) !== null && num(a.lon) !== null) {
    // No heading arrow for a parked or taxiing plane: its heading says little.
    const moving = a.alt_baro !== "ground" || (num(a.gs) ?? 0) >= RUNWAY_SPEED_KT
    embed.mapPos = {
      lat: num(a.lat),
      lon: num(a.lon),
      heading: moving ? num(a.track) : null,
      route: route && typeof route === "object" ? route : null,
      trail: info.trail || null,
    }
  }
  const footer = []
  if (source) footer.push(`数据来源：${source}`)
  if (photo?.url) footer.push(`照片：${photo.photographer ? photo.photographer + " / " : ""}${photo.credit || "Planespotters.net"}`)
  if (footer.length) embed.setFooter({ text: footer.join(" • ") })
  if (photo?.link && /^https:\/\//.test(photo.link)) embed.setURL(photo.link)
  return embed
}

module.exports = {
  withDeadline,
  parseFlightInput,
  resolveCallsigns,
  fetchAircraft,
  classify,
  altitudeFt,
  reverseCountry,
  fetchRoute,
  fetchPhoto,
  mapFiles,
  headingDelta,
  routeProgress,
  cardinal,
  buildMapUrl,
  destinationPoint,
  distanceKm,
  buildFlightEmbed,
  PHASES,
  STALE_POSITION_SEC,
}
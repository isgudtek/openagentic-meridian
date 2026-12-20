/**
 * hotel-data.js: pluggable inventory/rates backend for agentic hotel sites.
 *
 * A hotel site is static (GitHub Pages), but the data it quotes from may live
 * wherever the hotel already keeps it — bundled JSON, a published Google Sheet
 * exported as JSON, a PMS/channel API, a small CMS. DataSource is the seam:
 *
 *   { type: "static", path: "./data/" }           → fetch relative JSON (default)
 *   { type: "http",  base_url: "https://…" }      → fetch an absolute or relative API root
 *
 * Both implement the same interface, so swapping the backend is a hotel.json edit,
 * not a code change. Availability is deterministic from a seed of (room, dates)
 * so demos are reproducible without a real calendar service.
 */

/** Fetch JSON with a clear error. */
async function fetchJSON(url) {
  let res;
  try { res = await fetch(url, { credentials: "omit", cache: "no-store" }); }
  catch (e) { throw new Error(`Could not reach ${url}: ${e.message || "network error"}`); }
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.json();
}

/** Resolve a path against the hotel page (works for ./data/ and absolute APIs). */
function resolveRoot(base) {
  try { return new URL(base, location.href).href.replace(/\/?$/, "/"); }
  catch { return base.replace(/\/?$/, "/"); }
}

export class StaticDataSource {
  constructor(cfg = {}) { this.type = "static"; this.root = resolveRoot(cfg.path || "./data/"); }
  getRooms() { return fetchJSON(`${this.root}rooms.json`); }
  getRates() { return fetchJSON(`${this.root}rates.json`); }
}

export class HttpDataSource {
  constructor(cfg = {}) { this.type = "http"; this.root = resolveRoot(cfg.base_url || "./"); }
  getRooms() { return fetchJSON(`${this.root}rooms.json`); }
  getRates() { return fetchJSON(`${this.root}rates.json`); }
}

/** Build the data source described by a hotel.json `data_source` block. */
export function createDataSource(cfg = {}) {
  return cfg.type === "http" ? new HttpDataSource(cfg) : new StaticDataSource(cfg);
}

/** Stable 32-bit hash (FNV-1a) for deterministic availability seeds. */
export function hashSeed(text) {
  let h = 2166136261;
  const s = String(text);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** Nights between two YYYY-MM-DD dates (inclusive of neither endpoint). */
export function nightsBetween(checkIn, checkOut) {
  const a = Date.parse(checkIn), b = Date.parse(checkOut);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  return Math.round((b - a) / 86400000);
}

/**
 * Deterministic availability. A room may declare `blocked_dates: ["YYYY-MM-DD", …]`
 * (or a rates.json `blocked` list) for hard sell-outs; otherwise the stay is available
 * so demos never randomly reject a quote.
 */
export function isAvailable(roomType, checkIn, checkOut, blocked = []) {
  const nights = nightsBetween(checkIn, checkOut);
  if (nights <= 0) return false;
  const start = Date.parse(checkIn);
  const block = new Set(Array.isArray(blocked) ? blocked : []);
  for (let i = 0; i < nights; i++) {
    const day = new Date(start + i * 86400000).toISOString().slice(0, 10);
    if (block.has(day)) return false;
  }
  // Soft deterministic sell-out: ~5% of room×day cells, so some dates look real
  // without breaking the default demo range.
  for (let i = 0; i < nights; i++) {
    const day = new Date(start + i * 86400000).toISOString().slice(0, 10);
    if (hashSeed(`${roomType}|${day}`) % 100 < 5) return false;
  }
  return true;
}

/** Seasonal multiplier from rates.json seasonal bands (MM-DD ranges, may wrap year-end). */
export function seasonalMult(rates, dateStr) {
  const mmdd = dateStr.slice(5);
  for (const band of rates?.seasonal || []) {
    const from = band.from, to = band.to;
    const inBand = from <= to ? (mmdd >= from && mmdd <= to) : (mmdd >= from || mmdd <= to);
    if (inBand) return band.mult ?? 1;
  }
  return 1;
}

/**
 * Price a stay. Pure and deterministic given (room, rates, dates).
 * Returns { ok, nightly_rate, total, list_total, taxes, nights, reason? }.
 */
export function quoteStay({ room, rates, checkIn, checkOut, guests = 2 }) {
  const nights = nightsBetween(checkIn, checkOut);
  if (nights <= 0) return { ok: false, reason: "Check-out must be after check-in." };
  if ((room.capacity ?? 4) < guests) return { ok: false, reason: `${room.label} sleeps ${room.capacity}; ${guests} guests requested.` };
  const blocked = [...(room.blocked_dates || []), ...(rates?.blocked || [])];
  if (!isAvailable(room.type, checkIn, checkOut, blocked)) return { ok: false, reason: `${room.label} is not available for those dates.` };
  const mult = seasonalMult(rates, checkIn);
  const nightly = Math.round(room.base_rate * mult);
  const subtotal = nightly * nights;
  const taxes = Math.round(subtotal * (rates.taxes_pct ?? 0.12));
  return {
    ok: true,
    nights,
    nightly_rate: nightly,
    list_total: subtotal + taxes,
    taxes,
    currency: rates.currency || "USD",
    seasonal_mult: mult,
  };
}

/** Never quote below the hotel's discount floor. */
export function floorTotal(listTotal, maxDiscount) {
  return Math.ceil(listTotal * (1 - (maxDiscount ?? 0.1)));
}

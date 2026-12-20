/**
 * hotel-logic.js: pure policy and parsing for agentic hotel sites.
 * No DOM, no fetch — unit-testable in Node. The model proposes; these functions decide.
 */
import { quoteStay, floorTotal, nightsBetween, isAvailable } from "./hotel-data.js";

export const MAX_ROUNDS = 3;
export const ROOM_TYPES = ["standard", "double", "suite", "family"];
export const AMENITY_TAGS = ["wifi", "pool", "spa", "gym", "restaurant", "parking", "shuttle", "pet-friendly", "kitchen", "balcony"];

/** Mutable hotel profile; configureHotel(hotel.json) fills it. */
export const HOTEL = {
  id: "hotel", id_prefix: "HT", name: "Hotel", max_discount: 0.1, taxes_pct: 0.12,
};
export function configureHotel(cfg = {}) {
  Object.assign(HOTEL, {
    id: cfg.id || HOTEL.id,
    id_prefix: cfg.id_prefix || HOTEL.id_prefix,
    name: cfg.name || HOTEL.name,
    max_discount: Number.isFinite(cfg.max_discount) ? cfg.max_discount : HOTEL.max_discount,
  });
  return HOTEL;
}

/** Parse a free-text trip request into an RFQ (fallback when the model output is bad). */
export function parseTrip(text) {
  const t = String(text || "");
  const lower = t.toLowerCase();
  const dates = [...t.matchAll(/(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]);
  // City: "in/to/at Portland", "Portland trip", or first Capitalized word that isn't a date/guest token.
  let city = (t.match(/\b(?:in|to|at|near)\s+([A-Z][a-zA-Z][a-zA-Z\s]{1,30}?)(?:\s*,|\s+for\b|\s+from\b|\s+until\b|\s+\d{4}-|$)/) || [])[1]
    || (t.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:trip|stay|hotel|visit|booking)\b/) || [])[1]
    || null;
  if (city) city = city.trim().replace(/\s+/g, " ");
  const guests = Number((t.match(/(\d+)\s*(?:guests?|people|adults?|persons?)/i) || [])[1] || 2);
  const budget = t.match(/\$\s?(\d[\d,]*(?:\.\d+)?)/) || t.match(/budget[^\d]{0,12}(\d[\d,]*)/i);
  const roomType = ROOM_TYPES.find((r) => lower.includes(r)) || null;
  const prefs = AMENITY_TAGS.filter((a) => lower.includes(a) || lower.includes(a.replace("-", " ")));
  const cleaned = t
    .replace(/\d{4}-\d{2}-\d{2}/g, " ")
    .replace(/\d+\s*(?:guests?|people|adults?)/ig, " ")
    .replace(/\$\s?[\d,]+/g, " ")
    .replace(/\b(?:budget|trip|stay|hotel|visit|book(?:ing)?|please|from|to|in|at|near|for|and)\b/gi, " ")
    .replace(/\s+/g, " ").trim();
  return {
    city: city || (cleaned ? cleaned.slice(0, 40) : "anywhere"),
    check_in: dates[0] || null,
    check_out: dates[1] || null,
    guests: Number.isFinite(guests) && guests > 0 ? guests : 2,
    room_type: roomType,
    max_budget: budget ? Number(budget[1].replace(/,/g, "")) : null,
    currency: "USD",
    prefs,
  };
}

/** Repair/validate the model's RFQ against the schema shape. */
export function normalizeRfq(out, input) {
  const fallback = parseTrip(input?.request || input || "");
  const rfq = out && typeof out === "object" ? out : {};
  return {
    city: typeof rfq.city === "string" && rfq.city.trim() ? rfq.city.trim().slice(0, 80) : fallback.city,
    check_in: typeof rfq.check_in === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rfq.check_in) ? rfq.check_in : fallback.check_in,
    check_out: typeof rfq.check_out === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rfq.check_out) ? rfq.check_out : fallback.check_out,
    guests: Number.isFinite(Number(rfq.guests)) && Number(rfq.guests) > 0 ? Math.min(12, Math.round(Number(rfq.guests))) : fallback.guests,
    room_type: ROOM_TYPES.includes(rfq.room_type) ? rfq.room_type : fallback.room_type,
    max_budget: Number.isFinite(Number(rfq.max_budget)) && Number(rfq.max_budget) > 0 ? Number(rfq.max_budget) : fallback.max_budget,
    currency: "USD",
    prefs: Array.isArray(rfq.prefs) ? rfq.prefs.filter((p) => typeof p === "string").slice(0, 8) : fallback.prefs,
  };
}

/** Deterministic intake when no model runs. */
export function intakeDeterministic({ request }) {
  return normalizeRfq(null, { request });
}

/**
 * Build a full stay quote from hotel data. Shared by concierge (model path)
 * and as the safety net when the model's answer fails validation.
 */
export function buildQuote(rfq, { rooms, rates, hotelName }) {
  if (!rfq?.check_in || !rfq?.check_out) return { status: "rejected", reason: "Dates are required (check-in and check-out)." };
  const wanted = rfq.room_type;
  const all = rooms.rooms || [];
  // Prefer the requested type, then any room that fits, largest capacity first.
  const ordered = [
    ...all.filter((r) => wanted && r.type === wanted),
    ...all.filter((r) => !wanted || r.type !== wanted),
  ].sort((a, b) => (wanted && a.type === wanted ? -1 : 0) - (wanted && b.type === wanted ? -1 : 0) || (b.capacity ?? 0) - (a.capacity ?? 0));
  for (const room of ordered) {
    const q = quoteStay({ room, rates, checkIn: rfq.check_in, checkOut: rfq.check_out, guests: rfq.guests || 2 });
    if (!q.ok) continue;
    const total = q.list_total;
    const floor = floorTotal(total, HOTEL.max_discount);
    return {
      status: "quoted",
      hotel: hotelName || HOTEL.name,
      room_type: room.type,
      room_label: room.label,
      check_in: rfq.check_in,
      check_out: rfq.check_out,
      nights: q.nights,
      nightly_rate: q.nightly_rate,
      total,
      floor,
      currency: q.currency,
      seasonal_mult: q.seasonal_mult,
      capacity: room.capacity,
      beds: room.beds || "",
      floor_plan: room.floor_plan || room.type,
      amenities_matched: (room.amenities || []).filter((a) => (rfq.prefs || []).includes(a)),
      message: `${room.label} available · ${q.nights} night${q.nights > 1 ? "s" : ""}${q.seasonal_mult !== 1 ? ` · seasonal ×${q.seasonal_mult}` : ""}.`,
    };
  }
  return { status: "rejected", reason: `No available room for ${rfq.guests} guest(s) on those dates.` };
}

/** Hotel-side negotiation: never go below the discount floor, never above the current quote. */
export function enforceHotelPolicy(out, { counter, floor, current, round }) {
  const cur = Number(current);
  const fl = Number(floor);
  const cnt = Number(counter);
  const maxRound = MAX_ROUNDS;
  if (!Number.isFinite(cur)) return { action: "accept", price: 0, message: "No open quote.", policy: "no quote" };
  const action = ["accept", "counter", "final"].includes(out?.action) ? out.action : "counter";
  let price = Number(out?.price);
  if (!Number.isFinite(price)) price = cur;
  if (action === "accept" || (Number.isFinite(cnt) && price <= cnt + 0.01)) {
    return { action: "accept", price: Math.min(price, cur), message: String(out?.message || "Accepted.").slice(0, 300), policy: null };
  }
  const floorOk = Number.isFinite(fl) ? fl : 0;
  if (round >= maxRound || price <= floorOk + 0.01) {
    const finalPrice = Math.max(floorOk, Math.min(price, cur));
    return { action: "final", price: finalPrice, message: String(out?.message || `Final offer: $${finalPrice}.`).slice(0, 300), policy: round >= maxRound ? "max rounds reached" : "at discount floor" };
  }
  const clamped = Math.max(floorOk, Math.min(price, cur));
  const policy = clamped < floorOk ? `clamped to floor $${floorOk}` : clamped > cur ? `clamped to current $${cur}` : null;
  return { action: "counter", price: clamped, message: String(out?.message || `Counter: $${clamped}.`).slice(0, 300), policy };
}

/** Deterministic negotiation when no model runs. */
export function estimatorDeterministic({ mode, quote, counter_price, floor_price, round }) {
  if (mode === "quote") {
    return { action: "accept", price: quote?.price ?? 0, message: "Quoted at list." };
  }
  return enforceHotelPolicy(
    { action: "counter", price: Math.round(((counter_price + (floor_price || 0)) / 2) || (quote?.price ?? 0)), message: "Counter-offer." },
    { counter: counter_price, floor: floor_price, current: quote?.price ?? 0, round: round ?? 1 },
  );
}

/** Normalize the model's negotiation answer. */
export function normalizeNegotiation(out) {
  const action = ["accept", "counter", "final"].includes(out?.action) ? out.action : "counter";
  return {
    action,
    price: Number.isFinite(Number(out?.price)) ? Number(out.price) : null,
    message: String(out?.message || "").slice(0, 300),
  };
}

/** Discovery fallback: keep hotels that match city/room prefs (≤4). */
export function discoveryDeterministic({ rfq, hotels }) {
  const list = Array.isArray(hotels) ? hotels : [];
  const city = String(rfq?.city || "").toLowerCase();
  const scored = list.map((h) => {
    let score = 0;
    if (city && String(h.city || h.name || "").toLowerCase().includes(city)) score += 2;
    if (rfq?.room_type && (h.room_types || []).includes(rfq.room_type)) score += 1;
    for (const p of rfq?.prefs || []) if ((h.amenities || []).includes(p)) score += 1;
    return { url: h.url, score };
  }).sort((a, b) => b.score - a.score);
  const shortlist = scored.filter((s) => s.score > 0).slice(0, 4).map((s) => s.url);
  return { shortlist: shortlist.length ? shortlist : list.slice(0, 4).map((h) => h.url), reason: "Matched city, room type and amenities from the directory." };
}

export function normalizeShortlist(out, input) {
  const known = new Set((input?.hotels || []).map((h) => h.url));
  const raw = Array.isArray(out?.shortlist) ? out.shortlist : [];
  const shortlist = [...new Set(raw.filter((u) => typeof u === "string" && known.has(u)))].slice(0, 4);
  if (shortlist.length) return { shortlist, reason: String(out?.reason || "Shortlisted.").slice(0, 300) };
  return discoveryDeterministic(input);
}

/** Rank quotes for "Let the agent pick": within budget → lowest total → highest rating. */
export function rankQuotes(quotes, budget) {
  return [...quotes].sort((a, b) => {
    const ab = budget != null && a.total <= budget ? 0 : 1;
    const bb = budget != null && b.total <= budget ? 0 : 1;
    if (ab !== bb) return ab - bb;
    if (a.total !== b.total) return a.total - b.total;
    return (b.guest_rating ?? 0) - (a.guest_rating ?? 0);
  });
}

export function quoteBadges(q, all, budget) {
  const badges = [];
  if (budget != null) {
    if (q.total <= budget) badges.push({ text: "Within budget", cls: "ok" });
    else badges.push({ text: `Over budget by $${Math.round(q.total - budget)}`, cls: "bad" });
  }
  const min = Math.min(...all.map((x) => x.total));
  const max = Math.max(...all.map((x) => x.total));
  if (all.length > 1 && q.total === min) badges.push({ text: "Lowest total", cls: "ok" });
  if (all.length > 1 && q.nights === Math.min(...all.map((x) => x.nights))) badges.push({ text: "Shortest stay", cls: "" });
  if (q.guest_rating >= 9) badges.push({ text: `★ ${q.guest_rating}`, cls: "ok" });
  if (all.length > 1 && q.total === max) badges.push({ text: "Priciest", cls: "bad" });
  return badges;
}

/** Buyer-side negotiation policy: never book above budget. */
export function enforceBuyerPolicy(out, { price, budget, final, round }) {
  const p = Number(price);
  const b = budget == null ? null : Number(budget);
  const action = ["accept", "counter", "walk_away"].includes(out?.action) ? out.action : "counter";
  if (!Number.isFinite(p)) return { action: "walk_away", counter_price: null, message: "No quote to negotiate.", policy: "no quote" };
  if (b == null) {
    if (action === "counter" && Number.isFinite(Number(out.counter_price)) && Number(out.counter_price) < p) {
      return { action: "counter", counter_price: Number(out.counter_price), message: String(out.message || "").slice(0, 300), policy: null };
    }
    return { action: "accept", counter_price: null, message: String(out.message || "Accept.").slice(0, 300), policy: null };
  }
  if (p <= b) return { action: "accept", counter_price: null, message: String(out.message || "Within budget — accept.").slice(0, 300), policy: null };
  if (action === "walk_away" || (final && p > b) || round > MAX_ROUNDS) {
    return { action: "walk_away", counter_price: null, message: String(out.message || "Above budget — walking away.").slice(0, 300), policy: p > b ? "over budget" : "max rounds" };
  }
  let counter = Number(out.counter_price);
  if (!Number.isFinite(counter)) counter = Math.round(b * 0.92);
  const lo = Math.round(p * 0.6);
  const hi = Math.min(b, p - 1);
  const clamped = Math.max(lo, Math.min(counter, hi));
  const policy = clamped !== Number(out.counter_price) ? `clamped counter to $${clamped}` : null;
  return { action: "counter", counter_price: clamped, message: String(out.message || `Counter: $${clamped}.`).slice(0, 300), policy };
}

export function negotiatorDeterministic({ rfq, quote, round }) {
  const budget = rfq?.max_budget;
  const price = quote?.total ?? 0;
  if (budget != null && price <= budget) return { action: "accept", counter_price: null, message: "Within budget." };
  if (budget == null) return { action: "accept", counter_price: null, message: "No budget cap." };
  if (round > MAX_ROUNDS) return { action: "walk_away", counter_price: null, message: "Max rounds." };
  return enforceBuyerPolicy(
    { action: "counter", counter_price: Math.round((budget + price) / 2), message: "Counter-offer." },
    { price, budget, final: quote?.final, round },
  );
}

export const money = (v) => `$${Math.round(Number(v) || 0).toLocaleString("en-US")}`;

/** Re-export for callers that only import hotel-logic. */
export { quoteStay, floorTotal, nightsBetween, isAvailable };

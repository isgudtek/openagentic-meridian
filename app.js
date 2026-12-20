/**
 * Meridian Court Hotel — plug-in hotel page carried by the openagentifier overlay.
 *
 * Contract split (CONTRACTS.md): this file owns the DOMAIN — inventory, the six hotel
 * tools, the concierge/rate_manager/reservations agents, the board and the quote flow.
 * The overlay (oaw-overlay.js) owns the RUNTIME — one AgentRuntime, OAW postMessage RPC,
 * window.OpenAgenticWeb, approvals/consent and the floating visitor panel. Wiring happens
 * through globalThis.__oawHost, registered below BEFORE the overlay module loads.
 */
import { OawError, uid } from "./shared/oaw-core.js";
import { h, $, money } from "./shared/oaw-ui.js";
import { createDataSource, quoteStay, nightsBetween } from "./shared/hotel-data.js";
import { configureHotel, normalizeRfq, buildQuote, enforceHotelPolicy, estimatorDeterministic, MAX_ROUNDS } from "./shared/hotel-logic.js";
import { renderFloorPlan, planFor } from "./shared/floorplan.js";

const BUILD = document.querySelector('meta[name="oaw-build"]')?.content || "dev";
const embedded = window.parent !== window || new URLSearchParams(location.search).has("embedded");
document.body.classList.toggle("embedded", embedded);
const host = (u) => { try { return new URL(u).host; } catch { return u; } };

/* ------------------------------------------------------------ hotel + data */

const hotel = await (await fetch("./hotel.json", { cache: "no-store" })).json();
configureHotel(hotel);
document.title = `${hotel.name} — ${hotel.tagline}`;
const theme = hotel.theme || {};
for (const key of ["primary", "accent", "bg"]) if (theme[key]) document.documentElement.style.setProperty(`--${key}`, theme[key]);
const manifest = await (await fetch("./agent-manifest.json", { cache: "no-store" })).json();
const network = await (await fetch(`./${manifest.networks[0].hocon}`, { cache: "no-store" })).json();
const dataSource = createDataSource(hotel.data_source);
const inventory = await dataSource.getRooms(); // { rooms: [...], floor_plans: {...} }
const rates = await dataSource.getRates();
const rooms = inventory.rooms;
const floorPlans = inventory.floor_plans;

/* ----------------------------------------------------------- page chrome */

$("#hotelName").textContent = hotel.name;
$("#hotelTag").textContent = hotel.tagline;
$("#hotelWhere").textContent = `${hotel.address} · ${hotel.neighborhood}, ${hotel.city}`;
$("#dsource").textContent = `Inventory: ${hotel.data_source.type} source (${hotel.data_source.path || hotel.data_source.base_url})`;
const fullStars = Math.round(hotel.star_rating);
$("#rating").append(
  h("span", { class: "stars", "aria-label": `${hotel.star_rating} star hotel`, text: "★".repeat(fullStars) + "☆".repeat(5 - fullStars) }),
  h("span", { class: "guest", text: `${hotel.guest_rating}/10 guest rating` }),
  h("span", { class: "reviews", text: `${hotel.review_count} reviews` }));
$("#amenities").replaceChildren(...hotel.amenities.map((a) => h("span", { class: "chip", text: a })));
$("#photos").replaceChildren(...(hotel.photos || []).map((src, i) => h("img", { src, alt: `${hotel.name} photo ${i + 1}`, loading: "lazy" })));

/* ----------------------------------------------------------- board store */

class BoardStore {
  constructor(key) { this.key = key; }
  load() { try { const v = JSON.parse(localStorage.getItem(this.key) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } }
  save(next) { localStorage.setItem(this.key, JSON.stringify(next)); }
}
const COLUMNS = ["Incoming RFQ", "Room Held", "Booked"];
const store = new BoardStore(hotel.board_key);
let cards = store.load();
const quotes = new Map(); // quote_id -> session quote (floor and history never leave this map)

/* ------------------------------------------------------------ UI helpers */

/** Set by the overlay right after it builds its runtime (host seam). */
let runtime = null;

function drawBoard() {
  for (const col of COLUMNS) {
    const list = $(`[data-col="${col}"] .cards`);
    const items = cards.filter((c) => c.status === col);
    $(`[data-col="${col}"] .count`).textContent = String(items.length);
    list.replaceChildren(...items.map((c) => h("li", { class: "bcard" },
      h("p", { class: "btitle", text: c.title }),
      h("p", { class: "bmeta", text: `${c.dates} · ${c.nights} night${c.nights > 1 ? "s" : ""} · ${money(c.price)}` }),
      h("p", { class: "bmeta", text: c.guest }),
      c.order_id ? h("p", { class: "bmeta", text: `Booking ${c.order_id}` }) : null,
      col === "Room Held" ? h("button", { class: "oaw-btn small", type: "button", text: "Confirm booking", onclick: () => act(() => runReservations(c.quote_id, "confirm")) }) : null)));
  }
}

function drawQuote(q) {
  const box = $("#quote");
  if (!q) { box.replaceChildren(h("p", { class: "oaw-muted", text: "Ask the concierge for rates. Logged quotes land on the board as Incoming RFQ." })); return; }
  const card = cards.find((c) => c.quote_id === q.quote_id);
  const booked = q.status === "confirmed" || card?.status === "Booked";
  const held = q.status === "held" || card?.status === "Room Held";
  box.replaceChildren(...[
    h("div", { class: "qhead" },
      h("div", {},
        h("p", { class: "qkicker", text: booked ? "Booking confirmed" : held ? "Room held" : ["accepted", "final"].includes(q.status) ? "Price agreed" : "Stay quote" }),
        h("p", { class: "qprice", text: money(q.price, q.currency) }),
        q.price !== q.list ? h("p", { class: "oaw-muted small", text: `List total ${money(q.list, q.currency)} · floor ${money(q.floor, q.currency)}` }) : null),
      h("dl", { class: "qkv" }, ...[
        ["Room", `${q.room_label} (${q.room_type})`], ["Stay", `${q.check_in} → ${q.check_out} · ${q.nights} night${q.nights > 1 ? "s" : ""}`],
        ["Rate", `${money(q.nightly_rate, q.currency)}/night + taxes`], ["Quote id", q.quote_id],
      ].flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { text: v })]))),
    q.message ? h("p", { class: "qmsg", text: q.message }) : null,
    q.history.length > 1 ? h("ol", { class: "qhist" }, ...q.history.map((x) => h("li", { class: x.by, text: `${x.by === "guest" ? "Guest" : "Hotel"}: ${money(x.price, q.currency)}${x.note ? ` · ${x.note}` : ""}` }))) : null,
    h("div", { class: "oaw-row" },
      !held && !booked ? h("button", { class: "oaw-btn", type: "button", text: "Hold this room", onclick: () => act(() => runReservations(q.quote_id, "hold")) }) : null,
      !booked ? h("button", { class: "oaw-btn primary", type: "button", text: `Confirm booking at ${money(q.price, q.currency)}`, onclick: () => act(() => runReservations(q.quote_id, "confirm")) }) : null,
      booked ? h("span", { class: "oaw-badge", text: `booked${card?.order_id ? ` · ${card.order_id}` : ""}` }) : null),
  ].filter(Boolean));
  showPlan(q.room_type);
}

function showPlan(type) {
  const room = rooms.find((r) => r.type === type) || rooms[0];
  if (!room) return;
  renderFloorPlan($("#floorplan"), planFor(floorPlans, room.floor_plan), { title: `${room.label} floor plan`, roomLabel: room.label });
  $("#planMeta").replaceChildren(
    h("strong", { text: room.label }),
    h("span", { class: "oaw-muted", text: ` · ${room.beds} · sleeps ${room.capacity} · from ${money(room.base_rate, rates.currency)}/night` }),
    h("span", { class: "amen", text: (room.amenities || []).join(" · ") }));
  for (const btn of document.querySelectorAll("#roomChips .chip")) btn.classList.toggle("on", btn.dataset.type === room.type);
}

async function act(fn) {
  if (!runtime) return; // panel still booting
  try {
    const r = await fn();
    if (r?.status === "failed") runtime.emit({ type: "error", text: r.error });
  } catch (e) { runtime.emit({ type: "error", text: e.message }); }
}

/* ------------------------------------------------------- agents + tools */

const needQuote = (id) => {
  const q = quotes.get(id);
  if (!q) throw new OawError("NO_QUOTE", `Unknown quote ${id}. Quotes live for this browser session.`);
  return q;
};
const publicQuote = (q) => ({
  status: "quoted", quote_id: q.quote_id, hotel: hotel.name, room_type: q.room_type, room_label: q.room_label,
  check_in: q.check_in, check_out: q.check_out, nights: q.nights, nightly_rate: q.nightly_rate,
  total: q.price, list_total: q.list, floor: q.floor, currency: q.currency,
  guest_rating: hotel.guest_rating, star_rating: hotel.star_rating, floor_plan: q.floor_plan,
  amenities_matched: q.amenities_matched, message: q.message, round: q.rounds, max_rounds: MAX_ROUNDS,
  held: q.status === "held", booked: q.status === "confirmed",
});

function ensureCard(q) {
  let card = cards.find((c) => c.quote_id === q.quote_id);
  if (!card) {
    card = {
      id: uid("card"), quote_id: q.quote_id, title: q.room_label, dates: `${q.check_in} → ${q.check_out}`,
      nights: q.nights, price: q.price, guest: q.buyer === location.origin ? "Walk-in guest" : `Guest agent: ${host(q.buyer)}`,
      status: "Incoming RFQ", created: new Date().toISOString(),
    };
    cards.push(card);
  }
  return card;
}

/** Price an RFQ through the concierge. log:false = comparison quote, never touches the board. */
async function makeQuote({ rfq, request, log }, ctx = {}) {
  const parsed = normalizeRfq(rfq ?? null, { request: String(request || "") });
  const out = await runtime.runAgent("concierge", { rfq: parsed }, {
    from: ctx.remote ? `${ctx.callerAgent || "peer"}@${host(ctx.origin)}` : "user",
  });
  if (out.status !== "quoted") return { status: "rejected", hotel: hotel.name, message: out.message || "No room fits those dates and that party size." };
  const q = {
    quote_id: uid(`${hotel.id_prefix}Q`), rfq: parsed, room_type: out.room_type, room_label: out.room_label,
    check_in: out.check_in, check_out: out.check_out, nights: out.nights, nightly_rate: out.nightly_rate,
    list: out.total, price: out.total, floor: out.floor, currency: out.currency || "USD", floor_plan: out.floor_plan,
    amenities_matched: out.amenities_matched || [], message: out.message, status: "open", rounds: 0,
    history: [{ by: "hotel", price: out.total, note: "list total" }], buyer: ctx.origin || location.origin, created: Date.now(),
  };
  quotes.set(q.quote_id, q);
  if (log !== false) { ensureCard(q); store.save(cards); drawBoard(); }
  drawQuote(q);
  return publicQuote(q);
}

const agentImpl = {
  concierge: {
    prompt: (input) => `RFQ for ${hotel.name}:\n${JSON.stringify(input.rfq, null, 1)}`,
    deterministic: (input) => {
      const built = buildQuote(input.rfq, { rooms: inventory, rates, hotelName: hotel.name });
      return built.status === "rejected" ? { status: "rejected", message: built.reason } : built;
    },
    normalize: (out, input) => {
      const built = buildQuote(input.rfq, { rooms: inventory, rates, hotelName: hotel.name });
      if (built.status === "rejected") return { status: "rejected", message: built.reason };
      // The site's pricing code decides the numbers; the model only writes the message.
      const message = typeof out?.message === "string" && out.message.trim() ? out.message.slice(0, 400) : built.message;
      return { ...built, message };
    },
  },
  rate_manager: {
    prompt: (input) => JSON.stringify(input, null, 1),
    deterministic: (input) => estimatorDeterministic({
      mode: input.mode === "quote" ? "quote" : "negotiate", quote: { price: input.quote?.price ?? 0 },
      counter_price: input.counter_price, floor_price: input.floor_price, round: input.round,
    }),
    normalize: (out, input) => {
      const asked = ["accept", "counter", "final"].includes(out?.action) ? out.action : "counter";
      let price = Number(out?.price);
      if (!Number.isFinite(price) || price <= 0) {
        price = asked === "accept" ? Number(input.quote?.price) || 0
          : Math.round(((Number(input.counter_price) || 0) + (Number(input.floor_price) || 0)) / 2);
      }
      let action = asked;
      let message = String(out?.message || "").slice(0, 300);
      const floor = Number(input.floor_price) || 0;
      if (price < floor) { // the model may never accept below the 10% discount floor
        price = floor;
        if (action === "accept") action = "counter";
        message = `We can't go below ${floor} — that is our best rate.`;
      }
      return { action, price, message };
    },
  },
  reservations: {
    ruleBased: true,
    async run({ quote_id, action, price }) {
      const r = await runtime.callTool(action === "confirm" ? "confirm_booking" : "hold_room",
        action === "confirm" ? { quote_id, price } : { quote_id }, { origin: location.origin });
      if (r.status !== "succeeded") throw new OawError(r.code || "FAILED", r.error || `Could not ${action} this stay.`);
      return r.result;
    },
  },
};

const tools = {
  get_hotel_state: {
    effect: "read", rpc: true, title: "Hotel profile, rooms and amenities",
    input_schema: { type: "object", properties: {} },
    handler: () => ({
      hotel: { id: hotel.id, name: hotel.name, tagline: hotel.tagline, star_rating: hotel.star_rating, guest_rating: hotel.guest_rating, review_count: hotel.review_count, city: hotel.city, address: hotel.address, neighborhood: hotel.neighborhood, amenities: hotel.amenities, photos: hotel.photos, max_discount: hotel.max_discount, data_source: hotel.data_source },
      rooms: rooms.map((r) => ({ type: r.type, label: r.label, capacity: r.capacity, beds: r.beds, base_rate: r.base_rate, amenities: r.amenities, floor_plan: r.floor_plan })),
      rates: { currency: rates.currency, taxes_pct: rates.taxes_pct, seasonal: rates.seasonal },
      floor_plans: floorPlans,
    }),
  },
  search_availability: {
    effect: "read", rpc: true, title: "Search availability",
    input_schema: { type: "object", required: ["check_in", "check_out"], properties: { check_in: { type: "string" }, check_out: { type: "string" }, guests: { type: "integer", minimum: 1 }, room_type: { type: "string" } } },
    handler({ check_in, check_out, guests = 2, room_type }) {
      const nights = nightsBetween(check_in, check_out);
      if (nights <= 0) return { status: "rejected", reason: "Check-out must be after check-in.", available: [] };
      const available = rooms.filter((r) => !room_type || r.type === room_type)
        .map((r) => ({ room: r, q: quoteStay({ room: r, rates, checkIn: check_in, checkOut: check_out, guests }) })).filter((x) => x.q.ok)
        .map((x) => ({ room_type: x.room.type, label: x.room.label, capacity: x.room.capacity, beds: x.room.beds, nightly_rate: x.q.nightly_rate, total: x.q.list_total, taxes: x.q.taxes, currency: x.q.currency, seasonal_mult: x.q.seasonal_mult, floor_plan: x.room.floor_plan, amenities: x.room.amenities }));
      return { check_in, check_out, nights, guests, count: available.length, available };
    },
  },
  quote_stay: {
    effect: "read", rpc: true, title: "Quote a stay",
    input_schema: { type: "object", required: ["rfq"], properties: { rfq: { type: "object" }, log: { type: "boolean", description: "false = comparison quote; never writes the board" }, caller_agent: { type: "string" } } },
    handler: ({ rfq, log, caller_agent }, ctx) => makeQuote({ rfq, log: log !== false }, { ...ctx, callerAgent: caller_agent }),
  },
  negotiate_rate: {
    effect: "read", rpc: true, title: "Counter-offer on a quote",
    input_schema: { type: "object", required: ["quote_id", "counter_price"], properties: { quote_id: { type: "string" }, counter_price: { type: "number", minimum: 1 }, message: { type: "string" } } },
    async handler({ quote_id, counter_price, message }, ctx) {
      const q = needQuote(quote_id);
      if (q.status === "confirmed") return { ...publicQuote(q), accepted: true, final: true };
      const counter = Math.round(Number(counter_price));
      q.rounds++;
      q.history.push({ by: "guest", price: counter, note: message ? String(message).slice(0, 80) : "" });
      runtime.emit({ type: "negotiation", text: `Round ${q.rounds}/${MAX_ROUNDS}: guest offers ${money(counter, q.currency)} against ${money(q.price, q.currency)}` });
      const out = await runtime.runAgent("rate_manager", {
        mode: "negotiate", quote: { price: q.price, list_price: q.list }, counter_price: counter,
        floor_price: q.floor, round: q.rounds, max_rounds: MAX_ROUNDS, buyer_message: message || "",
      }, { from: ctx.remote ? `negotiator_agent@${host(ctx.origin)}` : "user" });
      const r = enforceHotelPolicy(out, { counter, floor: q.floor, current: q.price, round: q.rounds });
      if (r.policy) runtime.emit({ type: "note", agent: "rate_manager", text: `Hotel policy: ${r.policy}` });
      q.price = r.price;
      q.status = r.action === "accept" ? "accepted" : r.action === "final" ? "final" : q.status;
      q.message = r.message;
      q.history.push({ by: "hotel", price: q.price, note: r.action === "accept" ? "accepted" : r.action === "final" ? "final offer" : "counter" });
      const card = cards.find((c) => c.quote_id === q.quote_id);
      if (card) { card.price = q.price; store.save(cards); drawBoard(); }
      runtime.emit({ type: "negotiation", text: r.action === "accept" ? `Hotel accepts ${money(q.price, q.currency)}` : `Hotel counters ${money(q.price, q.currency)}${r.action === "final" ? " (final offer)" : ""}` });
      drawQuote(q);
      return { ...publicQuote(q), accepted: r.action === "accept", final: r.action === "final", action: r.action };
    },
  },
  hold_room: {
    effect: "write", rpc: true, title: "Hold this room",
    input_schema: { type: "object", required: ["quote_id"], properties: { quote_id: { type: "string" } } },
    precheck({ quote_id }) {
      const q = needQuote(quote_id);
      if (q.status === "confirmed" || cards.find((c) => c.quote_id === quote_id)?.status === "Booked") {
        throw new OawError("ALREADY_BOOKED", "This stay is already booked.");
      }
    },
    describe({ quote_id }) {
      const q = quotes.get(quote_id);
      return { price: q?.price, summary: "Move this quote to Room Held on the reservation board.", lines: q ? [["Room", q.room_label], ["Stay", `${q.check_in} → ${q.check_out}`], ["Total", money(q.price, q.currency)]] : [] };
    },
    handler({ quote_id }) {
      const q = needQuote(quote_id);
      const card = ensureCard(q);
      card.status = "Room Held";
      card.price = q.price;
      q.status = "held";
      store.save(cards);
      drawBoard();
      drawQuote(q);
      return { quote_id, card_id: card.id, column: card.status, price: q.price };
    },
  },
  confirm_booking: {
    effect: "irreversible", rpc: true, title: "Confirm this booking",
    input_schema: { type: "object", required: ["quote_id", "price"], properties: { quote_id: { type: "string" }, price: { type: "number" }, guest_ref: { type: "string" } } },
    precheck({ quote_id, price }) {
      const q = needQuote(quote_id);
      if (q.status === "confirmed") throw new OawError("ALREADY_BOOKED", "This stay is already booked.");
      if (Math.abs(Number(price) - q.price) > 0.5) throw new OawError("PRICE_MISMATCH", `Total ${money(price, q.currency)} does not match the agreed total ${money(q.price, q.currency)}.`);
    },
    describe({ quote_id, price, guest_ref }, ctx) {
      const q = quotes.get(quote_id);
      const buyer = ctx.origin && ctx.origin !== location.origin ? host(ctx.origin) : "walk-in guest";
      return { price, summary: "Confirm this stay and move it to Booked. This cannot be undone.", lines: q ? [
        ["Hotel", hotel.name], ["Room", q.room_label], ["Stay", `${q.check_in} → ${q.check_out} · ${q.nights} night${q.nights > 1 ? "s" : ""}`],
        ["Total", money(price, q.currency)], ["Requested by", buyer], ...(guest_ref ? [["Guest ref", guest_ref]] : []),
      ] : [] };
    },
    handler({ quote_id, price, guest_ref }) {
      const q = needQuote(quote_id);
      const card = ensureCard(q);
      card.status = "Booked";
      card.price = price;
      card.order_id = uid(`${hotel.id_prefix}B`);
      card.guest_ref = guest_ref || null;
      q.status = "confirmed";
      q.price = price;
      store.save(cards);
      drawBoard();
      drawQuote(q);
      return { booking_id: card.order_id, quote_id, status: card.status, price, hotel: hotel.name, room: q.room_label };
    },
  },
};

async function runReservations(quote_id, action) {
  const price = quotes.get(quote_id)?.price;
  return runtime.runAgent("reservations", { quote_id, action, price }, { from: "user" });
}

/* ------------------------------------------------------- overlay wiring */

/**
 * Panel/RPC run flow: the overlay calls this for composer questions and for the
 * cross-site `run` method. Local asks log the RFQ on the board; the hub's remote run
 * only logs when it explicitly passes log:true (contract parity with hotel-sample).
 */
async function runDirect(request, params = {}, ctx = {}) {
  if (!runtime) throw new OawError("NOT_READY", "The agent runtime is still booting — try again in a moment.");
  runtime.emit({ type: "run_start", prompt: request });
  try {
    const log = ctx?.remote ? params.log === true : true;
    const q = await makeQuote({ request: String(request || ""), rfq: params.rfq, log }, ctx);
    runtime.emit({
      type: "run_end", ok: q.status !== "rejected",
      summary: q.status === "rejected" ? q.message : `${q.room_label} · ${q.nights} nights · ${money(q.total, q.currency)}`,
      error: q.message,
    });
    return q;
  } catch (e) {
    runtime.emit({ type: "run_end", ok: false, error: `${e.code || "ERROR"}: ${e.message}` });
    throw e;
  }
}

// The seam: domain logic above, runtime/panel/RPC below (loaded next).
globalThis.__oawHost = {
  tools,
  agentImpl,
  run: runDirect,
  settingsKey: hotel.settings_key,
  composerPlaceholder: "Ask the concierge — dates, guests, room type…",
  onRuntime: (rt) => { runtime = rt; },
};

/* ---------------------------------------------------------------- boot */

$("#roomChips").replaceChildren(...rooms.map((r) => h("button", {
  class: "chip", type: "button", "data-type": r.type, text: `${r.label} · ${money(r.base_rate, rates.currency)}`,
  onclick: () => showPlan(r.type),
})));
drawBoard();
drawQuote(null);
showPlan(rooms[0]?.type);

// One runtime for the page: the overlay owns RPC, approvals, window.OpenAgenticWeb
// and the floating panel; it picks up __oawHost at module evaluation.
await import("./oaw-overlay.js");

runtime.emit({
  type: "note",
  text: `Build ${BUILD} · network "${network.metadata.name}" · data source: ${hotel.data_source.type} (${hotel.data_source.path || hotel.data_source.base_url})${embedded ? " · embedded by the booking hub" : ""}`,
});
document.body.dataset.ready = "true";

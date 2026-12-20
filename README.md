# Meridian Court Hotel — openagentic plug-in

A River North boutique hotel page plugged into the
[open agentic hotel directory](https://isgudtek.github.io/open-agentic-hotels/booking-hub/) via its
**Directory → add hotel** feature, and carrying the
[openagentifier](https://isgudtek.github.io/openagentifier/) drop-in agent panel (floating bubble,
Simple mode, BYOK / Gemini Nano / Demo Mode).

- **Contract:** `agent-manifest.json` + `meridian_stay.network.json` + the six hotel tools
  (`get_hotel_state`, `search_availability`, `quote_stay`, `negotiate_rate`, `hold_room`,
  `confirm_booking`) per `CONTRACTS.md` — capability `hotel.quote`, approval on writes,
  `irreversible` on confirm.
- **Runtime:** one `AgentRuntime` from the openagentifier overlay; this page owns only the domain
  logic (inventory, pricing, board) through the `__oawHost` seam.
- **Data:** static `data/rooms.json` + `data/rates.json` behind the pluggable DataSource.

Add it to the hub: Directory → paste `https://isgudtek.github.io/openagentic-meridian/`.

Local: any static server in this folder (e.g. `npx serve .`).

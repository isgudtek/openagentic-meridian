/**
 * floorplan.js: render a top-down SVG floor plan from hotel JSON.
 *
 * Plan shape (in hotel.json / rooms.json floor_plans):
 *   { w, h,                                  // plan units (rendered as viewBox)
 *     shapes: [
 *       { t: "rect", x, y, w, h, label?, cls? },
 *       { t: "circle", x, y, r, label?, cls? },
 *       { t: "text", x, y, text },
 *     ]
 *   }
 * cls selects CSS classes: wall | room | bed | bath | amenity | hall
 */

const NS = "http://www.w3.org/2000/svg";

function el(tag, attrs = {}) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, String(v));
  return node;
}

/**
 * Render a floor plan into an <svg> element (clears previous content).
 * @param {SVGElement} svg - the target svg (should have no fixed viewBox yet)
 * @param {object} plan - { w, h, shapes[] }
 * @param {object} [opts] - { title, roomLabel }
 */
export function renderFloorPlan(svg, plan, opts = {}) {
  if (!svg || !plan) return;
  svg.replaceChildren();
  const w = Number(plan.w) || 40;
  const h = Number(plan.h) || 28;
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", opts.title || opts.roomLabel || "Floor plan");

  // Outer walls
  svg.append(el("rect", { x: 0, y: 0, width: w, height: h, class: "fp-shell", "stroke-width": 0.6 }));

  for (const s of plan.shapes || []) {
    if (s.t === "rect") {
      const r = el("rect", {
        x: s.x, y: s.y, width: s.w, height: s.h,
        class: `fp-shape ${s.cls || "room"}`, rx: s.cls === "bed" ? 0.8 : 0.2,
      });
      svg.append(r);
      if (s.label) {
        const t = el("text", {
          x: Number(s.x) + Number(s.w) / 2,
          y: Number(s.y) + Number(s.h) / 2 + 0.7,
          class: "fp-label", "text-anchor": "middle",
        });
        t.textContent = s.label;
        svg.append(t);
      }
    } else if (s.t === "circle") {
      svg.append(el("circle", { cx: s.x, cy: s.y, r: s.r, class: `fp-shape ${s.cls || "amenity"}` }));
      if (s.label) {
        const t = el("text", { x: s.x, y: Number(s.y) + 0.7, class: "fp-label", "text-anchor": "middle" });
        t.textContent = s.label;
        svg.append(t);
      }
    } else if (s.t === "text") {
      const t = el("text", { x: s.x, y: s.y, class: "fp-note", "text-anchor": "middle" });
      t.textContent = s.text || "";
      svg.append(t);
    }
  }

  if (opts.roomLabel) {
    const cap = el("text", { x: w / 2, y: h - 1.2, class: "fp-caption", "text-anchor": "middle" });
    cap.textContent = opts.roomLabel;
    svg.append(cap);
  }
}

/** Pick a plan from hotel floor_plans by key, falling back to the first entry. */
export function planFor(floorPlans, key) {
  if (!floorPlans) return null;
  if (key && floorPlans[key]) return floorPlans[key];
  const first = Object.values(floorPlans)[0];
  return first || null;
}

// ─────────────────────────────────────────────────────────────
// What the split test's public endpoints (/api/split/visit and
// /api/split/step) accept from a browser. Both are open to anyone, so both
// take only what they expect and drop the rest without a word.
// ─────────────────────────────────────────────────────────────

/** The random id a split page keeps for its visitor. */
export const ID_RE = /^[a-z0-9]{12,40}$/i;

// Link previews and crawlers load pages too. Meta checks every ad's landing
// page, and none of those visits is a person who could buy.
export const BOT_RE = /bot|crawl|spider|slurp|facebookexternalhit|meta-externalagent|headless|lighthouse|preview/i;

// Strings only, control characters and quote/angle marks out, length-capped —
// the same treatment the order route gives the utm tags. A character filter,
// not a regex allow-list: an allow-list silently drops Arabic.
export function clean(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  let out = "";
  for (const ch of v) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) continue;
    if (ch === "<" || ch === ">" || ch === String.fromCharCode(34) || ch === String.fromCharCode(39)) continue;
    out += ch;
  }
  const s = out.trim().slice(0, max);
  return s.length ? s : null;
}

/** The ركّبني page's sections, top to bottom. Scroll depth is the furthest one seen. */
export const PAGE_SECTIONS_V1 = ["top", "how", "worlds", "why", "gift", "order", "faq", "box"];
/** Page v2 (live from 8 Dec 2026) puts the offers third. Must match SECS in the page. */
export const PAGE_SECTIONS_V2 = ["top", "how", "order", "worlds", "why", "gift", "faq", "box"];

// Only page v2 sends these tests. The warm door (past buyers) is on both pages:
// v1 until the switch, v2 after it. The page says which one in `pv`; for rows
// read back later, a warm visitor first seen from this moment counts as v2.
// ⛔ If the switch day moves, move this date with it.
const V2_ONLY = ["rakibni-one", "rakibni-back"];
export const PAGE_V2_FROM = new Date("2026-12-08T08:04:22Z"); // Tue 8 Dec 2026, the minute page v2 went live

/** The section order of the page this visitor was on. */
export function pageSections(test: string, v2: boolean): string[] {
  return v2 || V2_ONLY.indexOf(test) !== -1 ? PAGE_SECTIONS_V2 : PAGE_SECTIONS_V1;
}

/** The offer cards a visitor can tap. */
export const PLANS = ["one", "two", "set"];

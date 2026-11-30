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
export const PAGE_SECTIONS = ["top", "how", "worlds", "why", "gift", "order", "faq", "box"];

/** The offer cards a visitor can tap. */
export const PLANS = ["one", "two", "set"];

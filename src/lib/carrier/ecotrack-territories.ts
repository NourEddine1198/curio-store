import delivery from "@/data/delivery.json";

// ─────────────────────────────────────────────────────────────
// WHICH STOP DESKS CAN AN ECOTRACK ORDER NAME?
//
// The mirror of zr-territories.ts, for the courier that still carries
// every parcel we send today.
//
// WHY THIS EXISTS
// After the brake is pulled — a wilaya moved back from ZR to Ecotrack —
// a browser that was already open still holds ZR's office list. It will
// happily post «مكتب بئر الجير» as the stop desk. Ecotrack addresses a
// parcel by commune NAME, so that string goes straight onto a label and
// the box goes to a counter that does not exist.
//
// WHY NOT ecotrack-offices.json
// That file was extracted from assets/custom-code.js, a frontend file no
// page has ever loaded, and it is an older snapshot. Measured on 24 Nov
// 2026 against what /api/delivery actually offers: 16 of the 105 live
// stop-desk communes are missing from it, Constantine, Rouiba, Zeralda,
// Bab Ezzouar, Arzew and Azazga among them. Validating against it would
// have refused real orders from real cities.
//
// delivery.json is the list the checkout dropdown is built from, so by
// construction it cannot refuse a choice the customer was offered. It is
// the only honest thing to check against.
// ─────────────────────────────────────────────────────────────

/** Same normalisation as /api/delivery and the ZR resolver, so all three agree on a name. */
function norm(s: string): string {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

type Commune = { name?: string | null; desk?: boolean | null };
type Wilaya = { code?: string | number | null; communes?: Commune[] | null };

const BY_CODE: Record<string, Set<string>> = (() => {
  const out: Record<string, Set<string>> = {};
  const list = (delivery as { wilayas?: Wilaya[] }).wilayas ?? [];
  for (const w of list) {
    const code = String(w.code ?? "").trim().padStart(2, "0");
    if (!code || code === "00") continue;
    const set = new Set<string>();
    for (const c of w.communes ?? []) {
      if (c?.desk && c?.name) set.add(norm(c.name));
    }
    out[code] = set;
  }
  return out;
})();

/**
 * Is `commune` a stop desk the checkout offers in this wilaya?
 *
 * FAILS OPEN on a wilaya we hold no list for. There is no such wilaya in
 * delivery.json today, but a missing list is our gap, not the customer's,
 * and refusing a paying order over it would be the wrong way to be wrong.
 * A wilaya whose list is present but EMPTY has no stop desk at all, and
 * that is a real no.
 */
export function ecotrackDeskExists(wilayaCode: string, commune: string): boolean {
  const code = String(wilayaCode ?? "").trim().padStart(2, "0");
  const set = BY_CODE[code];
  if (!set) return true;
  const name = norm(commune);
  if (!name) return false;
  return set.has(name);
}

/** How many stop desks this wilaya has on Ecotrack. Zero means home delivery only. */
export function ecotrackDeskCount(wilayaCode: string): number {
  const code = String(wilayaCode ?? "").trim().padStart(2, "0");
  return BY_CODE[code]?.size ?? 0;
}

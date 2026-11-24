import territories from "@/data/zr-territories.json";
import offices from "@/data/zr-offices.json";

// ─────────────────────────────────────────────────────────────
// OUR ADDRESSES → ZR'S UUIDs
//
// Ecotrack took a wilaya number and a commune typed as text. ZR wants
// a UUID for the wilaya, a UUID for the commune and, for stop desk, a
// UUID for the office. We hold none of those, so this table is the
// bridge — and building it is the slowest step of the whole migration.
//
// The one rule here: NEVER GUESS. If a commune is not in the table we
// fail the parcel with a readable error. A parcel sent to the wrong
// commune is a box that arrives in the wrong town and a customer who
// never orders again; a parcel that refuses to be created is a line in
// the agent console that someone fixes in a minute.
// ─────────────────────────────────────────────────────────────

interface WilayaEntry {
  name?: string;
  cityTerritoryId?: string;
  communes?: Record<string, string>;
  hubs?: Record<string, string>;
}

const TABLE = (territories as { wilayas?: Record<string, WilayaEntry> }).wilayas ?? {};

/** Strip accents and case so "Béjaïa" and "bejaia" are the same key. */
function norm(s: string): string {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function lookup(map: Record<string, string> | undefined, name: string): string | null {
  if (!map) return null;
  const want = norm(name);
  if (!want) return null;
  for (const [k, v] of Object.entries(map)) {
    if (norm(k) === want) return v;
  }
  return null;
}

export function isTerritoryTableBuilt(): boolean {
  return Object.keys(TABLE).length > 0;
}

const OFFICES = (offices as { wilayas?: Record<string, { offices?: { hubId: string }[] }> }).wilayas ?? {};

/**
 * Is this hub id a real ZR pickup point in this wilaya?
 *
 * Used at order time. The checkout's office list can be stale — a page opened
 * before we switched a wilaya still holds the other courier's offices — so the
 * id is checked against the live list before the order is saved, rather than
 * discovering it when the parcel refuses to be created hours later.
 */
export function zrOfficeExists(wilayaCode: string, hubId: string): boolean {
  const code = String(wilayaCode ?? "").trim().padStart(2, "0");
  const list = OFFICES[code]?.offices ?? [];
  return list.some((o) => o.hubId === hubId);
}

/** Every ZR pickup point in a wilaya — for the checkout and the agent console. */
export function zrOfficesFor(wilayaCode: string): { hubId: string }[] {
  const code = String(wilayaCode ?? "").trim().padStart(2, "0");
  return OFFICES[code]?.offices ?? [];
}

/**
 * How many ZR pickup points sit inside one commune?
 *
 * The hub table below is keyed by COMMUNE NAME, one entry each, so where ZR
 * has several offices in a commune only the first survived the build. Oran
 * has three (Canastel, El Morchid, Maraval), Constantine three, Sidi Bel
 * Abbès two. Resolving "Oran" to whichever one happens to be in the table is
 * how a customer is sent to the wrong side of the city.
 */
export function zrOfficeCountIn(wilayaCode: string, commune: string): number {
  const code = String(wilayaCode ?? "").trim().padStart(2, "0");
  const want = String(commune ?? "")
    .toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
  if (!want) return 0;
  const list = (OFFICES[code]?.offices ?? []) as { commune?: string }[];
  return list.filter((o) => {
    const c = String(o.commune ?? "")
      .toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
    return c === want;
  }).length;
}

export type HomeTarget = { kind: "home"; cityTerritoryId: string; districtTerritoryId: string };
export type DeskTarget = { kind: "pickup-point"; hubId: string };
export type ResolveResult =
  | { ok: true; target: HomeTarget | DeskTarget }
  | { ok: false; error: string };

/** Resolve a HOME delivery address to ZR's two UUIDs. */
export function resolveHome(wilayaCode: string, commune: string): ResolveResult {
  const code = String(wilayaCode ?? "").trim().padStart(2, "0");
  const w = TABLE[code];

  if (!isTerritoryTableBuilt()) {
    return { ok: false, error: "ZR territory table is empty — run scripts/build-zr-territories.ts first" };
  }
  if (!w?.cityTerritoryId) {
    return { ok: false, error: `wilaya ${code} is not mapped to a ZR territory` };
  }
  const districtTerritoryId = lookup(w.communes, commune);
  if (!districtTerritoryId) {
    return {
      ok: false,
      error: `commune "${commune}" in wilaya ${code} is not mapped to a ZR commune`,
    };
  }
  return {
    ok: true,
    target: { kind: "home", cityTerritoryId: w.cityTerritoryId, districtTerritoryId },
  };
}

/** Resolve a STOP DESK pickup to ZR's hub UUID. */
export function resolveDesk(wilayaCode: string, officeCommune: string): ResolveResult {
  const code = String(wilayaCode ?? "").trim().padStart(2, "0");
  const w = TABLE[code];

  if (!isTerritoryTableBuilt()) {
    return { ok: false, error: "ZR territory table is empty — run scripts/build-zr-territories.ts first" };
  }
  if (!w) {
    return { ok: false, error: `wilaya ${code} is not mapped to a ZR territory` };
  }
  // ── AMBIGUOUS IS NOT RESOLVED ──
  // This file's own rule is NEVER GUESS, and this was the one place that
  // quietly did. Where ZR has several offices in the commune, the stored hub
  // is simply whichever came first out of their API — so the parcel lands at
  // an office the customer never chose, with nothing anywhere saying so.
  // Refuse, and let carrierForOrder fall the order back to Ecotrack, which
  // still has an office network matching what the checkout offered.
  if (zrOfficeCountIn(code, officeCommune) > 1) {
    return {
      ok: false,
      error:
        `ZR has more than one office in "${officeCommune}" (wilaya ${code}) and the order does ` +
        `not say which — refusing rather than sending the customer across the city`,
    };
  }

  const hubId = lookup(w.hubs, officeCommune);
  if (!hubId) {
    return {
      ok: false,
      // Worth saying out loud: ZR's office network is NOT Ecotrack's. In Alger
      // only 3 of our 15 pickup communes survive, so this will fire for real
      // customers unless the checkout list is rebuilt from ZR's hubs first.
      error: `no ZR pickup point for "${officeCommune}" in wilaya ${code} — their office network differs from Ecotrack's`,
    };
  }
  return { ok: true, target: { kind: "pickup-point", hubId } };
}

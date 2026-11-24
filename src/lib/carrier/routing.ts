import { db } from "@/lib/db";
import type { CarrierId } from "./types";

// ─────────────────────────────────────────────────────────────
// WHO CARRIES THIS ORDER?
//
// Two separate questions, and confusing them is how boxes get lost:
//
//   1. A NEW parcel → which carrier should take it? Decided by
//      wilaya, so we can move the country across in batches.
//   2. An EXISTING parcel → who is holding it? That is whoever
//      created it, forever. Never re-decided, or we would ask
//      ZR about a tracking code that only Ecotrack has.
//
// Everything is off by default. With no settings rows at all,
// every order goes to Ecotrack exactly as it does today.
// ─────────────────────────────────────────────────────────────

export const SETTING_ZR_ENABLED = "carrier.zrEnabled";
export const SETTING_ZR_WILAYAS = "carrier.zrWilayas";

/**
 * ZR Express has no rate and no office for these, so they can never
 * go there — whatever the settings say. Hardcoded on purpose: a
 * careless "*" in the settings table must not strand a customer in
 * Illizi with a parcel nobody will carry.
 */
export const NEVER_ZR_WILAYAS = new Set(["33", "37", "50", "56"]);

type Cached = { at: number; enabled: boolean; wilayas: Set<string> | "all" };
let cache: Cached | null = null;
let inFlight: Promise<Cached> | null = null;
const TTL_MS = 60_000;

/**
 * Drop the cache on THIS instance.
 *
 * Be honest about what this buys on Netlify: each serverless instance holds
 * its own copy, so clearing one does not clear the others. The real switch
 * latency is the 60-second TTL, everywhere. This is useful in a single
 * long-lived process and harmless otherwise — do not mistake it for a
 * cluster-wide invalidation.
 */
export function invalidateCarrierRouting(): void {
  cache = null;
  inFlight = null;
}

async function load(): Promise<Cached> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache;
  // Share one in-flight read. Without this, /api/delivery's 58 concurrent
  // wilaya lookups each missed the cache and fired their own query — 58
  // round trips to Neon on every cold request, on a public endpoint, which
  // is the exact shape of the quota outage that took the store down.
  if (inFlight) return inFlight;
  inFlight = loadUncached().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function loadUncached(): Promise<Cached> {
  let enabled = false;
  let wilayas: Set<string> | "all" = new Set<string>();

  try {
    const rows = await db.siteSetting.findMany({
      where: { key: { in: [SETTING_ZR_ENABLED, SETTING_ZR_WILAYAS] } },
    });
    const get = (k: string) => rows.find((r) => r.key === k)?.value?.trim() ?? "";

    enabled = ["1", "true", "yes", "on"].includes(get(SETTING_ZR_ENABLED).toLowerCase());

    const raw = get(SETTING_ZR_WILAYAS);
    if (raw === "*") {
      wilayas = "all";
    } else if (raw) {
      wilayas = new Set(
        raw
          .split(/[,\s]+/)
          .map((c) => c.trim())
          .filter(Boolean)
          // codes are stored 2-digit everywhere else; "9" and "09" must mean the same wilaya
          .map((c) => c.padStart(2, "0"))
      );
    }
  } catch {
    // A settings read that fails must not stop us shipping, and must not be
    // REMEMBERED as "ZR is off" — one database blip would otherwise pin this
    // instance to Ecotrack for a full minute, long enough to send a whole
    // evening's batch to the wrong courier. Prefer the last known-good value
    // and do not write a new cache entry.
    if (cache) return cache;
    return { at: 0, enabled: false, wilayas: new Set<string>() };
  }

  cache = { at: Date.now(), enabled, wilayas };
  return cache;
}

/** Which carrier should take a NEW parcel for this wilaya? */
export async function carrierForWilaya(wilayaCode: string): Promise<CarrierId> {
  const raw = String(wilayaCode ?? "").trim();
  // Check for nothing BEFORE padding. padStart turns "" into "00", which is
  // not in NEVER_ZR_WILAYAS, so a missing wilaya sailed past this guard and —
  // with the list set to "*" — would be priced off ZR's table.
  if (!raw) return "ecotrack";
  const code = raw.padStart(2, "0");
  if (NEVER_ZR_WILAYAS.has(code)) return "ecotrack";

  const { enabled, wilayas } = await load();
  if (!enabled) return "ecotrack";
  if (wilayas === "all") return "zrexpress";
  return wilayas.has(code) ? "zrexpress" : "ecotrack";
}

/**
 * Which carrier is holding an EXISTING parcel?
 *
 * `order.carrier` is stamped when the parcel is created. Null means the
 * parcel predates this column, which can only mean Ecotrack — it was the
 * only carrier we had.
 */
export function carrierForExistingParcel(order: {
  carrier?: string | null;
}): CarrierId {
  return order.carrier === "zrexpress" ? "zrexpress" : "ecotrack";
}

/** For the settings screen: what is live right now, in plain words. */
export async function describeRouting(): Promise<{
  enabled: boolean;
  scope: string;
  carrierIfOff: CarrierId;
  /** The raw list, for a screen that has to draw a checkbox per wilaya. */
  wilayas: string[] | "all";
}> {
  const { enabled, wilayas } = await load();
  const scope =
    !enabled
      ? "nothing — every order goes to Ecotrack"
      : wilayas === "all"
        ? "every wilaya except Illizi, Tindouf, Bordj Badji Mokhtar and Djanet"
        : wilayas.size === 0
          ? "no wilayas listed yet, so still everything on Ecotrack"
          : `${wilayas.size} wilaya(s): ${Array.from(wilayas).sort().join(", ")}`;
  return {
    enabled,
    scope,
    carrierIfOff: "ecotrack",
    wilayas: wilayas === "all" ? "all" : Array.from(wilayas).sort(),
  };
}

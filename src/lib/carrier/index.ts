import { ecotrackCarrier } from "./ecotrack-adapter";
import { zrexpressCarrier } from "./zrexpress-adapter";
import { carrierForExistingParcel, carrierForWilaya, NEVER_ZR_WILAYAS } from "./routing";
import { resolveDesk, resolveHome, zrOfficeExists } from "./zr-territories";
import type { Carrier, CarrierId, DetailsResult, InfoResult, ParcelDetail, TrackingInfo } from "./types";

// ─────────────────────────────────────────────────────────────
// THE ONE DOOR.
//
// Every screen and job in the store asks here for a carrier and
// gets back something that speaks the same language whichever
// company is behind it.
//
// Two ways in, and picking the wrong one loses boxes:
//
//   carrierForNewParcel(wilaya)  — shipping something for the
//       first time. Routed by wilaya so the country can move
//       across in batches.
//
//   carrierHolding(order)        — anything about a parcel that
//       ALREADY EXISTS: tracking, editing, returning, deleting.
//       Always the carrier that created it.
// ─────────────────────────────────────────────────────────────

const REGISTRY: Record<CarrierId, Carrier> = {
  ecotrack: ecotrackCarrier,
  zrexpress: zrexpressCarrier,
};

export function getCarrier(id: CarrierId): Carrier {
  return REGISTRY[id] ?? ecotrackCarrier;
}

/** Which carrier should take this order, given where it is going? */
export async function carrierForNewParcel(wilayaCode: string): Promise<Carrier> {
  return getCarrier(await carrierForWilaya(wilayaCode));
}

/** Which carrier is already holding this order's parcel? */
export function carrierHolding(order: { carrier?: string | null }): Carrier {
  return getCarrier(carrierForExistingParcel(order));
}

export interface CarrierChoice {
  carrier: Carrier;
  /** True when the wilaya was due to go to ZR but the address could not be resolved. */
  fellBack: boolean;
  /** Why it fell back — worth logging, it tells us which names still need mapping. */
  reason?: string;
}

/**
 * WHICH COURIER WAS THIS ORDER PROMISED TO?
 *
 * The stamp written at checkout wins. Re-deciding by wilaya here is what
 * made the brake dangerous: an order taken while Oran was on ZR carries a
 * ZR office name and hub id, and handing that to Ecotrack - which addresses
 * a parcel by commune NAME - prints a counter that does not exist on the
 * label. Pulling the brake would not have restored the old state, it would
 * have created a third, broken one. So the brake decides where NEW orders
 * go; orders already taken keep the courier they were promised to.
 *
 * Two exceptions, both deliberate:
 *   - no stamp at all means the order predates this column, so Ecotrack -
 *     the only courier we had then. It must NOT be re-decided by wilaya:
 *     an old unshipped Oran order carries an Ecotrack office commune, and
 *     the day Oran moves to ZR that name may happen to resolve to a ZR
 *     counter, sending the box somewhere the customer never chose. Every
 *     order taken from now on carries a stamp, so this branch only ever
 *     covers orders older than the deploy;
 *   - a stamp can never beat NEVER_ZR_WILAYAS. ZR has no rate and no office
 *     in Illizi, Tindouf, Bordj Badji Mokhtar or Djanet, so a stamp saying
 *     otherwise is corruption, not instruction.
 */
function intendedCarrier(order: {
  wilayaCode: string;
  carrier?: string | null;
}): CarrierId {
  const stamped = carrierForExistingParcel(order);
  if (
    stamped === "zrexpress" &&
    NEVER_ZR_WILAYAS.has(String(order.wilayaCode ?? "").trim().padStart(2, "0"))
  ) {
    return "ecotrack";
  }
  return stamped;
}

/**
 * THE ONE TO USE WHEN SHIPPING A REAL ORDER.
 *
 * `carrierForNewParcel` only knows the wilaya. This also checks that ZR can
 * actually resolve the address, and quietly sends the order to Ecotrack when
 * it cannot.
 *
 * Why: 16 of our 1,532 communes have no ZR equivalent, and a handful of
 * stop-desk communes have no ZR office. Without this, those orders would be
 * taken at checkout and then fail at shipping — after the customer has
 * committed. Falling back keeps the sale, the customer never knows, and the
 * `fellBack` flag tells us which addresses to map next.
 */
export async function carrierForOrder(order: {
  wilayaCode: string;
  deliveryType: string;
  commune?: string | null;
  officeCommune?: string | null;
  officeHubId?: string | null;
  wilayaName?: string | null;
  /** Stamped when the order was placed. See intendedCarrier below. */
  carrier?: string | null;
}): Promise<CarrierChoice> {
  const picked = intendedCarrier(order);
  if (picked === "ecotrack") return { carrier: ecotrackCarrier, fellBack: false };

  // An order that already carries a chosen ZR office needs no name matching —
  // the customer picked it from ZR's own live list. But check it is STILL a
  // real office in that wilaya: the adapter re-checks and falls back to name
  // matching, so committing to ZR here on the mere presence of an id could
  // leave an order that can be shipped by nobody.
  if (order.deliveryType === "OFFICE" && order.officeHubId) {
    if (zrOfficeExists(order.wilayaCode, order.officeHubId)) {
      return { carrier: zrexpressCarrier, fellBack: false };
    }
    // Stale or closed. Fall through to the name matching below, which may
    // still succeed — and if it does not, to Ecotrack.
  }

  const target =
    order.deliveryType === "OFFICE"
      ? resolveDesk(order.wilayaCode, order.officeCommune ?? "")
      // No wilayaName fallback — see the note in the ZR adapter. A wilaya name
      // is not a commune, and 53 of 54 of them happen to match one.
      : resolveHome(order.wilayaCode, order.commune ?? "");

  if (!target.ok) {
    return { carrier: ecotrackCarrier, fellBack: true, reason: target.error };
  }
  return { carrier: zrexpressCarrier, fellBack: false };
}

type Tracked = { trackingCode: string | null; carrier?: string | null };

/** Split a mixed batch by the courier that created each parcel. */
function groupByCarrier(orders: Tracked[]): Map<CarrierId, string[]> {
  const out = new Map<CarrierId, string[]>();
  for (const o of orders) {
    if (!o.trackingCode) continue;
    const id = carrierForExistingParcel(o);
    const list = out.get(id);
    if (list) list.push(o.trackingCode);
    else out.set(id, [o.trackingCode]);
  }
  return out;
}

/**
 * The tracking sync reads 500 parcels at a time, and during the migration that
 * batch is MIXED — some Ecotrack, some ZR. Asking one courier about the
 * other's codes returns nothing, which would look exactly like 250 parcels
 * going silent. So split the batch, ask each, merge the answers.
 */
export async function fetchParcelDetailsFor(orders: Tracked[]): Promise<DetailsResult> {
  const groups = groupByCarrier(orders);
  const parcels: Record<string, ParcelDetail> = {};
  // ok means EVERY courier answered, not "at least one did". The OR version
  // meant a total ZR outage alongside a healthy Ecotrack reported a healthy
  // sync, while 300 parcels quietly froze.
  let ok = true;
  let error: string | undefined;

  for (const [id, trackings] of Array.from(groups)) {
    const r = await getCarrier(id).fetchParcelDetails(trackings);
    if (!r.ok) {
      ok = false;
      error = error ? `${error}; ${id}: ${r.error}` : `${id}: ${r.error}`;
    }
    Object.assign(parcels, r.parcels);
  }
  return { ok, error, parcels };
}

/** Same split, for the lighter read the 15-minute sync uses. */
export async function fetchTrackingsInfoFor(orders: Tracked[]): Promise<InfoResult> {
  const groups = groupByCarrier(orders);
  const info: Record<string, TrackingInfo> = {};
  let ok = true;
  let error: string | undefined;

  for (const [id, trackings] of Array.from(groups)) {
    const r = await getCarrier(id).fetchTrackingsInfo(trackings);
    if (!r.ok) {
      ok = false;
      error = error ? `${error}; ${id}: ${r.error}` : `${id}: ${r.error}`;
    }
    Object.assign(info, r.info);
  }
  return { ok, error, info };
}

export {
  carrierForExistingParcel,
  carrierForWilaya,
  describeRouting,
  invalidateCarrierRouting,
  NEVER_ZR_WILAYAS,
  SETTING_ZR_ENABLED,
  SETTING_ZR_WILAYAS,
} from "./routing";

export { CarrierUnsupported } from "./types";
export type {
  Carrier,
  CarrierId,
  CreateResult,
  DeliveryBucket,
  DetailsResult,
  InfoResult,
  OrderWithItems,
  ParcelActivity,
  ParcelComment,
  ParcelDetail,
  ParcelUpdateFields,
  SimpleResult,
  StatusResult,
  TrackingInfo,
} from "./types";

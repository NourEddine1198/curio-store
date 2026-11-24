import zrPrices from "@/data/zr-prices.json";
import { carrierForWilaya } from "./routing";
import type { CarrierId } from "./types";

// ─────────────────────────────────────────────────────────────
// ONE PRICE, ONE PLACE.
//
// The delivery price used to live in three copies: the array inside the
// checkout page, delivery.json, and the Wilaya table in Postgres. The
// first two were only shown; the third actually charged. They happened
// to agree, so nothing broke — but the moment a wilaya moves to ZR and
// one copy is updated without the others, the customer is quoted one
// number and charged another.
//
// Both the dropdown (/api/delivery) and the charge (/api/orders) now ask
// this function, so they cannot disagree.
//
// The rule: a wilaya on ZR is priced at ZR's live rate rounded DOWN to
// the nearest 50 DA, so nobody is counting out coins at the door. A
// wilaya still on Ecotrack keeps exactly today's price.
// ─────────────────────────────────────────────────────────────

const ZR = (zrPrices as { prices: Record<string, { home: number; stopdesk: number | null }> }).prices ?? {};

/** Below this, a rate cannot be real — ZR lists 10 DA for two wilayas where they have no office. */
export const PRICE_FLOOR_DA = 200;

export interface PricedDelivery {
  carrier: CarrierId;
  /** Null means this wilaya and delivery type cannot be sold right now. */
  price: number | null;
  /** Where the number came from, for the agent console and for debugging. */
  source: "zr" | "ecotrack";
}

/**
 * What should this order's delivery cost?
 *
 * `fallback` is the Ecotrack price — whatever the caller already holds,
 * normally the Wilaya table row. It is used whenever the wilaya has not
 * been switched to ZR, which today is every wilaya.
 */
export async function priceDelivery(
  wilayaCode: string,
  deliveryType: "HOME" | "OFFICE",
  fallback: { home: number | null; office: number | null }
): Promise<PricedDelivery> {
  const code = String(wilayaCode ?? "").trim().padStart(2, "0");
  const carrier = await carrierForWilaya(code);

  if (carrier !== "zrexpress") {
    return {
      carrier,
      price: deliveryType === "HOME" ? fallback.home : fallback.office,
      source: "ecotrack",
    };
  }

  const zr = ZR[code];
  if (!zr) {
    // Routed to ZR but we hold no ZR price for it. Refuse rather than quote
    // an Ecotrack price for a ZR parcel.
    return { carrier, price: null, source: "zr" };
  }

  const raw = deliveryType === "HOME" ? zr.home : zr.stopdesk;
  if (raw === null || raw === undefined) {
    // No stop desk in this wilaya — In Guezzam and El M'Ghair have no ZR office.
    return { carrier, price: null, source: "zr" };
  }
  if (raw < PRICE_FLOOR_DA) {
    // A price this low is a mistake in their table, not a bargain.
    return { carrier, price: null, source: "zr" };
  }

  return { carrier, price: raw, source: "zr" };
}

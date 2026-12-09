import type { Order, OrderItem, Product } from "@/generated/prisma/client";
import type {
  ParcelDetail,
  ParcelUpdateFields,
  EcotrackTrackingInfo,
} from "@/lib/ecotrack";

// ─────────────────────────────────────────────────────────────
// THE CARRIER CONTRACT
//
// Every screen and job in the store speaks ONE language about
// parcels. Ecotrack's shapes are that language, because eleven
// call sites, the Suivi board and the tracking sync already
// speak it — so ZR Express maps INTO these shapes rather than
// us rewriting the store around ZR's vocabulary.
//
// That is the whole trick of this migration: the carrier changes,
// the rest of the building does not notice.
// ─────────────────────────────────────────────────────────────

export type CarrierId = "ecotrack" | "zrexpress";

export type OrderWithItems = Order & {
  items: (OrderItem & { product: Pick<Product, "name"> })[];
};

// Re-exported so nothing outside this folder has to import from
// lib/ecotrack any more. When Ecotrack is finally retired, these
// move here and that file is deleted — nothing else changes.
export type {
  DeliveryBucket,
  ParcelActivity,
  ParcelComment,
  ParcelDetail,
  ParcelUpdateFields,
} from "@/lib/ecotrack";
/**
 * What the tracking sync reads.
 *
 * The shape is Ecotrack's, because every screen already speaks it — but the
 * three fields below carry the courier's OWN words, unmapped. Without them
 * the sync had to guess from a status string, and ZR's vocabulary is not
 * Ecotrack's: same type, different language, no compile error, silent
 * mis-mapping. Each carrier fills these; the sync then picks the right
 * mapper instead of assuming.
 */
export interface TrackingInfo extends EcotrackTrackingInfo {
  /** Which courier produced this reading. */
  carrier?: CarrierId;
  /** The courier's own state name, exactly as they said it. */
  rawState?: string | null;
  /** The courier's own situation / sub-status, exactly as they said it. */
  rawSituation?: string | null;
  /** ZR only: is the parcel in the office the customer collects from? Null = unknown. */
  atDestinationOffice?: boolean | null;
  /** ZR only: the customer's number as the courier holds it (agents fix it there on the call). */
  customerPhone?: string | null;
  /** ZR only: the office the customer collects from (stop-desk parcels). */
  destinationHubId?: string | null;
  /**
   * ZR only: the office the parcel is in right now. When ZR says "out for
   * delivery", this is the office whose driver carries it (true for every
   * home parcel of ours, 47 of 47 on 9 Dec 2026).
   */
  currentHubId?: string | null;
}

export interface CreateResult {
  success: boolean;
  trackingCode?: string;
  error?: string;
  rawResponse?: unknown;
}

export interface SimpleResult {
  success: boolean;
  error?: string;
  /** Succeeded, but something the caller asked for could not be done.
   *  Shown to the agent, and written onto the order's timeline, so a
   *  half-applied edit is never reported as a clean one. */
  warning?: string;
  rawResponse?: unknown;
}

export interface DetailsResult {
  ok: boolean;
  error?: string;
  parcels: Record<string, ParcelDetail>;
}

export interface InfoResult {
  ok: boolean;
  error?: string;
  info: Record<string, TrackingInfo>;
}

export interface StatusResult {
  ok: boolean;
  error?: string;
  /** tracking code → raw status string */
  statuses: Record<string, string>;
  resolved: number;
}

export interface Carrier {
  readonly id: CarrierId;

  /** Hand them a box. Must return a tracking code or an error — never both empty. */
  createParcel(order: OrderWithItems): Promise<CreateResult>;

  /** Everything the Suivi board needs: journey, comments, driver, fees. */
  fetchParcelDetails(trackings: string[]): Promise<DetailsResult>;

  /** The lighter read the 15-minute sync uses to move orders along. */
  fetchTrackingsInfo(trackings: string[]): Promise<InfoResult>;

  /** Cheapest possible read: tracking code → raw status string. */
  fetchOrderStatuses(trackings: string[]): Promise<StatusResult>;

  /** Fix a phone or an address after the parcel exists. */
  /**
   * OPTIONAL fast path for shipping many orders at once.
   *
   * ZR's /parcels/bulk takes an array and their account is capped at 10 bulk
   * calls a minute, so one-call-per-order means a 6.5-second sleep between
   * orders — far past a serverless timeout on any real batch. A carrier that
   * implements this gets the whole batch in one call; one that does not is
   * simply looped over, which is what Ecotrack wants anyway.
   *
   * Keyed by orderNumber, with an entry for EVERY order passed in.
   */
  createParcels?(orders: OrderWithItems[]): Promise<Record<number, CreateResult>>;

  updateParcel(f: ParcelUpdateFields): Promise<SimpleResult>;

  /** Ask for it to come back to us. */
  askParcelReturn(tracking: string): Promise<SimpleResult>;

  /** Cancel it entirely — used when our own driver takes the box instead. */
  deleteParcel(tracking: string): Promise<SimpleResult>;
}

/** Thrown when a carrier genuinely cannot do something, so callers can say so plainly. */
export class CarrierUnsupported extends Error {
  constructor(public carrier: CarrierId, public operation: string, detail?: string) {
    super(
      `${carrier} does not support "${operation}"${detail ? ` — ${detail}` : ""}`
    );
    this.name = "CarrierUnsupported";
  }
}

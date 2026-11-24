import * as eco from "@/lib/ecotrack";
import type {
  Carrier,
  CreateResult,
  DetailsResult,
  InfoResult,
  OrderWithItems,
  ParcelUpdateFields,
  SimpleResult,
  StatusResult,
} from "./types";

// ─────────────────────────────────────────────────────────────
// ECOTRACK, behind the contract.
//
// Deliberately a thin pass-through. lib/ecotrack.ts is battle-tested
// against real parcels and real money — this file must not change
// its behaviour in any way, only its shape. If you find yourself
// wanting to "improve" something here, don't: fix it in lib/ecotrack.ts
// where the tests and the scars already are.
// ─────────────────────────────────────────────────────────────

export const ecotrackCarrier: Carrier = {
  id: "ecotrack",

  createParcel(order: OrderWithItems): Promise<CreateResult> {
    return eco.createParcel(order);
  },

  fetchParcelDetails(trackings: string[]): Promise<DetailsResult> {
    return eco.fetchParcelDetails(trackings);
  },

  fetchTrackingsInfo(trackings: string[]): Promise<InfoResult> {
    return eco.fetchTrackingsInfo(trackings);
  },

  fetchOrderStatuses(trackings: string[]): Promise<StatusResult> {
    return eco.fetchOrderStatuses(trackings);
  },

  updateParcel(f: ParcelUpdateFields): Promise<SimpleResult> {
    return eco.updateParcel(f);
  },

  askParcelReturn(tracking: string): Promise<SimpleResult> {
    return eco.askParcelReturn(tracking);
  },

  deleteParcel(tracking: string): Promise<SimpleResult> {
    return eco.deleteParcel(tracking);
  },
};

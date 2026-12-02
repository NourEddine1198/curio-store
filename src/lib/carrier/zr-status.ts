import type { StatusKey } from "@/lib/order-status";

// ─────────────────────────────────────────────────────────────
// ZR EXPRESS SPEAKS ITS OWN LANGUAGE
//
// The first version of this migration mapped ZR's data into Ecotrack's
// shapes and reused Ecotrack's status mapper. Everything compiled, which
// is exactly why it looked right. But the two couriers share types
// without sharing vocabulary: Ecotrack says «Livré», ZR says `livre`;
// Ecotrack says «En livraison», ZR says `sortie_en_livraison`.
//
// The result was that 13 of ZR's 22 states mapped wrongly or to nothing.
// Worst of all, `reinjecte_dans_stock` — a box back on our own shelf —
// matched a substring test for "stock" and was recorded as IN TRANSIT,
// and the two states that actually mean "we have it back" mapped to
// nothing at all, so no ZR order could ever reach RETURNED.
//
// This file is the fix: ZR's real state list, read from the live account
// (operations/zrexpress/raw/workflows.json), mapped deliberately.
// ─────────────────────────────────────────────────────────────

/** Normalise a ZR state or situation name: lowercase, no accents, spaces→underscore. */
function norm(s: string | null | undefined): string {
  return String(s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[\s-]+/g, "_")
    .trim();
}

/**
 * ZR's workflow, in their order. Everything up to `pret_a_expedier` is ours
 * to set; everything after belongs to their hub.
 */
const STATE_MAP: Record<string, StatusKey> = {
  // Ours, before they collect. All mean "handed over, not yet collected".
  commande_recue: "SHIPPED",
  en_traitement: "SHIPPED",
  appel_confirmation: "SHIPPED",
  commande_confirmee: "SHIPPED",
  en_preparation: "SHIPPED",
  pret_a_expedier: "SHIPPED",

  // Sitting at a counter waiting for the customer.
  confirme_au_bureau: "AT_STOPDESK",
  confirme_chez_partenaire: "AT_STOPDESK",

  // Moving through their network.
  dispatch: "IN_TRANSIT",
  vers_wilaya: "IN_TRANSIT",
  // Careful: `en_livraison` is the HUB stage (a driver has been assigned).
  // `sortie_en_livraison` is the one where the driver is actually out with it.
  en_livraison: "IN_TRANSIT",
  sortie_en_livraison: "OUT_FOR_DELIVERY",

  // Coming back to us.
  en_attente_dechange: "IN_RETURN",
  colis_recupere: "IN_RETURN",
  retour_sous_traitant: "IN_RETURN",
  attente_recuperation_fournisseur: "IN_RETURN",

  // Back with us. These are the two that used to map to nothing, which is
  // why no ZR order could ever be marked returned.
  reinjecte_dans_stock: "RETURNED",
  recupere_par_fournisseur: "RETURNED",
  remboursement_reinjecte: "RETURNED",

  // Delivered, then their money states. All three mean the customer has it.
  livre: "DELIVERED",
  encaisse: "DELIVERED",
  recouvert: "DELIVERED",
};

/**
 * Situations that mean a delivery was attempted and failed — the signal our
 * rescue board is built on. On Ecotrack this arrived as an activity code;
 * ZR puts it in `situation`, which is why DELIVERY_FAILED was unreachable.
 *
 * Note «Commande annulée» maps to DELIVERY_FAILED, NOT to CANCELLED: the box
 * is still out in the world and an agent needs to see it. CANCELLED would
 * drop the order out of the active scan entirely.
 */
const FAILED_SITUATIONS = [
  "ne_repond_pas",
  "injoignable",
  "commande_annulee",
  "commune_erronee",
  "adresse",
  "faux_numero",
];

/** Situations that are a pause, not a failure — the parcel is still in play. */
const PAUSED_SITUATIONS = ["reporte", "rendez_vous", "en_attente_du_client", "changement_bureau"];

export interface ZrStatusInput {
  /** `state.name` from ZR, e.g. "sortie_en_livraison". */
  state: string | null | undefined;
  /** `situation.name` or `situation.slug`, e.g. "Ne répond pas 2". */
  situation?: string | null;
  /** Ours, used to tell a stop-desk parcel from a home one. */
  deliveryType: "HOME" | "OFFICE";
  /** True when ZR has flagged the parcel as a return. */
  isReturn?: boolean;
  /**
   * Is the parcel sitting in the very office the customer collects from?
   * Null when ZR did not say. See the `confirme_au_bureau` note below.
   */
  atDestinationOffice?: boolean | null;
}

/**
 * ZR state (+ situation) → our order status.
 *
 * Returns null when we do not recognise the state, which is deliberate:
 * the sync records unknown statuses in its report rather than guessing, and
 * that report is the canary for a ZR workflow change.
 */
export function mapZrStatus(input: ZrStatusInput): StatusKey | null {
  const state = norm(input.state);
  if (!state) return null;

  let base = STATE_MAP[state];

  // `confirme_au_bureau` / `confirme_chez_partenaire` only mean "inside a ZR
  // office". ZR uses them at BOTH ends: the first office that receives our
  // box in Algiers (then `vers_wilaya` sends it on), and the counter where a
  // stop-desk customer collects it. Reading every one as "waiting for the
  // customer" froze 13 parcels at AT_STOPDESK on 2 Dec while ZR was still
  // driving them to their wilaya. It is the customer's counter only when the
  // office it is in is the office it is going to.
  if (base === "AT_STOPDESK") {
    const waitingForCustomer = input.atDestinationOffice ?? input.deliveryType === "OFFICE";
    if (!waitingForCustomer) base = "IN_TRANSIT";
  }

  // A failed attempt outranks the state it happened in: a parcel sitting in
  // `sortie_en_livraison` after "Ne répond pas 2" is the agent's problem, not
  // a parcel happily out for delivery.
  const sit = norm(input.situation);
  if (sit && (base === "OUT_FOR_DELIVERY" || base === "AT_STOPDESK" || base === "IN_TRANSIT")) {
    if (FAILED_SITUATIONS.some((f) => sit.includes(f))) return "DELIVERY_FAILED";
    if (PAUSED_SITUATIONS.some((p) => sit.includes(p))) return base;
  }

  if (!base) return null;

  // A stop-desk parcel that is "out for delivery" is really waiting at the
  // counter — the customer collects it, nobody drives it anywhere.
  if (base === "OUT_FOR_DELIVERY" && input.deliveryType === "OFFICE") return "AT_STOPDESK";

  // ZR's own "this one is coming back" flag. It used to be declared on the
  // input type here and never read, while zrGlobalStatus DID honour it — so
  // one parcel could read DELIVERED on the order screen and «retour» on the
  // money screen, counting revenue on one and a return fee on the other.
  //
  // It wins over a state still in motion, but never over a delivered one: we
  // have not seen that pair on a real parcel, and un-delivering a sale on an
  // unverified flag is the more expensive mistake.
  if (input.isReturn && base !== "DELIVERED") return "IN_RETURN";

  return base;
}

/** livre | retour | en_process — the coarse bucket the money screens read. */
export function zrGlobalStatus(state: string | null | undefined, isReturn?: boolean): string {
  // Goes through mapZrStatus on purpose, so the order screen and the money
  // screen cannot reach different conclusions about the same parcel.
  const mapped = mapZrStatus({ state, deliveryType: "HOME", isReturn });
  if (mapped === "RETURNED" || mapped === "IN_RETURN") return "retour";
  if (mapped === "DELIVERED") return "livre";
  return "en_process";
}

/**
 * Has ZR already PAID us for this parcel?
 *
 * Their money ladder is livre → encaisse → recouvert. `recouvert` means the
 * money has reached us. Reading it as "the courier never collected the cash"
 * is how settled money shows up twice as a problem on the finance screen.
 */
export function zrMoneyStage(state: string | null | undefined): "delivered" | "collected" | "paid" | null {
  const s = norm(state);
  if (s === "livre") return "delivered";
  if (s === "encaisse") return "collected";
  if (s === "recouvert") return "paid";
  return null;
}

/** Every state name we know, for tests and for the sync's unknown-status report. */
export const ZR_KNOWN_STATES = Object.keys(STATE_MAP);

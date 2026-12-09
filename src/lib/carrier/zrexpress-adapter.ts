import {
  readZrConfig,
  throttleBulk,
  toInternationalDZ,
  zrFetch,
  type ZrConfig,
} from "./zr-client";
import { resolveDesk, resolveHome, zrOfficeExists } from "./zr-territories";
import zrWorkflow from "@/data/zr-workflow.json";
import { zrGlobalStatus } from "./zr-status";
import type {
  Carrier,
  CreateResult,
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

// ─────────────────────────────────────────────────────────────
// ZR EXPRESS, behind the contract.
//
// Two of their quirks shape this whole file:
//
//  1. POST /parcels returns ONLY an internal id — no tracking number.
//     POST /parcels/bulk returns the tracking number. So we create
//     everything through bulk, even a single parcel.
//
//  2. A new parcel lands in "Commande reçue" and the hub will not
//     collect it until it reaches "Prêt à expédier". We confirm orders
//     ourselves, so our parcels should be ready the moment they exist.
//     Until we have read the real workflow state ids from the account,
//     createParcel reports this plainly instead of pretending.
// ─────────────────────────────────────────────────────────────

const WORKFLOW = zrWorkflow as {
  workflowId: string;
  states: { orderReceived: string; readyToDispatch: string; delivered: string; outForDelivery: string };
  claimCategories: { returnRequest: string; cancelOrder: string; lostParcel: string; damagedParcel: string; postpone: string; chase: string };
};

const ALGIERS_OFFSET_MIN = 60; // UTC+1 all year, no daylight saving

function algiersParts(iso: string | null | undefined): { date: string; time: string } {
  if (!iso) return { date: "", time: "" };
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return { date: "", time: "" };
  const d = new Date(t + ALGIERS_OFFSET_MIN * 60_000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return {
    date: `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`,
    time: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`,
  };
}

/**
 * Their state slugs → the three buckets the money screens read.
 * Delegated to zr-status.ts so there is ONE table of ZR's vocabulary, not two
 * that can drift. The earlier hand-rolled version got the return states wrong.
 */
function globalStatusFrom(stateName: string, isReturn: boolean): string {
  return zrGlobalStatus(stateName, isReturn);
}

interface ZrParcel {
  id?: string;
  trackingNumber?: string;
  externalId?: string;
  amount?: number;
  deliveryPrice?: number;
  returnPrice?: number;
  deliveryType?: string;
  isReturn?: boolean;
  createdAt?: string;
  lastStateUpdateAt?: string;
  lastSituationUpdateAt?: string;
  state?: { id?: string; name?: string };
  situation?: { id?: string; name?: string; slug?: string; description?: string };
  // hubId is set only on stop-desk parcels: the office the customer collects from.
  deliveryAddress?: { hubId?: string; hubName?: string; district?: string; city?: string };
  /** The ZR office the parcel is in right now. */
  lastLocationHubId?: string;
  customer?: { name?: string; phone?: { number1?: string; number2?: string } };
  deliveryPerson?: {
    firstName?: string;
    lastName?: string;
    phone?: { number1?: string };
    hub?: { name?: string };
  };
}

function toParcelDetail(p: ZrParcel, tracking: string): ParcelDetail {
  const stateName = p.state?.name ?? "";
  const moved = algiersParts(p.lastStateUpdateAt ?? p.createdAt);

  // Their state-history endpoint holds the full journey; this endpoint gives
  // only where it is now. One entry keeps the Suivi board honest rather than
  // inventing steps we have not actually read.
  const activity: ParcelActivity[] = stateName
    ? [
        {
          date: moved.date,
          time: moved.time,
          status: stateName,
          station: p.deliveryAddress?.hubName ?? p.deliveryPerson?.hub?.name ?? "",
        },
      ]
    : [];

  // The gold. ZR's "situation" uses the same French phrases Ecotrack did
  // ("Ne répond pas 1", "Reporté"), and the Suivi board already turns those
  // into Darija alerts — so mapping situation → comment keeps the whole
  // rescue board alive across the migration.
  const sit = p.situation;
  const sitAt = algiersParts(p.lastSituationUpdateAt ?? p.lastStateUpdateAt);
  const comments: ParcelComment[] = sit?.name
    ? [
        {
          at: sitAt.date && sitAt.time ? `${sitAt.date} ${sitAt.time}` : "",
          reason: sit.name,
          text: sit.description && sit.description !== sit.name ? sit.description : "",
          station: p.deliveryAddress?.hubName ?? "",
          driver: [p.deliveryPerson?.firstName, p.deliveryPerson?.lastName].filter(Boolean).join(" "),
          by: "Livreur",
          postponedTo: null,
        },
      ]
    : [];

  const driver = [p.deliveryPerson?.firstName, p.deliveryPerson?.lastName]
    .filter(Boolean)
    .join(" ");

  return {
    tracking,
    status: stateName,
    globalStatus: globalStatusFrom(stateName, Boolean(p.isReturn)),
    currentStation: p.deliveryAddress?.hubName ?? p.deliveryPerson?.hub?.name ?? null,
    driverName: driver || null,
    driverPhone: p.deliveryPerson?.phone?.number1 ?? null,
    stopDesk: p.deliveryType ? /pickup/i.test(p.deliveryType) : null,
    montant: Math.round(Number(p.amount ?? 0)),
    tarifLivraison: Math.round(Number(p.deliveryPrice ?? 0)),
    tarifRetour: Math.round(Number(p.returnPrice ?? 0)),
    activity,
    comments,
  };
}

/**
 * Is the parcel in the office its customer collects from? ZR says "in an
 * office" (`confirme_au_bureau`) at the start of the trip as well as at the
 * end, so the state alone can't tell. A home parcel is never waiting at a
 * counter for its customer; a stop-desk one is when the office it is in is
 * the office it is going to. Null when ZR didn't give us both offices.
 */
function atDestinationOffice(p: ZrParcel): boolean | null {
  if (p.deliveryType && !/pickup/i.test(p.deliveryType)) return false;
  const here = p.lastLocationHubId;
  const goingTo = p.deliveryAddress?.hubId;
  return here && goingTo ? here === goingTo : null;
}

/** One GET per tracking number. Their own advice: use this, not the search. */
async function getParcel(
  cfg: ZrConfig,
  tracking: string
): Promise<{ ok: boolean; parcel?: ZrParcel; error?: string }> {
  const res = await zrFetch<ZrParcel>(cfg, `/parcels/${encodeURIComponent(tracking)}`);
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, parcel: res.data ?? {} };
}

/** ZR's parcel ids are UUIDs; its tracking numbers look like "16-UFK4S1E0A7-ZR". */
export const ZR_PARCEL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The tracking number of a parcel known only by its internal id.
 *
 * OrderDZ makes our ZR parcels and reports them by that id, but everything on
 * our side matches on the tracking number: the courier sync's search, the
 * money screens, and the number a person types into ZR's own app. Null when
 * ZR could not be asked (keys missing, ZR down) — the caller retries later.
 */
export async function zrTrackingNumberForParcelId(parcelId: string): Promise<string | null> {
  const cfgRes = readZrConfig();
  if (!cfgRes.ok) return null;
  const one = await getParcel(cfgRes.cfg, parcelId);
  return (one.ok && one.parcel?.trackingNumber) || null;
}

/** How many pages of our own parcels we will walk looking for a batch. */
const SEARCH_MAX_PAGES = 6;
const SEARCH_PAGE_SIZE = 1000;
/** Above this many misses we give up rather than fall back to one GET each. */
const SINGLE_FETCH_BUDGET = 5;

/**
 * Read many parcels at once.
 *
 * This used to be one GET per tracking number, sequentially. With 300 ZR
 * parcels that is 300 round trips: past the 60-second function limit, past
 * ZR's 200-per-minute cap, and because it ran to completion before the first
 * database write, the whole sync died before ANY order was updated —
 * Ecotrack's included.
 *
 * Now it pages our own parcel list, newest movement first, and matches
 * locally. One or two calls instead of hundreds.
 *
 * Deliberately NOT using a server-side trackingNumber filter: with no parcels
 * in the account I could not prove ZR honours one, and a filter that is
 * accepted but silently ignored looks exactly like a filter that works.
 * Matching locally is correct either way.
 */
async function getMany(
  trackings: string[]
): Promise<{ ok: boolean; error?: string; found: Record<string, ZrParcel> }> {
  const cfgRes = readZrConfig();
  if (!cfgRes.ok) return { ok: false, error: cfgRes.error, found: {} };

  const want = new Set(trackings.filter(Boolean));
  if (!want.size) return { ok: true, found: {} };

  const found: Record<string, ZrParcel> = {};

  for (let page = 1; page <= SEARCH_MAX_PAGES; page++) {
    const r = await zrFetch<{ items?: ZrParcel[]; hasNext?: boolean }>(
      cfgRes.cfg,
      "/parcels/search",
      {
        method: "POST",
        body: {
          pageNumber: page,
          pageSize: SEARCH_PAGE_SIZE,
          // Most recently moved first — exactly what the sync cares about, and
          // it means we usually find everything on page one.
          orderBy: ["lastStateUpdateAt desc"],
        },
        timeoutMs: 20_000,
      }
    );

    if (!r.ok) {
      // A real failure. Report it rather than returning a partial result that
      // looks like "these parcels have gone quiet".
      return { ok: false, error: r.error, found };
    }

    const items = r.data?.items ?? [];
    for (const p of items) {
      if (p.trackingNumber && want.has(p.trackingNumber)) found[p.trackingNumber] = p;
    }

    if (Object.keys(found).length === want.size) break;
    if (!r.data?.hasNext || items.length === 0) break;
    await new Promise((res) => setTimeout(res, 300));
  }

  // A handful still missing — perhaps archived, or outside the pages we walked.
  // Worth one GET each, but strictly bounded so this can never become the old
  // unbounded loop again.
  const missing = Array.from(want).filter((t) => !found[t]);
  if (missing.length > 0 && missing.length <= SINGLE_FETCH_BUDGET) {
    for (const t of missing) {
      const one = await getParcel(cfgRes.cfg, t);
      if (one.ok && one.parcel) found[t] = one.parcel;
      await new Promise((res) => setTimeout(res, 300));
    }
  }

  // ── DID WE ACCOUNT FOR EVERYTHING WE WERE ASKED ABOUT? ──
  // We were asked about N parcels and can only speak for M. To every caller
  // a parcel we did not find looks exactly like a parcel that has not moved
  // — which is how 50 boxes could go quiet for a week with a green sync.
  // Say it out loud. The partial result still flows back; only the clean
  // bill of health is withheld.
  const stillMissing = Array.from(want).filter((t) => !found[t]);
  if (stillMissing.length) {
    return {
      ok: false,
      error:
        `ZR: asked about ${want.size} parcels, could only account for ${Object.keys(found).length}. ` +
        `Unresolved: ${stillMissing.slice(0, 5).join(", ")}${stillMissing.length > 5 ? ` +${stillMissing.length - 5} more` : ""}`,
      found,
    };
  }

  return { ok: true, found };
}

// ─────────────────────────────────────────────────────────────
// WHAT IS THE OPEN CLAIM ON THIS PARCEL?
//
// ZR permits one open claim per parcel, whatever its category. So a refused
// return request only tells us SOMETHING is open — not that a return is.
// This looks at what it actually is.
//
// Read defensively on purpose: with no claims in the account yet the item
// shape is unproven, so rather than guess at field names both matches are
// exact UUID matches anywhere in the row. A parcel id and a category id are
// both 36-character GUIDs, so a false hit is not a realistic worry.
// ─────────────────────────────────────────────────────────────
const CLAIM_CATEGORY_NAMES: Record<string, string> = {
  [WORKFLOW.claimCategories.returnRequest]: "Demande de retour",
  [WORKFLOW.claimCategories.cancelOrder]: "Annulation de la commande",
  [WORKFLOW.claimCategories.lostParcel]: "Colis perdu",
  [WORKFLOW.claimCategories.damagedParcel]: "Colis endommage",
  [WORKFLOW.claimCategories.postpone]: "Report",
  [WORKFLOW.claimCategories.chase]: "Relance",
};

async function findOpenClaim(
  cfg: ZrConfig,
  parcelId: string
): Promise<{ searched: boolean; found: boolean; isReturn: boolean; category: string | null }> {
  // `searched: false` means we never got a usable answer. That is a THIRD
  // state and the caller must not read it as "no claim" — telling an agent to
  // go and close a claim that may not exist wastes her afternoon.
  const miss = { searched: false, found: false, isReturn: false, category: null };
  // Filter server-side AND match locally. With zero claims in the account we
  // could not prove the parcelId filter is honoured, and a filter that is
  // quietly ignored would hand us somebody else's claim.
  for (let page = 1; page <= 5; page++) {
    const res = await zrFetch<{ items?: unknown[]; hasNext?: boolean }>(cfg, "/claims/search", {
      method: "POST",
      body: { page, pageSize: 100, parcelId },
    });
    if (!res.ok || !Array.isArray(res.data?.items)) return miss;

    for (const item of res.data.items) {
      const blob = JSON.stringify(item ?? "");
      if (!blob.includes(parcelId)) continue;

      // Which category? Take the row's OWN category field where it has one.
      // Scanning the whole blob for the first known UUID walks
      // CLAIM_CATEGORY_NAMES in insertion order, and returnRequest is first —
      // so a row that merely mentions several categories would always read as
      // a return.
      const row = item as { categoryId?: string; category?: { id?: string }; status?: string; state?: string; closedAt?: string | null };
      const catId =
        row.categoryId ??
        row.category?.id ??
        (Object.keys(CLAIM_CATEGORY_NAMES).find((id) => blob.includes(id)) ?? null);

      // Is it actually OPEN? /claims/search returns closed ones too, and a
      // CLOSED return claim is not a return in progress — the box is not
      // coming back and nobody is working on it.
      const stateWord = String(row.status ?? row.state ?? "").toLowerCase();
      const looksClosed =
        Boolean(row.closedAt) ||
        ["closed", "resolved", "cancelled", "canceled", "rejected", "done", "termine", "ferme"]
          .some((w) => stateWord.includes(w));

      return {
        searched: true,
        found: true,
        isReturn: catId === WORKFLOW.claimCategories.returnRequest && !looksClosed,
        category: catId ? CLAIM_CATEGORY_NAMES[catId] : null,
      };
    }
    if (!res.data?.hasNext) break;
  }
  return { searched: true, found: false, isReturn: false, category: null };
}

// ─────────────────────────────────────────────────────────────
// ONE ORDER → ONE ZR PARCEL BODY.
//
// Lifted out of createParcel so the single send and the bulk send build
// byte-identical parcels. Two copies of this would drift, and a drift here
// is a box at the wrong address.
// ─────────────────────────────────────────────────────────────
type BuiltParcel = { ok: true; parcel: Record<string, unknown> } | { ok: false; error: string };

function buildZrParcel(order: OrderWithItems): BuiltParcel {
    const isOffice = order.deliveryType === "OFFICE";

    // The order carries the exact office the customer chose. Prefer it over
    // matching the commune name: ZR has three offices inside Oran commune, so
    // "Oran" is not an address — picking one for them is how someone ends up
    // driving across the city. Falls back to the commune for orders placed
    // before the office picker existed.
    //
    // Read defensively because the column is newer than the generated client;
    // it lands in the same `prisma db push` as `carrier`.
    const storedHub = (order as { officeHubId?: string | null }).officeHubId ?? null;
    // Re-check it here too. The order may have been edited since checkout —
    // an agent can change the wilaya without touching the hub id, and a hub
    // from the old wilaya would otherwise be sent through unquestioned, with
    // no wilaya field for ZR to cross-check it against.
    const chosenHub = storedHub && zrOfficeExists(order.wilayaCode, storedHub) ? storedHub : null;

    const target = isOffice
      ? chosenHub
        ? ({ ok: true, target: { kind: "pickup-point" as const, hubId: chosenHub } } as const)
        : resolveDesk(order.wilayaCode, order.officeCommune ?? "")
      // NO fallback to wilayaName. 53 of 54 wilaya names also name a commune
      // inside that wilaya, so the old `?? order.wilayaName` silently resolved
      // a missing commune to the provincial capital — a customer in Azazga
      // would get a parcel addressed to Tizi Ouzou city, accepted, with no
      // error anywhere. Failing loudly is the whole point of this resolver.
      : resolveHome(order.wilayaCode, order.commune ?? "");
    if (!target.ok) return { ok: false, error: `Address not usable on ZR: ${target.error}` };

    const phone1 = toInternationalDZ(order.customerPhone);
    if (!phone1) {
      return {
        ok: false,
        error: `Phone "${order.customerPhone}" is not a valid Algerian number — ZR needs +213 format`,
      };
    }
    const phone2 = toInternationalDZ(order.customerPhone2);

    const produit = order.items
      .map((i) => i.product.name + (i.quantity > 1 ? ` x${i.quantity}` : ""))
      .join(", ");
    // They cap description at 250 chars and forbid the pipe character.
    const description = (produit || "Curio").replace(/\|/g, "-").slice(0, 250);

    if (order.total > 150_000) {
      return { ok: false, error: `ZR caps a parcel at 150,000 DA; this one is ${order.total} DA` };
    }

    const parcel: Record<string, unknown> = {
      customer: {
        // A random GUID is explicitly allowed when the parcel is not tied to a
        // registered ZR customer, which is our case — our customers live in our DB.
        customerId: crypto.randomUUID(),
        name: order.customerName.slice(0, 100),
        phone: phone2 ? { number1: phone1, number2: phone2 } : { number1: phone1 },
      },
      orderedProducts: [
        {
          productName: description.slice(0, 100),
          // The LINE must add up to `amount` below, which is what the driver
          // collects. Using subtotal made the two disagree on every order
          // with a discount or a delivery fee — their slip would say 2,400
          // while the driver was told to take 2,850.
          unitPrice: order.total,
          quantity: 1,
          // "none" keeps stock entirely ours — we are not putting the catalogue
          // into ZR before the launch, so there is no productId to reference.
          stockType: "none",
        },
      ],
      deliveryType: isOffice ? "pickup-point" : "home",
      description,
      amount: order.total,
      externalId: String(order.orderNumber),
      // Without this the parcel lands in "commande_recue" and the hub will
      // NOT collect it — it sits in the flat looking shipped. We confirm our
      // own orders, so by the time we create a parcel it IS ready to go.
      // Id read from the live account's workflow; "pret_a_expedier" is one of
      // the few states a supplier is allowed to set (editableBy=3).
      stateId: WORKFLOW.states.readyToDispatch,
    };

    if (target.target.kind === "home") {
      parcel.deliveryAddress = {
        cityTerritoryId: target.target.cityTerritoryId,
        districtTerritoryId: target.target.districtTerritoryId,
        street: (order.address ?? "").slice(0, 250),
      };
    } else {
      parcel.hubId = target.target.hubId;
    }

    return { ok: true, parcel };
}

/** What ZR answers a bulk create with. */
interface BulkCreateResponse {
  successes?: { index: number; parcelId: string; trackingNumber: string; externalId: string }[];
  failures?: { index: number; errorCode: string; errorMessage: string; externalId: string }[];
}

export const zrexpressCarrier: Carrier = {
  id: "zrexpress",

  async createParcel(order: OrderWithItems): Promise<CreateResult> {
    const cfgRes = readZrConfig();
    if (!cfgRes.ok) return { success: false, error: cfgRes.error };

    const built = buildZrParcel(order);
    if (!built.ok) return { success: false, error: built.error };

    await throttleBulk();
    const res = await zrFetch<BulkCreateResponse>(cfgRes.cfg, "/parcels/bulk", {
      method: "POST",
      body: { parcels: [built.parcel] },
    });

    if (!res.ok) return { success: false, error: res.error, rawResponse: res.data };

    const fail = res.data?.failures?.[0];
    if (fail) {
      return { success: false, error: `ZR refused it: ${fail.errorMessage} (${fail.errorCode})`, rawResponse: res.data };
    }

    const win = res.data?.successes?.[0];
    if (!win?.trackingNumber) {
      return { success: false, error: "ZR accepted the parcel but returned no tracking number", rawResponse: res.data };
    }

    return { success: true, trackingCode: win.trackingNumber, rawResponse: res.data };
  },

  // ── MANY ORDERS, ONE CALL ──
  //
  // ZR caps bulk creates at 10 a minute per account, so our throttle waits
  // 6.5 s between them. Sending 20 orders as 20 single calls is 130 seconds
  // against a 10-second serverless timeout — the agent's page dies while
  // some parcels exist and some do not, and nothing tells her which.
  //
  // /parcels/bulk takes an array, which is the whole point of it. One call,
  // one throttle slot. Results come back keyed by externalId — our own order
  // number — because `index` is only meaningful against the array WE sent,
  // and orders that failed to build never entered it.
  async createParcels(orders: OrderWithItems[]): Promise<Record<number, CreateResult>> {
    const out: Record<number, CreateResult> = {};
    const cfgRes = readZrConfig();
    if (!cfgRes.ok) {
      for (const o of orders) out[o.orderNumber] = { success: false, error: cfgRes.error };
      return out;
    }

    const sending: { orderNumber: number; parcel: Record<string, unknown> }[] = [];
    for (const o of orders) {
      const built = buildZrParcel(o);
      if (!built.ok) out[o.orderNumber] = { success: false, error: built.error };
      else sending.push({ orderNumber: o.orderNumber, parcel: built.parcel });
    }
    if (!sending.length) return out;

    await throttleBulk();
    const res = await zrFetch<BulkCreateResponse>(cfgRes.cfg, "/parcels/bulk", {
      method: "POST",
      body: { parcels: sending.map((s) => s.parcel) },
    });

    if (!res.ok) {
      // The whole call failed, so NOTHING was created. Say that for every
      // order in it rather than leaving them looking untried.
      for (const s of sending) out[s.orderNumber] = { success: false, error: res.error, rawResponse: res.data };
      return out;
    }

    // Number("") is 0, not NaN — an empty externalId would be written to
    // out[0] and a real tracking code thrown away. Demand actual digits.
    const orderNo = (v: unknown): number | null =>
      /^\d+$/.test(String(v ?? "")) ? Number(v) : null;

    for (const f of res.data?.failures ?? []) {
      const n = orderNo(f.externalId);
      if (n !== null) {
        out[n] = { success: false, error: `ZR refused it: ${f.errorMessage} (${f.errorCode})`, rawResponse: f };
      }
    }
    for (const w of res.data?.successes ?? []) {
      // Fall back to the array position when ZR echoes no usable externalId:
      // a parcel that EXISTS must not be reported as a failure.
      const n = orderNo(w.externalId) ?? sending[w.index]?.orderNumber ?? null;
      if (n !== null && w.trackingNumber) {
        out[n] = { success: true, trackingCode: w.trackingNumber, rawResponse: w };
      }
    }

    // Anything ZR answered about neither way. Refusing to guess is the point:
    // a parcel may well exist, so the order must NOT be marked shipped with
    // no tracking code, and a human has to look.
    for (const s of sending) {
      if (!out[s.orderNumber]) {
        out[s.orderNumber] = {
          success: false,
          error: "ZR did not answer about this order in the bulk reply — check their panel before re-sending it.",
          rawResponse: res.data,
        };
      }
    }
    return out;
  },

  async fetchParcelDetails(trackings: string[]): Promise<DetailsResult> {
    const r = await getMany(trackings);
    const parcels: Record<string, ParcelDetail> = {};
    for (const [t, p] of Object.entries(r.found)) parcels[t] = toParcelDetail(p, t);
    return { ok: r.ok, error: r.error, parcels };
  },

  async fetchTrackingsInfo(trackings: string[]): Promise<InfoResult> {
    const r = await getMany(trackings);
    const info: Record<string, TrackingInfo> = {};
    for (const [t, p] of Object.entries(r.found)) {
      const d = toParcelDetail(p, t);
      info[t] = {
        status: d.status,
        // Ecotrack exposed a machine-readable activity code here; ZR has no
        // equivalent. It signals a failed attempt through `situation`, which
        // now travels in rawSituation so the sync can read it properly.
        lastActivityStatus: null,
        attempts: d.comments.map((c) => ({ text: c.reason, at: c.at || null, station: c.station || null })),
        driverName: d.driverName,
        driverPhone: d.driverPhone,
        stopDesk: d.stopDesk,
        carrier: "zrexpress",
        rawState: p.state?.name ?? null,
        rawSituation: p.situation?.name ?? p.situation?.slug ?? null,
        atDestinationOffice: atDestinationOffice(p),
        customerPhone: p.customer?.phone?.number1 ?? null,
        destinationHubId: p.deliveryAddress?.hubId ?? null,
        currentHubId: p.lastLocationHubId ?? null,
      };
    }
    return { ok: r.ok, error: r.error, info };
  },

  async fetchOrderStatuses(trackings: string[]): Promise<StatusResult> {
    const r = await getMany(trackings);
    const statuses: Record<string, string> = {};
    for (const [t, p] of Object.entries(r.found)) statuses[t] = p.state?.name ?? "";
    return { ok: r.ok, error: r.error, statuses, resolved: Object.keys(statuses).length };
  },

  async updateParcel(f: ParcelUpdateFields): Promise<SimpleResult> {
    // ── WHAT THIS ENDPOINT IS FOR ──
    //
    // The agent's «بدّلي المبلغ / العنوان» button. She uses it when the
    // customer gives a different address on the confirmation call, or when
    // the total changed after the parcel was already made.
    //
    // Two things were wrong here, both proved against the live API with
    // operations/zrexpress/tools/probe-edit-shapes.mjs:
    //
    //   1. /parcels/{id}/customer wants `phone` as a STRING. We were
    //      sending { number1 }. ZR replied 400 every single time, so no
    //      phone correction has ever reached them.
    //   2. The ADDRESS was never sent anywhere. We changed the name, the
    //      phone and the amount and returned success — while the box kept
    //      its original address. That is the one edit the button is named
    //      after.
    //
    // ZR locks the address once a parcel moves past ready-to-dispatch.
    // After that it needs a modification request their hub approves by
    // hand, which is a different thing with different rules — so when they
    // refuse, we say so plainly instead of pretending it worked.
    const cfgRes = readZrConfig();
    if (!cfgRes.ok) return { success: false, error: cfgRes.error };

    // ZR edits by parcel id, and we only hold the tracking number.
    const got = await getParcel(cfgRes.cfg, f.tracking);
    if (!got.ok || !got.parcel?.id) {
      return { success: false, error: got.error ?? `No ZR parcel found for ${f.tracking}` };
    }
    const id = got.parcel.id;

    const phone1 = toInternationalDZ(f.tel);
    if (!phone1) return { success: false, error: `Phone "${f.tel}" is not a valid Algerian number` };

    // ── 1. the address, but ONLY when it actually changed ──
    //
    // ZR locks the address once a parcel moves past ready-to-dispatch, and we
    // create every parcel AT ready-to-dispatch — so by the time an agent is
    // editing one, it is usually locked. Sending it unconditionally meant the
    // commonest edit of all ("the customer added a game, change the amount")
    // was refused for touching an address nobody asked to change, and the
    // amount never got sent at all.
    //
    // Only the caller knows whether she typed a new address.
    const warnings: string[] = [];
    const wilayaCode = String(f.wilaya ?? "").padStart(2, "0");
    const target = f.stopDesk
      ? resolveDesk(wilayaCode, f.commune ?? "")
      // No wilayaName fallback here either — see createParcel. A wilaya name
      // is not a commune, and 53 of 54 of them happen to match one.
      : resolveHome(wilayaCode, f.commune ?? "");
    if (!target.ok) {
      return { success: false, error: `Address not usable on ZR: ${target.error}` };
    }

    const addrBody: Record<string, unknown> =
      target.target.kind === "home"
        ? {
            parcelId: id,
            deliveryAddress: {
              // Both are NotEmpty-validated by ZR — sending one without the
              // other is a 400, which is how this was verified.
              cityTerritoryId: target.target.cityTerritoryId,
              districtTerritoryId: target.target.districtTerritoryId,
              street: (f.adresse ?? "").slice(0, 250),
            },
          }
        // A stop-desk parcel is addressed by its hub alone; ZR accepts the
        // body with hubId and nothing else.
        : { parcelId: id, hubId: target.target.hubId };

    const addr = await zrFetch(cfgRes.cfg, `/parcels/${id}/deliveryAddress`, {
      method: "PATCH",
      body: addrBody,
    });
    if (!addr.ok) {
      return {
        success: false,
        error: `ZR refused the address change: ${addr.error ?? "unknown"}`,
        rawResponse: addr.data,
      };
    }

    // ── 2. the name and the phone ──
    // From here on, something at ZR may ALREADY have changed. A bare
    // `success: false` makes the caller log "nothing happened" — and the
    // caller's own comment says that silent divergence is the 1,100 DA gap
    // this whole route exists to prevent. So past this point we report
    // success WITH a warning naming exactly what did and did not land.
    const addressApplied = f.addressChanged !== false;
    const applied: string[] = addressApplied ? ["العنوان"] : [];

    const res = await zrFetch(cfgRes.cfg, `/parcels/${id}/customer`, {
      method: "PATCH",
      body: { parcelId: id, name: f.client.slice(0, 100), phone: phone1 },
    });
    if (!res.ok) {
      if (!applied.length) return { success: false, error: res.error, rawResponse: res.data };
      return {
        success: true,
        warning: `تبدّل ${applied.join(" و ")} برك — الاسم و الهاتف ما تبدّلوش (${res.error ?? "?"}). عاودي.`,
        rawResponse: res.data,
      };
    }
    applied.push("الاسم و الهاتف");

    // ── 3. the amount ──
    if (f.montant && f.montant > 0) {
      if (f.montant > 150_000) {
        return {
          success: true,
          warning: `تبدّل ${applied.join(" و ")} — المبلغ ما تبدّلش: ZR ما يقبلش أكثر من 150,000 دج.`,
        };
      }
      const amt = await zrFetch(cfgRes.cfg, `/parcels/${id}/amount`, {
        method: "PATCH",
        body: { parcelId: id, amount: f.montant },
      });
      if (!amt.ok) {
        return {
          success: true,
          warning: `تبدّل ${applied.join(" و ")} برك — المبلغ ما تبدّلش (${amt.error ?? "?"}). عاودي، ضروري.`,
          rawResponse: amt.data,
        };
      }
    }

    // ── what we could NOT do ──
    // ZR's customer endpoint carries one phone number. A second one can only
    // go through a modification request their hub approves by hand. Saying
    // so is better than dropping it quietly, which is what we did before.
    if (f.tel2) warnings.push("ZR ما يقبلش تبديل الرقم الثاني من هنا — الرقم الأول برك تبدّل.");
    if (!addressApplied && f.adresse) {
      warnings.push("العنوان ما تبدّلش (ما طلبتيش تبديلو).");
    }

    return { success: true, warning: warnings.length ? warnings.join(" ") : undefined };
  },

  async askParcelReturn(tracking: string): Promise<SimpleResult> {
    // ── How "send it back" works on ZR ──
    //
    // Not a state change. Every return state in their workflow is
    // editableBy=2, which means admin only — a supplier cannot move a parcel
    // into one. Not a refund parcel either: that creates a NEW parcel and is
    // checked against our account balance.
    //
    // A supplier asks by opening a CLAIM of category «Demande de retour»
    // against the parcel. ZR's hub then drives the parcel through
    // attente_recuperation_fournisseur → recupere_par_fournisseur.
    //
    // So this call does not return the box by itself — it asks, and the
    // request lands in their queue. Track it with searchClaims.
    const cfgRes = readZrConfig();
    if (!cfgRes.ok) return { success: false, error: cfgRes.error };

    // Claims address a parcel by its UUID, not its tracking number.
    const got = await getParcel(cfgRes.cfg, tracking);
    if (!got.ok || !got.parcel?.id) {
      return { success: false, error: got.error ?? `No ZR parcel found for ${tracking}` };
    }

    const res = await zrFetch<{ id: string }>(cfgRes.cfg, "/claims", {
      method: "POST",
      body: {
        parcelId: got.parcel.id,
        categoryId: WORKFLOW.claimCategories.returnRequest,
        // Both are length-capped by ZR: title 2-100, description 2-500.
        title: `Retour ${got.parcel.externalId ?? tracking}`.slice(0, 100),
        description: (
          `Demande de retour pour le colis ${tracking}` +
          (got.parcel.externalId ? ` (commande ${got.parcel.externalId})` : "") +
          `. Demande envoyee automatiquement par la boutique Curio.`
        ).slice(0, 500),
      },
    });

    if (!res.ok) {
      const already =
        res.status === 400 &&
        JSON.stringify(res.data ?? "").includes("ClaimAlreadyExists");
      if (already) {
        // ZR allows ONE open claim per parcel — of ANY category. This
        // rejection does not say a return was already asked for. It might be
        // a chase, a postponement, a damage report. Treating it as "the
        // return is already open" is how a box never comes back while the
        // timeline records that we asked for it.
        const open = await findOpenClaim(cfgRes.cfg, got.parcel.id);

        // Only report success when we can POSITIVELY see an open return claim.
        // Anything else — a different category, a closed one, or a search we
        // could not complete — is a failure, because the alternative is a
        // timeline that says we asked for a box back that nobody is bringing.
        if (open.isReturn) {
          return {
            success: true,
            warning: "طلب الإرجاع كان مفتوح من قبل — ما عاودناش نطلبوه.",
            rawResponse: res.data,
          };
        }
        if (!open.searched) {
          return {
            success: false,
            error:
              "ZR says a claim is already open on this parcel, but we could not read which one. " +
              "The return was NOT requested — check the parcel in the ZR panel.",
            rawResponse: res.data,
          };
        }
        const what = open.category ? `«${open.category}»` : "another";
        return {
          success: false,
          error:
            `ZR already has an open ${what} claim on this parcel and allows only one at a time. ` +
            `The return was NOT requested. Close that claim in the ZR panel, then ask again.`,
          rawResponse: res.data,
        };
      }
      return { success: false, error: res.error, rawResponse: res.data };
    }

    return { success: true, rawResponse: res.data };
  },

  async deleteParcel(tracking: string): Promise<SimpleResult> {
    const cfgRes = readZrConfig();
    if (!cfgRes.ok) return { success: false, error: cfgRes.error };

    await throttleBulk();
    const res = await zrFetch(cfgRes.cfg, "/parcels/bulk/by-tracking-number", {
      method: "DELETE",
      body: { trackingNumbers: [tracking] },
    });
    if (!res.ok) return { success: false, error: res.error, rawResponse: res.data };
    return { success: true };
  },
};

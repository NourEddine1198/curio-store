import { db } from "@/lib/db";
import { carrierForExistingParcel, fetchParcelDetailsFor, fetchTrackingsInfoFor } from "@/lib/carrier";
import { mapZrStatus } from "@/lib/carrier/zr-status";
import type { TrackingInfo as EcotrackTrackingInfo, ParcelDetail } from "@/lib/carrier";
import { triageParcel } from "@/lib/suivi";
import { POST_SHIP_ACTIVE, SHIP_RANK, type StatusKey } from "@/lib/order-status";
import { isOrderDZManaged, orderDZManagedWhere } from "@/lib/orderdz";
import { ZR_PARCEL_ID_RE } from "@/lib/carrier/zrexpress-adapter";
import { alertOnce, notifyMode, queueDeliveryUpdate } from "@/lib/whatsapp-notify";

// Orders OrderDZ handles end to end: the OrderDZ status sync
// (src/lib/orderdz-sync.ts) follows them up to "confirmed" and records the ZR
// parcel OrderDZ made. OrderDZ itself never says more than "confirmed" — its
// parcel status stays empty while ZR delivers the box — so from there THIS sync
// reads ZR directly, exactly as for a parcel we made ourselves. The parcels are
// in Curio's own ZR account, so our keys can read them. The OrderDZ sync stops
// touching the status the moment this one moves it past "confirmed".
const NOT_ORDERDZ = { NOT: orderDZManagedWhere() };
const ORDERDZ_ZR = { ...orderDZManagedWhere(), carrier: "zrexpress" };
/** An OrderDZ order is still at one of these when its ZR parcel is first read. */
const HANDED_TO_ZR: StatusKey[] = ["CONFIRMED", "PROCESSING"];

/**
 * OrderDZ reports a parcel by ZR's internal id until the OrderDZ sync swaps it
 * for the tracking number. ZR is searched by tracking number, so an id would
 * just come back "not found" (and could spend the per-parcel fallback budget).
 */
function hasTrackingNumber(o: { trackingCode: string | null }): boolean {
  return !!o.trackingCode && !ZR_PARCEL_ID_RE.test(o.trackingCode);
}

// ─────────────────────────────────────────────────────────────
// TRACKING SYNC — the rescue loop.
// For every shipped order (we created the parcel, so we KNOW its
// exact tracking code), read Ecotrack's detailed tracking info and
// move the order through the delivery journey:
//   SHIPPED → OUT_FOR_DELIVERY / AT_STOPDESK → DELIVERED
//                                 ↘ DELIVERY_FAILED (agent calls!)
//                                 ↘ IN_RETURN → RETURNED
// Rules copied from OrderDZ's auto-tracking cron:
//   • exact tracking codes only (no fuzzy matching)
//   • never move BACKWARDS (a failed delivery stays visible until
//     a terminal outcome — the courier retrying doesn't hide it)
//   • courier failed-attempt texts land in the order timeline
// ─────────────────────────────────────────────────────────────

const WRITE_CAP = 200;
/**
 * WhatsApp queueing stops this long after the job started (60 s ceiling).
 * Generous on purpose: an update not queued now is lost for good (only NEW
 * moves queue anything), while the suivi cache pass after it catches up on
 * the next run.
 */
const WA_QUEUE_UNTIL_MS = 48_000;
/** With WhatsApp on, no NEW status move after this (see the status loop)... */
const WA_MOVES_UNTIL_MS = 35_000;
/** ...except the first few of each run, so a slow courier read can never freeze every parcel. */
const MIN_MOVES_PER_RUN = 10;
// Two separate caps, not one shared budget. A single slice over the
// concatenated list let the active parcels eat all of it, so once we pass
// ~250 in flight the delivered ones would never be cached — emptying the
// "they owe us money" bucket and freezing stale alerts on arrived boxes.
const ACTIVE_CACHE_CAP = 200;
const DELIVERED_CACHE_CAP = 80;

// French status → our status. Normalized: lowercase, accents stripped,
// spaces → underscores. ("Livré non encaissé" → "livre_non_encaisse")
function normalize(s: string): string {
  return (s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[\s-]+/g, "_")
    .trim();
}

export function mapEcotrackStatus(
  frStatus: string,
  lastActivity: string | null,
  deliveryType: "HOME" | "OFFICE"
): StatusKey | null {
  const s = normalize(frStatus);
  if (!s) return null;
  if (s.includes("annul")) return "CANCELLED";
  if (s.startsWith("livre") || s.startsWith("paiement") || s.startsWith("paye") || s.startsWith("encaisse")) return "DELIVERED";
  if (s.startsWith("retour")) {
    return s.includes("recu") || s.includes("archive") || s.includes("pret") ? "RETURNED" : "IN_RETURN";
  }
  if (s === "en_livraison") {
    if (lastActivity === "attempt_delivery") return "DELIVERY_FAILED";
    if (lastActivity === "livred") return "DELIVERED";
    return deliveryType === "OFFICE" ? "AT_STOPDESK" : "OUT_FOR_DELIVERY";
  }
  if (s.startsWith("suspend")) return "DELIVERY_FAILED";
  // ── The split ──
  // SHIPPED must mean one thing only: we handed it over and the courier has
  // not come for it yet. Everything they have ACCEPTED and are moving is
  // IN_TRANSIT. Collapsing the two hid #728 and #741 — parcels sitting at
  // "Prêt à expédier" for ten and eleven days, uncollected, looking exactly
  // like the fourteen made yesterday.
  if (
    s.includes("preparation") || s.includes("preparer") ||
    s.includes("expedier") || s.includes("ramassage")
  ) return "SHIPPED";
  if (s.startsWith("vers_") || s.includes("hub") || s.includes("stock") || s.includes("recu_par")) {
    return "IN_TRANSIT";
  }
  return null; // unknown — leave the order alone, report it
}

export interface TrackingSyncReport {
  ok: boolean;
  error?: string;
  scanned: number;
  resolved: number;
  changed: number;
  courierNotes: number;
  /** parcels whose suivi cache was written (phase 2) */
  parcelsCached: number;
  /** parcels the board will flag red */
  needAction: number;
  byStatus: Record<string, number>;
  unknownStatuses: string[];
  /** WhatsApp updates queued for the customer (sent by the whatsapp job) */
  waQueued: number;
  /** status moves whose WhatsApp update was dropped because the job ran out of time */
  waSkippedForTime: number;
  /** WhatsApp on: parcels left unmoved for the next run, so each move keeps its message. */
  movesLeftForNextRun: boolean;
  ranAt: string;
}

// ─────────────────────────────────────────────────────────────
// SUIVI CACHE — mirror Ecotrack's side of each live parcel into
// ParcelTracking, so «فتح» opens instantly and the Suivi board can
// actually QUERY delivery trouble instead of asking Ecotrack per row.
//
// Runs after the status pass. NOTE: this is a SECOND pass over Ecotrack —
// it re-hits /get/trackings/info and additionally crawls the paginated list
// endpoint, so it roughly doubles the run's outbound calls. Kept separate
// because the status pass must commit even if this half is cut short.
// Best-effort by design: if this throws, the status sync above has already
// committed and must not be rolled back by a cache miss.
// ─────────────────────────────────────────────────────────────
async function cacheParcels(
  orders: { id: string; trackingCode: string | null; carrier?: string | null; shippedAt?: Date | null }[],
  report: TrackingSyncReport
): Promise<void> {
  const trackings = orders.map((o) => o.trackingCode!).filter(Boolean);
  if (!trackings.length) return;

  // Split by courier — this batch can hold both during the migration.
  const res = await fetchParcelDetailsFor(orders);
  // Same reasoning as the status pass: one courier failing must not throw
  // away the other's answers. Cache what came back and note the failure.
  if (!res.ok) {
    console.error("suivi cache: a courier read failed —", res.error);
    if (!Object.keys(res.parcels).length) return;
  }

  const byTracking = new Map(orders.map((o) => [o.trackingCode!, o]));

  for (const [tracking, p] of Object.entries(res.parcels) as [string, ParcelDetail][]) {
    const src = byTracking.get(tracking);
    const t = triageParcel(p, new Date(), src?.shippedAt ?? null);
    const data = {
      orderId: src?.id ?? null,
      // Stamp WHOSE word `status` is. Derived from the same function that
      // decided who to ASK, so the label can never disagree with the source.
      // Without it, finance reads ZR's `recouvert` (already paid) with
      // Ecotrack's dictionary and reports settled money as money lost.
      carrier: src ? carrierForExistingParcel(src) : null,
      status: p.status,
      globalStatus: p.globalStatus,
      currentStation: p.currentStation,
      driverName: p.driverName,
      driverPhone: p.driverPhone,
      stopDesk: p.stopDesk,
      montant: p.montant,
      tarifLivraison: p.tarifLivraison,
      tarifRetour: p.tarifRetour,
      activity: p.activity as unknown as object,
      comments: p.comments as unknown as object,
      attemptCount: t.attemptCount,
      lastMoveAt: t.lastMoveAt,
      lastCommentAt: t.lastCommentAt,
      postponedTo: t.postponedTo,
      alertLevel: t.level,
      alertReason: t.reason || null,
      syncedAt: new Date(),
    };

    // Read-then-write, never upsert: upsert opens a transaction and the
    // Neon HTTP driver has none ("Transactions are not supported").
    // One bad parcel must not abort the batch. `orderId` is @unique, so a
    // re-shipped order (a second tracking code) makes create throw P2002 —
    // and an uncaught throw here would stop the cache at the same row on
    // every future run, silently and forever.
    try {
      const existing = await db.parcelTracking.findUnique({ where: { trackingCode: tracking }, select: { id: true } });
      if (existing) {
        await db.parcelTracking.update({ where: { id: existing.id }, data });
      } else {
        if (data.orderId) {
          // Release the claim from any older parcel for this order.
          const stale = await db.parcelTracking.findUnique({ where: { orderId: data.orderId }, select: { id: true } });
          if (stale) await db.parcelTracking.update({ where: { id: stale.id }, data: { orderId: null } });
        }
        await db.parcelTracking.create({ data: { trackingCode: tracking, ...data } });
      }
      report.parcelsCached += 1;
      if (t.level === "act") report.needAction += 1;
    } catch (err) {
      console.error(`suivi cache: parcel ${tracking} failed`, err);
    }
  }
}

export async function runTrackingSync(): Promise<TrackingSyncReport> {
  const startedAt = Date.now();
  const ranAt = new Date().toISOString();
  const report: TrackingSyncReport = {
    ok: true, scanned: 0, resolved: 0, changed: 0, courierNotes: 0,
    parcelsCached: 0, needAction: 0,
    byStatus: {}, unknownStatuses: [], waQueued: 0, waSkippedForTime: 0, movesLeftForNextRun: false, ranAt,
  };
  // Switched off = nothing collected, nothing queued, no extra reads.
  const waOn = notifyMode() !== "off";
  const waCandidates: { o: { id: string; shippedAt: Date | null; status: string }; mapped: string; info: EcotrackTrackingInfo }[] = [];

  // Parcels with a known tracking code from the last 180 days — wide on
  // purpose: Ecotrack still answers old codes, so this also heals the
  // pre-cutover backlog of orders stuck at SHIPPED (verified: it returned
  // a March parcel's true outcome). Terminal orders drop out of the scan
  // once frozen, so the window costs nothing after the first pass.
  const since = new Date(Date.now() - 180 * 86400000);
  const orders = (await db.order.findMany({
    where: {
      trackingCode: { not: null },
      AND: [
        { OR: [{ shippedAt: { gte: since } }, { shippedAt: null, createdAt: { gte: since } }] },
        {
          OR: [
            { status: { in: POST_SHIP_ACTIVE as never }, ...NOT_ORDERDZ },
            { status: { in: [...HANDED_TO_ZR, ...POST_SHIP_ACTIVE] as never }, ...ORDERDZ_ZR },
          ],
        },
      ],
    },
    select: {
      id: true, orderNumber: true, status: true, trackingCode: true, carrier: true,
      deliveryType: true, deliveredAt: true, returnedAt: true, shippedAt: true,
      externalId: true, assignedAgentId: true, createdAt: true,
    },
    orderBy: { shippedAt: "desc" },
    take: 500,
  })).filter(hasTrackingNumber);
  report.scanned = orders.length;
  if (!orders.length) return report;

  const eco = await fetchTrackingsInfoFor(orders);
  // Do NOT abort on a bad read. During the migration a batch is mixed, so one
  // courier failing used to throw away the OTHER courier's answers that are
  // sitting right here — a ZR hiccup froze every Ecotrack parcel too. Record
  // the failure, then get on with whatever did come back.
  if (!eco.ok) {
    report.ok = false;
    report.error = eco.error;
    console.error("tracking sync: a courier read failed —", eco.error);
  }
  report.resolved = Object.keys(eco.info).length;

  let writes = 0;
  for (const o of orders) {
    if (writes >= WRITE_CAP) break;
    // With WhatsApp on, a move and its message travel together. Past this
    // point the remaining parcels wait for the next run (30 min), where they
    // move WITH their message, instead of moving now and their message being
    // squeezed out by the queue's time limit below (lost for good).
    if (waOn && writes >= MIN_MOVES_PER_RUN && Date.now() - startedAt > WA_MOVES_UNTIL_MS) {
      report.movesLeftForNextRun = true;
      console.warn("tracking sync: stopped moving parcels early so their WhatsApp updates fit; the rest move next run");
      break;
    }
    const info: EcotrackTrackingInfo | undefined = eco.info[o.trackingCode!];
    if (!info) continue;

    // Each courier gets its OWN mapper. They do not share a vocabulary:
    // Ecotrack says «Livré», ZR says `livre`; ZR's `reinjecte_dans_stock` is a
    // box back on our shelf, which Ecotrack's rules read as "in transit".
    // Dispatching here is what stopped 13 of ZR's 22 states mapping wrongly.
    const mapped =
      info.carrier === "zrexpress"
        ? mapZrStatus({
            state: info.rawState,
            situation: info.rawSituation,
            // ZR's own home/stop-desk flag wins over ours: OrderDZ's agents
            // switch it on the call (#1291: office on our side, door at ZR).
            deliveryType: info.stopDesk == null ? (o.deliveryType as "HOME" | "OFFICE") : info.stopDesk ? "OFFICE" : "HOME",
            atDestinationOffice: info.atDestinationOffice,
          })
        : mapEcotrackStatus(info.status, info.lastActivityStatus, o.deliveryType as "HOME" | "OFFICE");
    if (!mapped) {
      // "" is a status too — and the most alarming one. It means the courier
      // sent a parcel row with no state on it at all, which would otherwise
      // leave every parcel silent behind a perfectly green sync.
      const seen = info.status || "(blank — the courier sent no state)";
      if (!report.unknownStatuses.includes(seen)) report.unknownStatuses.push(seen);
      continue;
    }

    // ── courier failed-attempt texts → timeline (deduped) ──
    if (info.attempts.length) {
      const existingNotes = new Set(
        (await db.orderEvent.findMany({
          where: { orderId: o.id, kind: "courier" },
          select: { note: true },
        })).map((e) => e.note || "")
      );
      for (const a of info.attempts) {
        const note = `${a.text}${a.station ? ` — ${a.station}` : ""}${a.at ? ` (${a.at})` : ""}`;
        if (existingNotes.has(note)) continue;
        await db.orderEvent.create({ data: { orderId: o.id, kind: "courier", note, actor: carrierForExistingParcel(o) } });
        existingNotes.add(note);
        report.courierNotes += 1;
      }
    }

    // ── status move (never backwards) ──
    if (mapped === o.status) continue;
    const oldRank = SHIP_RANK[o.status] ?? 0;
    const newRank = SHIP_RANK[mapped] ?? 0;
    // Except while a ZR parcel is still on the move (shipped → in transit →
    // out for delivery / at the office): ZR's workflow genuinely goes from an
    // office back onto the road (`confirme_au_bureau` → `vers_wilaya`), so its
    // current word wins. A failure, a return or a delivery still never undoes.
    // Outside that, never backwards, and no shuffling within failure/return.
    const zrStillMoving = info.carrier === "zrexpress" && oldRank <= 3 && newRank <= 3;
    if (!zrStillMoving && (newRank < oldRank || (newRank === oldRank && oldRank >= 3))) continue;

    // An OrderDZ order is picked up at "confirmed": its first word from ZR is
    // the moment it counts as shipped (the dashboard reads shippedAt).
    const handover = isOrderDZManaged(o) && HANDED_TO_ZR.includes(o.status as StatusKey);
    const data: Record<string, unknown> = { status: mapped };
    if (handover && !o.shippedAt) data.shippedAt = new Date();
    if (mapped === "DELIVERED" && !o.deliveredAt) data.deliveredAt = new Date();
    if (mapped === "RETURNED" && !o.returnedAt) data.returnedAt = new Date();

    // Guard: only move if STILL in an active post-ship status (or, for an
    // OrderDZ order, still at the status it was handed over in — if OrderDZ
    // cancelled it in the meantime, leave it cancelled). Read-then-update (not
    // updateMany — updateMany opens a transaction under the Neon HTTP driver
    // and dies with "Transactions are not supported").
    const fresh = await db.order.findUnique({ where: { id: o.id }, select: { status: true } });
    if (!fresh) continue;
    const stillMovable =
      POST_SHIP_ACTIVE.includes(fresh.status as StatusKey) || (handover && fresh.status === o.status);
    if (!stillMovable) continue;
    await db.order.update({ where: { id: o.id }, data });
    await db.orderEvent.create({
      data: { orderId: o.id, kind: "status", status: mapped, actor: carrierForExistingParcel(o), note: info.status || undefined },
    });
    report.changed += 1;
    report.byStatus[mapped] = (report.byStatus[mapped] || 0) + 1;
    writes += 1;

    // WhatsApp update for the customer: noted here, queued after the loop
    // (see below). `o.status` is still the status BEFORE this move.
    if (waOn) waCandidates.push({ o, mapped, info });
  }

  // Remember when we last ran (rate-limits the agent's refresh button).
  // Stamped BEFORE the cache pass on purpose: the cache is the slow half, and
  // if the function is killed at its 60s ceiling an unwritten stamp would
  // leave the rate limit permanently disengaged, so every agent click would
  // relaunch the whole job.
  // NOT an upsert — upsert opens a transaction and the Neon HTTP driver
  // has none ("Transactions are not supported in HTTP mode").
  const stamp = await db.siteSetting.findUnique({ where: { key: "trackingSyncLastRunAt" } });
  if (stamp) await db.siteSetting.update({ where: { key: "trackingSyncLastRunAt" }, data: { value: ranAt } });
  else await db.siteSetting.create({ data: { key: "trackingSyncLastRunAt", value: ranAt } });

  // ── WhatsApp updates for the customers ──
  // Only QUEUED here (one row each); the whatsapp job sends them a few
  // minutes later. Done AFTER every status move is saved, and with its own
  // time limit: each one costs a few reads, and on a busy morning they must
  // never push this job past its 60 s ceiling. Best-effort: a WhatsApp
  // problem never undoes or stalls a status move.
  for (let i = 0; i < waCandidates.length; i++) {
    if (Date.now() - startedAt > WA_QUEUE_UNTIL_MS) {
      report.waSkippedForTime = waCandidates.length - i;
      console.warn(`whatsapp: ${report.waSkippedForTime} delivery update(s) not queued, the tracking job ran out of time`);
      break;
    }
    const c = waCandidates[i];
    try {
      if ((await queueDeliveryUpdate(c.o, c.mapped, c.info)) === "queued") report.waQueued += 1;
    } catch (err) {
      console.error("whatsapp queue failed (status sync unaffected):", err);
    }
  }
  if (report.waSkippedForTime > 0) {
    await alertOnce(
      "waAlertQueueAt",
      `⚠️ WhatsApp delivery updates: ${report.waSkippedForTime} parcel move(s) were NOT queued (the tracking job ran out of time). Those customers get no update for that move.`
    );
  }

  // ── suivi cache (phase 2) ──
  // Live parcels PLUS recently delivered ones: a delivered parcel still
  // matters while Ecotrack is holding our cash ("Livre encaissé non payé"),
  // and it is also the only chance to re-triage a row whose alert would
  // otherwise stay red forever after the box arrived.
  // Each group gets its OWN cap — a single shared slice let the active list
  // eat the whole budget, starving the delivered ones completely.
  // Best-effort: a failure here must not undo the status work above.
  try {
    const recentlyDelivered = (await db.order.findMany({
      where: {
        status: { in: ["DELIVERED", "RETURNED"] as never },
        trackingCode: { not: null },
        shippedAt: { gte: new Date(Date.now() - 45 * 86400000) },
        OR: [NOT_ORDERDZ, ORDERDZ_ZR],
      },
      select: { id: true, trackingCode: true, carrier: true, shippedAt: true },
      orderBy: { shippedAt: "desc" },
      take: DELIVERED_CACHE_CAP,
    })).filter(hasTrackingNumber);
    await cacheParcels(
      [...orders.slice(0, ACTIVE_CACHE_CAP), ...recentlyDelivered],
      report
    );
  } catch (err) {
    console.error("suivi cache failed (status sync unaffected):", err);
  }

  return report;
}

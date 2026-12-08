// ─────────────────────────────────────────────────────────────
// OrderDZ STATUS SYNC — the store asks OrderDZ where each of its orders is.
//
// Since 30 Nov 2026 OrderDZ confirms every order and ships it (ZR Express,
// from Curio's own ZR account connected inside OrderDZ). OrderDZ never calls
// us back, so without this the store would be blind from checkout onwards:
// no confirmations, no cancellations (stock never returned to the shelf), no
// tracking number, no delivered/returned for the dashboard and /finance.
//
// OrderDZ answers GET /api/v1/orders/{our order number} with its own status
// and the parcel (courier + tracking). This maps that status onto ours and
// applies it the way /admin does — same dates, same stock rule — and records
// the tracking number. Read-only towards OrderDZ: it never changes anything
// there.
//
// It owns ONLY the orders in orderDZManagedWhere() (sent to OrderDZ, no agent,
// placed after OrderDZ's first era), and only UNTIL THE BOX LEAVES. OrderDZ
// never reports anything after "confirmed" (2 Dec 2026: 21 parcels checked,
// its parcel status empty on every one, while ZR had three delivered). So once
// OrderDZ has made the ZR parcel, the courier tracking sync reads ZR directly
// and moves the order on; from the first post-ship status, this sync leaves
// the status alone, so the two never fight over one order.
//
// OrderDZ reports the parcel by ZR's internal id (a UUID). We store ZR's
// tracking number instead — the courier sync, the money screens and ZR's own
// app all work on that.
//
// What it does NOT do: rewrite an order's lines. If OrderDZ's agent changed
// the order on the call (an upsell, a different delivery price), the totals
// stop matching; that is flagged once on the order and on Telegram, and the
// owner fixes the lines in /admin, so stock is never guessed.
// ─────────────────────────────────────────────────────────────

import { db } from "./db";
import { stockMove, type StatusKey } from "./order-status";
import { moveStock, linesFromItems } from "./stock";
import { sendTelegram } from "./telegram";
import { fetchOrderDZOrder, orderDZManagedWhere, type OrderDZOrderView } from "./orderdz";
import { ZR_PARCEL_ID_RE, zrTrackingNumberForParcelId } from "./carrier/zrexpress-adapter";
import { queueDeliveryUpdate } from "./whatsapp-notify";

/** OrderDZ's order statuses (its OrderController $statusList) → ours. */
export const ORDERDZ_STATUS_MAP: Record<string, StatusKey> = {
  pending: "PENDING",
  "under-confirmation": "PENDING",
  "no-answer": "NO_ANSWER",
  "postponed-not-confirmed": "CALLBACK",
  confirmed: "CONFIRMED",
  "confirmed-postponed": "CONFIRMED",
  "confirmed-not-shipped": "CONFIRMED",
  "in-preparation": "CONFIRMED",
  "ready-to-ship": "CONFIRMED",
  "shipping-delayed": "CONFIRMED",
  shipped: "SHIPPED",
  "shipped-postponed": "SHIPPED",
  "out-for-delivery": "OUT_FOR_DELIVERY",
  "in-stopdesk": "AT_STOPDESK",
  "no-answer-for-delivery": "DELIVERY_FAILED",
  "no-answer-for-stopdesk": "DELIVERY_FAILED",
  "in-return": "IN_RETURN",
  delivered: "DELIVERED",
  returned: "RETURNED",
  canceled: "CANCELLED",
  wrong: "WRONG",
  duplicated: "DUPLICATE",
  expired: "EXPIRED",
};

// Still moving: checked on every run.
const LIVE: StatusKey[] = [
  "PENDING", "NO_ANSWER", "CALLBACK", "CONFIRMED", "PROCESSING",
  "SHIPPED", "IN_TRANSIT", "OUT_FOR_DELIVERY", "AT_STOPDESK", "DELIVERY_FAILED", "IN_RETURN",
];
// Dead, but OrderDZ can still revive them (an expired order confirmed on a
// later call): checked for a week, then left alone. DELIVERED / RETURNED are
// final and never checked again.
const DEAD: StatusKey[] = ["CANCELLED", "EXPIRED", "WRONG", "DUPLICATE"];
const DEAD_WATCH_MS = 7 * 24 * 60 * 60 * 1000;
const POST_SHIP: StatusKey[] = [
  "SHIPPED", "IN_TRANSIT", "OUT_FOR_DELIVERY", "AT_STOPDESK", "DELIVERY_FAILED", "DELIVERED", "IN_RETURN", "RETURNED",
];

const MAX_ORDERS = 400;
const PARALLEL = 8;
const TIME_BUDGET_MS = 45_000; // the route's ceiling is 60 s

export interface OrderDZSyncReport {
  ok: boolean;
  scanned: number;
  checked: number;
  changed: number;
  byStatus: Record<string, number>;
  trackingSet: number;
  flagged: number;
  notFound: number;
  errors: number;
  unknownStatuses: string[];
  stoppedEarly: boolean;
}

function carrierFrom(company: string | null): "zrexpress" | "ecotrack" | null {
  if (!company) return null;
  if (/zr/i.test(company)) return "zrexpress";
  if (/anderson|ecotrack/i.test(company)) return "ecotrack";
  return null;
}

/** Write a flag on the order once; true if it is new (so it is worth a message). */
async function flagOnce(orderId: string, note: string): Promise<boolean> {
  const seen = await db.orderEvent.findFirst({ where: { orderId, kind: "orderdz", note }, select: { id: true } });
  if (seen) return false;
  await db.orderEvent.create({ data: { orderId, kind: "orderdz", actor: "orderdz", note } });
  return true;
}

export async function runOrderDZSync(): Promise<OrderDZSyncReport> {
  const started = Date.now();
  const report: OrderDZSyncReport = {
    ok: true, scanned: 0, checked: 0, changed: 0, byStatus: {}, trackingSet: 0,
    flagged: 0, notFound: 0, errors: 0, unknownStatuses: [], stoppedEarly: false,
  };

  const orders = await db.order.findMany({
    where: {
      ...orderDZManagedWhere(),
      OR: [
        { status: { in: LIVE as never } },
        { status: { in: DEAD as never }, createdAt: { gte: new Date(Date.now() - DEAD_WATCH_MS) } },
      ],
    },
    select: {
      id: true, orderNumber: true, status: true, total: true, trackingCode: true, carrier: true,
      confirmedAt: true, shippedAt: true, deliveredAt: true, returnedAt: true,
      items: { select: { quantity: true, product: { select: { slug: true } } } },
    },
    // Least recently touched first, so a long list rotates across runs.
    orderBy: { updatedAt: "asc" },
    take: MAX_ORDERS,
  });
  report.scanned = orders.length;
  if (!orders.length) return report;

  const alerts: string[] = [];

  for (let i = 0; i < orders.length; i += PARALLEL) {
    if (Date.now() - started > TIME_BUDGET_MS) {
      report.stoppedEarly = true;
      break;
    }
    const batch = orders.slice(i, i + PARALLEL);
    const answers = await Promise.all(batch.map((o) => fetchOrderDZOrder(o.orderNumber)));

    for (let j = 0; j < batch.length; j++) {
      const o = batch[j];
      const a = answers[j];
      if (!a.ok) {
        if (a.notFound) {
          report.notFound += 1;
          if (await flagOnce(o.id, "OrderDZ ما لقاش هاذ الطلب عندو (ممكن تمسح). لازم يتبعث من جديد من /admin.")) {
            report.flagged += 1;
            alerts.push(`#${o.orderNumber}: OrderDZ does not have this order (deleted there, or it never arrived) - resend it from /admin`);
          }
        } else {
          report.errors += 1;
          report.ok = false;
        }
        continue;
      }
      report.checked += 1;
      try {
        await applyOne(o, a.order, report, alerts);
      } catch (error) {
        console.error(`[OrderDZ sync] #${o.orderNumber} failed:`, error);
        report.errors += 1;
        report.ok = false;
      }
    }
  }

  if (alerts.length) {
    await sendTelegram(`OrderDZ sync - ${alerts.length} order(s) need you:\n${alerts.slice(0, 20).join("\n")}`);
  }
  return report;
}

type ScannedOrder = {
  id: string; orderNumber: number; status: string; total: number;
  trackingCode: string | null; carrier: string | null;
  confirmedAt: Date | null; shippedAt: Date | null; deliveredAt: Date | null; returnedAt: Date | null;
  items: { quantity: number; product: { slug: string } | null }[];
};

async function applyOne(o: ScannedOrder, dz: OrderDZOrderView, report: OrderDZSyncReport, alerts: string[]) {
  const data: Record<string, unknown> = {};

  // ── The parcel: OrderDZ created it (ZR Express from Curio's account) ──
  let tracking = dz.parcel?.tracking || null;
  const carrier = carrierFrom(dz.parcel?.company || null);
  if (tracking && carrier === "zrexpress" && ZR_PARCEL_ID_RE.test(tracking)) {
    // Swap ZR's internal id for its tracking number — once. If a tracking
    // number is already stored, keep it rather than ask ZR on every run. If ZR
    // can't be asked right now, keep the id: the order still shows a parcel
    // (so nobody makes a second one) and the next run tries again.
    const alreadyTranslated = !!o.trackingCode && !ZR_PARCEL_ID_RE.test(o.trackingCode);
    tracking = alreadyTranslated ? o.trackingCode : (await zrTrackingNumberForParcelId(tracking)) || tracking;
  }
  if (tracking && tracking !== o.trackingCode) {
    data.trackingCode = tracking;
    if (carrier) data.carrier = carrier;
    report.trackingSet += 1;
  }

  // ── The status ──
  // Once the courier sync has moved the order past "confirmed", ZR is the one
  // that knows where the box is; OrderDZ would still say "confirmed" and drag
  // the order backwards.
  const courierOwnsIt = POST_SHIP.includes(o.status as StatusKey);
  const mapped = ORDERDZ_STATUS_MAP[dz.status];
  if (!mapped) {
    if (dz.status && report.unknownStatuses.indexOf(dz.status) === -1) report.unknownStatuses.push(dz.status);
  } else if (mapped !== o.status && !courierOwnsIt) {
    data.status = mapped;
    const now = new Date();
    // A parcel can only exist for a confirmed order, so an order seen for the
    // first time already shipped (two calls between two runs) still gets its
    // confirmation time — the dashboard's confirm rate counts confirmedAt.
    if ((mapped === "CONFIRMED" || POST_SHIP.includes(mapped)) && !o.confirmedAt) data.confirmedAt = now;
    if (POST_SHIP.includes(mapped) && !o.shippedAt) data.shippedAt = now;
    if (mapped === "DELIVERED" && !o.deliveredAt) data.deliveredAt = now;
    if (mapped === "RETURNED" && !o.returnedAt) data.returnedAt = now;
  }

  if (Object.keys(data).length) {
    // Read-then-update guard (no updateMany: the Neon HTTP driver has no
    // transactions). If someone changed the status since we read it, leave
    // this order for the next run rather than overwrite their move.
    const fresh = await db.order.findUnique({ where: { id: o.id }, select: { status: true } });
    if (!fresh || fresh.status !== o.status) return;
    await db.order.update({ where: { id: o.id }, data });

    if (data.status) {
      const move = stockMove(o.status, String(data.status));
      if (move) await moveStock(linesFromItems(o.items), move);
      await db.orderEvent.create({
        data: { orderId: o.id, kind: "status", status: String(data.status), actor: "orderdz", note: `OrderDZ: ${dz.status}` },
      });
      report.changed += 1;
      report.byStatus[String(data.status)] = (report.byStatus[String(data.status)] || 0) + 1;

      // WhatsApp update, when OrderDZ saw the parcel move before our own
      // tracking sync did (that sync would then find nothing new and send
      // nothing). OrderDZ ships with ZR, and gives no office detail, so a
      // "ready at the office" is NOT sent from here: we only say that when ZR
      // itself confirms the customer's own office. Best-effort, never blocks.
      try {
        await queueDeliveryUpdate({ id: o.id, shippedAt: o.shippedAt }, String(data.status), {
          status: dz.status, lastActivityStatus: null, attempts: [], driverName: null, driverPhone: null,
          stopDesk: null, carrier: "zrexpress", rawState: null, rawSituation: dz.status, atDestinationOffice: null,
        });
      } catch (err) {
        console.error("whatsapp queue failed (OrderDZ sync unaffected):", err);
      }
    }
    if (data.trackingCode) {
      await db.orderEvent.create({
        data: {
          orderId: o.id, kind: "courier", actor: "orderdz",
          note: `OrderDZ بعث الطرد: ${dz.parcel?.company || "?"} · ${tracking}`,
        },
      });
    }
  }

  // ── Did OrderDZ's agent change the order on the call? ──
  if (dz.total != null && Math.round(dz.total) !== Math.round(o.total)) {
    const note = `OrderDZ بدّل الطلب: الإجمالي عندهم ${dz.total} دج، عندنا ${o.total} دج. صلّح السلعة من /admin.`;
    if (await flagOnce(o.id, note)) {
      report.flagged += 1;
      alerts.push(`#${o.orderNumber}: OrderDZ total ${dz.total} DA vs ours ${o.total} DA - fix the lines in /admin`);
    }
  }
}

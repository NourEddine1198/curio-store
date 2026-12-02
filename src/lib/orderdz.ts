/**
 * OrderDZ Integration — Auto-send orders to confirmation company
 *
 * WHAT THIS DOES: When a customer places an order on curiodz.com, this
 * automatically sends the order to OrderDZ so they can call the customer
 * and confirm it (COD confirmation). Like auto-forwarding an order to
 * your call center receptionist.
 *
 * API: https://orderdz.com/api/v1/orders/create
 * Auth: Bearer token
 *
 * WHO CALLS THE CUSTOMER (30 Nov 2026): while OrderDZ is on (see
 * orderDZEnabled — ON by default since 2 Dec 2026), a new
 * order is left UNASSIGNED in our store and only OrderDZ calls. Ikram's board
 * shows only orders assigned to her, so she never sees it — no double call.
 * Anything OrderDZ does not take (refused, down, timed out) is handed straight
 * to the default agent by handOrderToAgent(), with a Telegram alert.
 */

import { db } from "./db";
import { resolveDefaultAgentId } from "./agent-routing";
import { sendTelegram } from "./telegram";

/**
 * The one switch: are new orders confirmed by OrderDZ?
 *
 * ON BY DEFAULT since 2 Dec 2026. Nounouti decided on 30 Nov that OrderDZ
 * confirms every order, but the switch was a Netlify variable that had to be
 * added by hand — it never was, so for two days every order waited in /admin
 * and he pushed each one with the button. Now the code says "on", and the
 * Netlify variable is only a KILL SWITCH: ORDERDZ_ENABLED = false (or 0 / off)
 * stops sending, and orders go back to the default agent as before.
 */
export function orderDZEnabled(): boolean {
  const v = String(process.env.ORDERDZ_ENABLED ?? "").trim().toLowerCase();
  return !(v === "false" || v === "0" || v === "off" || v === "no");
}

// OrderDZ was switched off on 9 Jul 2026. Every order placed since then was
// routed to an agent at checkout, so an order from after this date that sits
// with OrderDZ (externalId set) and with NO agent can only be one OrderDZ is
// handling. Older orders went through OrderDZ's first era and were settled by
// other means: the sync must never rewrite them from OrderDZ's old records.
export const ORDERDZ_ERA_START = new Date("2026-07-10T00:00:00Z");

/**
 * The orders OrderDZ handles end to end (since 30 Nov 2026: all of them).
 * The OrderDZ status sync owns these; the courier tracking sync skips them,
 * so the two never write to the same order. An order an agent works on is
 * assigned to her and falls out of this set by construction.
 */
export function orderDZManagedWhere() {
  return {
    externalId: { not: null },
    assignedAgentId: null,
    createdAt: { gte: ORDERDZ_ERA_START },
  };
}

/** The same rule as orderDZManagedWhere(), for one order already loaded. */
export function isOrderDZManaged(o: {
  externalId: string | null;
  assignedAgentId: string | null;
  createdAt: Date;
}): boolean {
  return !!o.externalId && !o.assignedAgentId && o.createdAt >= ORDERDZ_ERA_START;
}

const ORDERDZ_BASE_URL =
  process.env.ORDERDZ_API_URL || "https://orderdz.com/api/v1";
const ORDERDZ_API_KEY = process.env.ORDERDZ_API_KEY || "";

// ─── SKU Mapping ─────────────────────────────────────────────
// Maps our product slugs to OrderDZ's internal SKU codes.
// If we add a new product, add its SKU here too.
// ⛔ OrderDZ REFUSES the whole order when one line's SKU is unknown to it,
// so a product missing from this map (or from the OrderDZ catalogue) means
// its orders never reach the call centre.
const SKU_MAP: Record<string, string> = {
  "goul-bla-matgoul": "PRDPQBZQ",
  roubla: "PRDAISNA",
  "eid-2026-bundle": "PRDAYLRL",
  // Added 30 Nov 2026 (created in OrderDZ with these codes).
  dlala: "DLALA",
  "roubla-dlala-pack": "ROUBLA-DLALA-PACK",
};

// ─── ركّبني in OrderDZ (Nounouti's design, 30 Nov 2026) ─────────
// ONE OrderDZ product «ركّبني» (sku RKB, id 3113) with a choice «العالم»
// (3 worlds, 2,200 each) and two OrderDZ offers: «عالم واحد» 1 for 2,200 and
// «المجموعة الكاملة (الثالث هدية)» 3 for 4,400 — the offers are for the
// agents' upsell during the call.
// Each order line carries its own price (2,200 on page A, 1,600 on the price
// test's page B); the page side is in the order notes for the agent.
const RAKIBNI_WORLDS: Record<string, { sku: string; world: string; name: string }> = {
  algeria: { sku: "RKB-ALGERIA", world: "الجزائر", name: "ركّبني — عالم الجزائر" },
  animals: { sku: "RKB-ANIMALS", world: "الحيوانات", name: "ركّبني — عالم الحيوانات" },
  vehicles: { sku: "RKB-VEHICLES", world: "المركبات", name: "ركّبني — عالم المركبات" },
};
const RAKIBNI_SINGLE: Record<string, string> = {
  "rakibni-algeria": "algeria",
  "rakibni-animals": "animals",
  "rakibni-vehicles": "vehicles",
  "rakibni-b2-algeria": "algeria",
  "rakibni-b2-animals": "animals",
  "rakibni-b2-vehicles": "vehicles",
};
// ⛔ A set is sent as THREE lines, one per world (two paid, the third at 0),
// never as «world × 3»: OrderDZ's offer counts copies of ONE choice, so a
// single line would read «عالم الجزائر × 3» and be packed as three Algeria boxes.
const RAKIBNI_SETS = ["rakibni-set-gift", "rakibni-b2-set-gift", "rakibni-set"];
const RAKIBNI_SET_OFFER = "المجموعة الكاملة (الثالث هدية)";

interface OrderDZLine {
  item_name: string;
  price: number;
  quantity: number;
  sku: string;
  variant_name?: string;
  offer_name?: string;
}

/** One store line → the OrderDZ line(s) it becomes. */
function toOrderDZLines(item: OrderForConfirmation["items"][number]): OrderDZLine[] {
  const single = RAKIBNI_SINGLE[item.slug];
  if (single) {
    const w = RAKIBNI_WORLDS[single];
    return [{ item_name: w.name, price: item.unitPrice, quantity: item.quantity, sku: w.sku, variant_name: w.world }];
  }
  if (RAKIBNI_SETS.indexOf(item.slug) !== -1) {
    // Two paid halves that add up to the set price exactly, the third free.
    const first = Math.floor(item.unitPrice / 2);
    const prices = [first, item.unitPrice - first, 0];
    return ["algeria", "animals", "vehicles"].map((k, i) => ({
      item_name: RAKIBNI_WORLDS[k].name,
      price: prices[i],
      quantity: item.quantity,
      sku: RAKIBNI_WORLDS[k].sku,
      variant_name: RAKIBNI_WORLDS[k].world,
      offer_name: RAKIBNI_SET_OFFER,
    }));
  }
  return [{ item_name: item.productName, price: item.unitPrice, quantity: item.quantity, sku: SKU_MAP[item.slug] || "" }];
}

interface OrderForConfirmation {
  orderNumber: number;
  customerName: string;
  customerPhone: string;
  customerPhone2: string | null;
  wilayaName: string;
  wilayaCode: string;
  deliveryType: string;
  address: string | null;
  officeName: string | null;
  officeCommune: string | null;
  deliveryPrice: number;
  total: number;
  notes: string | null;
  items: {
    productName: string;
    slug: string;
    quantity: number;
    unitPrice: number;
  }[];
}

interface OrderDZResult {
  success: boolean;
  externalId: string | null;
  error?: string;
}

/**
 * Send a new order to OrderDZ for phone confirmation.
 *
 * NEVER blocks the customer — if OrderDZ is down, the order still saves normally.
 * Returns the external ID from OrderDZ if successful, null if failed.
 */
export async function sendToOrderDZ(
  order: OrderForConfirmation
): Promise<OrderDZResult> {
  // If not configured, skip silently
  if (!ORDERDZ_API_KEY) {
    console.log("[OrderDZ] Skipping — API key not configured");
    return { success: false, externalId: null, error: "not_configured" };
  }

  try {
    const payload = {
      order_id: String(order.orderNumber),
      customer_name: order.customerName,
      customer_phone: order.customerPhone,
      customer_phone2: order.customerPhone2 || "",
      state_id: parseInt(order.wilayaCode, 10),
      state_name: order.wilayaName,
      city_name: order.officeCommune || "",
      customer_address:
        order.address || order.officeName || "",
      stop_desk: order.deliveryType === "OFFICE" ? 1 : 0,
      shipping_price: order.deliveryPrice,
      total: order.total,
      notes: order.notes || "",
      items: order.items.flatMap(toOrderDZLines),
    };

    const url = `${ORDERDZ_BASE_URL}/orders/create`;

    // 2s timeout so a hung connection to OrderDZ can never tie up the
    // serverless function past Netlify's 10s budget and flip a 201 into
    // a 502. Fire-and-forget pattern — if the timeout fires, we log
    // and continue.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2000);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ORDERDZ_API_KEY}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[OrderDZ] API error ${response.status}: ${errorText}`);
      return {
        success: false,
        externalId: null,
        error: `api_error_${response.status}: ${errorText}`,
      };
    }

    const data = await response.json();

    // Check if OrderDZ actually accepted the order (not just HTTP 200).
    // ⛔ ONLY an explicit success:true counts. OrderDZ answers an inactive
    // store with HTTP 200 and {message:"Store is not active"} — NO success
    // field — and the old `=== false` test took that for a success, so the
    // order was marked sent while OrderDZ had nothing.
    if (data.success !== true) {
      // Log the FULL response so we can debug validation errors
      console.error(`[OrderDZ] Rejected order #${order.orderNumber}:`, JSON.stringify(data));
      // Build a detailed error message including validation details
      const details = data.errors
        ? JSON.stringify(data.errors)
        : data.data
          ? JSON.stringify(data.data)
          : data.message || "unknown";
      return {
        success: false,
        externalId: null,
        error: `rejected: ${details}`,
      };
    }

    // Extract OrderDZ's ID from their response
    const externalId =
      data.data?.order_id ||
      data.data?.id ||
      data.order_id ||
      data.id ||
      null;

    console.log(
      `[OrderDZ] Order #${order.orderNumber} sent successfully. External ID: ${externalId}`
    );
    // A non-null externalId on our order means "OrderDZ holds it" (resyncOrderDZ
    // relies on that), so never store the string "null".
    return { success: true, externalId: externalId != null ? String(externalId) : "sent" };
  } catch (error) {
    console.error("[OrderDZ] Failed to send order:", error);
    return { success: false, externalId: null, error: "network_error" };
  }
}

// ─── When OrderDZ does not take an order, or it changes after ─────────

type OrderWithItems = {
  id: string;
  orderNumber: number;
  customerName: string;
  customerPhone: string;
  customerPhone2: string | null;
  wilayaName: string;
  wilayaCode: string;
  deliveryType: string;
  address: string | null;
  officeName: string | null;
  officeCommune: string | null;
  deliveryPrice: number;
  total: number;
  notes: string | null;
  externalId: string | null;
  items: { quantity: number; unitPrice: number; product: { name: string; slug: string } }[];
};

function confirmationOrder(o: OrderWithItems): OrderForConfirmation {
  return {
    orderNumber: o.orderNumber,
    customerName: o.customerName,
    customerPhone: o.customerPhone,
    customerPhone2: o.customerPhone2,
    wilayaName: o.wilayaName,
    wilayaCode: o.wilayaCode,
    deliveryType: o.deliveryType,
    address: o.address,
    officeName: o.officeName,
    officeCommune: o.officeCommune,
    deliveryPrice: o.deliveryPrice,
    total: o.total,
    notes: o.notes,
    items: o.items.map((i) => ({
      productName: i.product.name,
      slug: i.product.slug,
      quantity: i.quantity,
      unitPrice: i.unitPrice,
    })),
  };
}

/**
 * OrderDZ is not handling this order (refused it, was down, or a resend
 * failed): give it to the default agent so a real person still calls, note it
 * on the order, and tell the founder on Telegram. Never throws.
 */
export async function handOrderToAgent(orderId: string, orderNumber: number, why: string): Promise<void> {
  try {
    const agentId = await resolveDefaultAgentId();
    if (agentId) {
      await db.order.update({ where: { id: orderId }, data: { assignedAgentId: agentId } });
    }
    await db.orderEvent.create({
      data: {
        orderId,
        kind: "system",
        actor: "system",
        note: agentId
          ? `OrderDZ ما خداش هاذ الطلب، رجع للكونسول باش يتعيّطلو من هنا. السبب: ${why.slice(0, 400)}`
          : `OrderDZ ما خداش هاذ الطلب، وما كاين حتى عون تأكيد. لازم يتبعث لـ OrderDZ من جديد من /admin. السبب: ${why.slice(0, 400)}`,
      },
    });
    // Since 30 Nov 2026 OrderDZ confirms EVERY order and there is no in-house
    // agent, so the normal case here is agentId === null: the founder is the
    // safety net, and the message must say exactly what to do.
    await sendTelegram(
      agentId
        ? `OrderDZ did not take order #${orderNumber}. It is now in the agent console.\nReason: ${why.slice(0, 300)}`
        : `OrderDZ did not take order #${orderNumber} and NOBODY will call this customer.\nOpen it in /admin and press the OrderDZ button to send it again (or call them yourself).\nReason: ${why.slice(0, 300)}`
    );
  } catch (error) {
    console.error(`[OrderDZ] handOrderToAgent #${orderNumber} failed:`, error);
  }
}

/** What OrderDZ says about one of our orders (GET /orders/{our number}). */
export interface OrderDZOrderView {
  status: string;
  total: number | null;
  parcel: { company: string | null; tracking: string | null; status: string | null } | null;
}

export type OrderDZReadResult =
  | { ok: true; order: OrderDZOrderView }
  | { ok: false; notFound: boolean; error: string };

/**
 * Read one order back from OrderDZ. Only the fields the store needs are kept:
 * the answer also carries the customer's name and phone, which have no
 * business in our logs.
 */
export async function fetchOrderDZOrder(orderNumber: number): Promise<OrderDZReadResult> {
  if (!ORDERDZ_API_KEY) return { ok: false, notFound: false, error: "not_configured" };
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${ORDERDZ_BASE_URL}/orders/${orderNumber}`, {
      headers: { Authorization: `Bearer ${ORDERDZ_API_KEY}`, Accept: "application/json" },
      signal: controller.signal,
    });
    if (response.status === 404) return { ok: false, notFound: true, error: "not_found" };
    const data = await response.json().catch(() => null);
    if (data?.success !== true || !data.data) {
      return { ok: false, notFound: false, error: `HTTP ${response.status}: ${String(data?.message || "bad answer").slice(0, 120)}` };
    }
    const o = data.data;
    const p = o.parcel;
    return {
      ok: true,
      order: {
        status: String(o.status || ""),
        total: typeof o.total === "number" ? o.total : o.total != null ? Number(o.total) : null,
        parcel: p
          ? {
              company: p.delivery_company != null ? String(p.delivery_company) : null,
              tracking: p.tracking != null && String(p.tracking).trim() ? String(p.tracking).trim() : null,
              status: p.status != null ? String(p.status) : null,
            }
          : null,
      },
    };
  } catch (error) {
    return { ok: false, notFound: false, error: error instanceof Error ? error.name : "network_error" };
  } finally {
    clearTimeout(timeoutId);
  }
}

export type OrderDZDeleteResult = "deleted" | "in_process" | "not_found" | "error";

/**
 * Remove our order from OrderDZ (DELETE /orders/{our order number}). OrderDZ
 * only allows it while its agents have not touched the order (pending,
 * duplicated or wrong); otherwise it answers "Order is in process".
 */
export async function deleteFromOrderDZ(orderNumber: number): Promise<OrderDZDeleteResult> {
  if (!ORDERDZ_API_KEY) return "error";
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(`${ORDERDZ_BASE_URL}/orders/${orderNumber}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ORDERDZ_API_KEY}`, Accept: "application/json" },
      signal: controller.signal,
    });
    if (response.status === 404) return "not_found";
    const data = await response.json().catch(() => null);
    if (data?.success === true) return "deleted";
    if (data?.message === "Order is in process") return "in_process";
    console.error(`[OrderDZ] Delete #${orderNumber}: HTTP ${response.status}`, JSON.stringify(data));
    return "error";
  } catch (error) {
    console.error(`[OrderDZ] Delete #${orderNumber} failed:`, error);
    return "error";
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * The order changed AFTER it was sent (the ركّبني thank-you upgrade, or the
 * thank-you cross-sell): make OrderDZ hold the new version, by cancelling it
 * there and sending it again. OrderDZ only allows the cancel while nobody has
 * worked the order. If they already have, nothing can be swapped from here:
 * the change is noted on the order and the founder gets a Telegram message
 * with the new contents to pass on.
 *
 * Never throws: the customer's change is already saved in our store.
 */
export async function resyncOrderDZ(orderId: string, what: string): Promise<void> {
  if (!orderDZEnabled()) return;
  try {
    const order = await db.order.findUnique({
      where: { id: orderId },
      include: { items: { include: { product: { select: { name: true, slug: true } } } } },
    });
    // Never reached OrderDZ (refused or down at checkout): the agent console
    // owns it, and the change is already in front of the agent.
    if (!order || !order.externalId) return;

    const removed = await deleteFromOrderDZ(order.orderNumber);
    if (removed === "deleted" || removed === "not_found") {
      const sent = await sendToOrderDZ(confirmationOrder(order));
      if (sent.success) {
        await db.order.update({ where: { id: order.id }, data: { externalId: sent.externalId } });
        await db.orderEvent.create({
          data: {
            orderId: order.id,
            kind: "system",
            actor: "system",
            note: `OrderDZ: تبعث الطلب من جديد بعد التبديل (${what}).`,
          },
        });
        return;
      }
      // Cancelled there, refused on the way back: nobody holds it any more.
      await db.order.update({ where: { id: order.id }, data: { externalId: null } });
      await handOrderToAgent(order.id, order.orderNumber, `resend after ${what} failed: ${sent.error}`);
      return;
    }

    const lines = order.items
      .map((i) => `${i.quantity} x ${i.product.name} (${i.unitPrice} DA)`)
      .join("\n");
    await db.orderEvent.create({
      data: {
        orderId: order.id,
        kind: "system",
        actor: "system",
        note: `OrderDZ مازال عندو النسخة القديمة: التبديل (${what}) ما وصلهمش. لازم نقولولهم.`,
      },
    });
    await sendTelegram(
      `Order #${order.orderNumber} changed on the thank-you page (${what}), but OrderDZ is ${
        removed === "in_process" ? "already working on it" : "not answering"
      }, so it still has the OLD version.\nTell OrderDZ the order is now:\n${lines}\nTotal: ${order.total} DA`
    );
  } catch (error) {
    console.error("[OrderDZ] resync failed:", error);
  }
}

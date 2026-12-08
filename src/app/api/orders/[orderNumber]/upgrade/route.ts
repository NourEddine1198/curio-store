import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { verifyUpsellToken } from "@/lib/upsell-token";
import { applyLineChange, availableUnits } from "@/lib/stock";
import { holdsStock } from "@/lib/order-status";
import { physicalUnitsOf } from "@/lib/product-composition";
import { cleanSplit, offerFor } from "@/lib/rakibni";
import { resyncOrderDZ } from "@/lib/orderdz";

// ─────────────────────────────────────────────────────────────
// POST /api/orders/[orderNumber]/upgrade
//
// The ركّبني thank-you offer. The order already exists (it is saved the moment
// the customer presses «أكّد الطلب»); this only ever turns ONE line — a single
// world, or on the old ladder a pair of worlds — into the full collection of
// the page they were shown, at that set's own price (3,800 from 8 Dec 2026;
// during the price test 4,400 on A, 3,200 on B; 4,900 on the old ladder).
// Same parcel, same delivery fee.
//
// Narrow on purpose, like /upsell: it cannot set a price, cannot pick the
// product, cannot change a quantity, and cannot touch an order it was not
// given a token for. The set comes from the order's own split version, never
// from the caller, so a page-B customer cannot ask for the page-A price.
// ─────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ orderNumber: string }> }) {
  const num = parseInt((await params).orderNumber, 10);
  if (isNaN(num)) return bad("رقم غير صحيح");

  try {
    const body = await request.json().catch(() => ({}));
    if (!verifyUpsellToken(String(body?.token || ""), num)) {
      return bad("انتهى الوقت — عيّطلنا ونكمّلو معاك", 403);
    }

    const order = await db.order.findUnique({
      where: { orderNumber: num },
      include: { items: { include: { product: { select: { id: true, slug: true, price: true, name: true } } } } },
    });
    if (!order) return bad("الطلب غير موجود", 404);

    // Same rule as the cross-sell: once an agent has worked the order, the
    // phone call is where it changes, not this button.
    if (order.status !== "PENDING") {
      return bad("الطلب راه تحت المعالجة — عيّطلنا باش نبدّلوه", 409);
    }

    // Which set — decided by the page they were shown, never by the request.
    const offer = offerFor(cleanSplit(order.splitTest, order.splitVariant));
    if (!offer) return bad("ما كاينش عرض لهاذ الطلب");
    const target = offer.set;

    if (order.items.length !== 1) return bad("ما كاينش عرض لهاذ الطلب");
    const line = order.items[0];
    if (line.product.slug === target) {
      // Double tap, or a retry after a dropped answer: report where it stands.
      return NextResponse.json({ success: true, alreadyUpgraded: true, orderNumber: num, total: order.total });
    }
    const fromSlug = line.product.slug;
    if (offer.upgradeFrom.indexOf(fromSlug) === -1 || line.quantity !== 1) return bad("ما كاينش عرض لهاذ الطلب");

    const set = await db.product.findUnique({ where: { slug: target } });
    if (!set || !set.active) return bad("العرض ما كاينش دركا");

    // The boxes this line holds are already off the shelf; the set needs the
    // rest. If one of those has run out, refuse rather than drag the order onto
    // the waitlist and delay the box they already bought.
    const held = physicalUnitsOf(fromSlug);
    for (const world of Object.keys(physicalUnitsOf(target))) {
      if (held[world]) continue;
      if ((await availableUnits(world)) < 1) return bad("خلاص نسالو — نبقاو على الطلب الأول");
    }

    // ── Swap the line for the set, then move only the boxes that changed ──
    await db.orderItem.update({
      where: { id: line.id },
      data: { productId: set.id, unitPrice: set.price },
    });
    await applyLineChange(
      order.status,
      [{ slug: fromSlug, quantity: 1 }],
      [{ slug: target, quantity: 1 }],
      holdsStock
    );

    const subtotal = set.price;
    const total = subtotal - (order.couponDiscount || 0) + order.deliveryPrice;
    const upgradeNote = `ترقية من صفحة الشكر: ${line.product.name} ← ${set.name}`;
    await db.order.update({
      where: { id: order.id },
      data: {
        subtotal,
        total,
        notes: order.notes ? `${order.notes} | ${upgradeNote}` : upgradeNote,
      },
    });
    await db.orderEvent.create({
      data: {
        orderId: order.id, kind: "system", actor: "system",
        note: `الزبون خيّر المجموعة الكاملة من صفحة الشكر — الإجمالي ${total} دج`,
      },
    });

    // If OrderDZ already holds this order, swap in the set there too
    // (never throws; a no-op while OrderDZ is off).
    await resyncOrderDZ(order.id, `upgrade: ${line.product.name} -> ${set.name}`);

    return NextResponse.json({ success: true, orderNumber: num, total, upgradedTo: set.name });
  } catch (error) {
    console.error("POST /api/orders/[n]/upgrade error:", error);
    return NextResponse.json({ error: "صار مشكل، عيّطلنا" }, { status: 500 });
  }
}

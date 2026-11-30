import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getCarrier, NEVER_ZR_WILAYAS } from "@/lib/carrier";
import { isOrderDZManaged } from "@/lib/orderdz";

// ZR's bulk throttle can hold a request for 6.5 s before the call starts.
export const maxDuration = 30;

// Admin key — MUST be set in environment. No default = no access.
const ADMIN_KEY = process.env.ADMIN_KEY;

// POST /api/orders/[orderNumber]/ship-zr — the «إرسال إلى ZR» button in /admin.
//
// Nounouti's ask (30 Nov 2026): send ANY confirmed order to ZR Express from
// the website, with Curio's own ZR account, whatever courier the order was
// stamped with at checkout. /ship keeps its rule (the stamped courier); this
// one is the owner's explicit choice of ZR.
//
// Three refusals, all to avoid a second box or a dead one:
//   - an order OrderDZ is handling: OrderDZ ships those with ZR itself;
//   - an order that already has a parcel (a tracking code);
//   - a wilaya ZR does not serve at all.
// The ZR adapter does the rest (address and office matching, rate limit),
// and refuses in plain words when it cannot place the order.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ orderNumber: string }> }
) {
  if (!ADMIN_KEY) {
    console.error("ADMIN_KEY env var not set — admin access disabled");
    return NextResponse.json({ error: "غير مصرح" }, { status: 401 });
  }
  if (request.headers.get("x-admin-key") !== ADMIN_KEY) {
    return NextResponse.json({ error: "غير مصرح" }, { status: 401 });
  }

  try {
    const num = parseInt((await params).orderNumber, 10);
    if (isNaN(num)) {
      return NextResponse.json({ error: "رقم الطلب غير صحيح" }, { status: 400 });
    }

    const order = await db.order.findUnique({
      where: { orderNumber: num },
      include: { items: { include: { product: { select: { name: true } } } } },
    });
    if (!order) {
      return NextResponse.json({ error: "الطلب غير موجود" }, { status: 404 });
    }

    if (!["CONFIRMED", "PROCESSING"].includes(order.status)) {
      return NextResponse.json(
        { error: `لا يمكن شحن طلب في حالة "${order.status}". يجب أن يكون مأكد أو قيد التحضير.` },
        { status: 400 }
      );
    }
    if (order.trackingCode) {
      return NextResponse.json(
        { error: "هذا الطلب عندو كود تتبع من قبل", trackingCode: order.trackingCode },
        { status: 409 }
      );
    }
    if (isOrderDZManaged(order)) {
      return NextResponse.json(
        { error: "هاذ الطلب عند OrderDZ، وهوما يبعثوه لـ ZR. إذا تبعثو من هنا يخرجو زوج كوليات." },
        { status: 409 }
      );
    }
    if (NEVER_ZR_WILAYAS.has(String(order.wilayaCode ?? "").trim().padStart(2, "0"))) {
      return NextResponse.json(
        { error: `ZR ما يوصلش لولاية ${order.wilayaName}. ابعثو مع Ecotrack.` },
        { status: 400 }
      );
    }

    const zr = getCarrier("zrexpress");
    const result = await zr.createParcel(order);
    if (!result.success) {
      return NextResponse.json(
        { error: result.error || "فشل الإرسال إلى ZR Express", rawResponse: result.rawResponse },
        { status: 502 }
      );
    }
    // SHIPPED with no tracking code is a box nothing will ever ask about again.
    if (!result.trackingCode) {
      return NextResponse.json(
        { error: "ZR Express accepted the parcel but returned no tracking number" },
        { status: 502 }
      );
    }

    // Stamp ZR as the courier: tracking, editing, returning all go back to the
    // courier that holds the box.
    await db.order.update({
      where: { orderNumber: num },
      data: {
        status: "SHIPPED",
        shippedAt: new Date(),
        carrier: "zrexpress",
        trackingCode: result.trackingCode,
        webhookPayload: result.rawResponse as never,
      },
    });
    await db.orderEvent.create({
      data: {
        orderId: order.id,
        kind: "status",
        status: "SHIPPED",
        actor: "admin",
        note: `تبعث لـ ZR Express من /admin · ${result.trackingCode}`,
      },
    });

    const updated = await db.order.findUnique({
      where: { orderNumber: num },
      include: { items: { include: { product: { select: { name: true, slug: true, nameEn: true } } } } },
    });
    return NextResponse.json({ success: true, trackingCode: result.trackingCode, order: updated });
  } catch (error) {
    console.error("POST /api/orders/[orderNumber]/ship-zr error:", error);
    return NextResponse.json({ error: "صار مشكل في الإرسال إلى ZR" }, { status: 500 });
  }
}

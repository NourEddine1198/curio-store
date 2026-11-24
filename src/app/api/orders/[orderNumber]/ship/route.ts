import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { carrierForOrder } from "@/lib/carrier";
import { courierName } from "@/lib/courier-name";

// Same budget as the agent ship route — ZR's bulk throttle can hold a
// request for 6.5s before the call starts.
export const maxDuration = 30;

// Admin key — MUST be set in environment. No default = no access.
const ADMIN_KEY = process.env.ADMIN_KEY;

// POST /api/orders/[orderNumber]/ship — Send order to whichever courier
// is live for its wilaya (Ecotrack or ZR Express).
export async function POST(
  request: Request,
  { params }: { params: Promise<{ orderNumber: string }> }
) {
  // Admin auth — key must be set in env, no fallback
  if (!ADMIN_KEY) {
    console.error("ADMIN_KEY env var not set — admin access disabled");
    return NextResponse.json({ error: "غير مصرح" }, { status: 401 });
  }
  const key = request.headers.get("x-admin-key");
  if (key !== ADMIN_KEY) {
    return NextResponse.json({ error: "غير مصرح" }, { status: 401 });
  }

  try {
    const { orderNumber } = await params;
    const num = parseInt(orderNumber, 10);

    if (isNaN(num)) {
      return NextResponse.json({ error: "رقم الطلب غير صحيح" }, { status: 400 });
    }

    // Fetch order with items + product names (needed for the produit field)
    const order = await db.order.findUnique({
      where: { orderNumber: num },
      include: {
        items: {
          include: {
            product: { select: { name: true } },
          },
        },
      },
    });

    if (!order) {
      return NextResponse.json({ error: "الطلب غير موجود" }, { status: 404 });
    }

    // Only allow shipping CONFIRMED or PROCESSING orders
    if (!["CONFIRMED", "PROCESSING"].includes(order.status)) {
      return NextResponse.json(
        { error: `لا يمكن شحن طلب في حالة "${order.status}". يجب أن يكون مأكد أو قيد التحضير.` },
        { status: 400 }
      );
    }

    // Already has a parcel — refuse rather than create a second one. A retry
    // after a timeout is the common case, and it would otherwise put two
    // boxes in the field against one payment.
    if (order.trackingCode) {
      return NextResponse.json(
        { error: "هذا الطلب عندو كود تتبع من قبل", trackingCode: order.trackingCode },
        { status: 409 }
      );
    }

    // Whichever courier is live for this wilaya. Falls back to Ecotrack when
    // ZR cannot resolve the address, so we keep the sale instead of failing it.
    const choice = await carrierForOrder(order);
    const result = await choice.carrier.createParcel(order);

    if (!result.success) {
      return NextResponse.json(
        { error: result.error || `فشل الإرسال إلى ${courierName(choice.carrier.id)}`, rawResponse: result.rawResponse },
        { status: 502 }
      );
    }

    // Same reasoning as the agent route: SHIPPED with a null tracking code is
    // a box nothing will ever ask about again.
    if (!result.trackingCode) {
      return NextResponse.json(
        { error: `${courierName(choice.carrier.id)} accepted the parcel but returned no tracking number` },
        { status: 502 }
      );
    }

    // Update order: save tracking code, set status to SHIPPED, set shippedAt
    const updateData: Record<string, unknown> = {
      status: "SHIPPED",
      shippedAt: new Date(),
      // Stamp WHO took it. Everything afterwards — tracking, editing,
      // returning, deleting — must go back to this same courier, or we end up
      // asking ZR about an Ecotrack code and the parcel looks dead.
      carrier: choice.carrier.id,
    };

    updateData.trackingCode = result.trackingCode;

    // Store the courier's full response for debugging
    updateData.webhookPayload = result.rawResponse;

    // Neon HTTP adapter doesn't support transactions.
    // update() + include = implicit transaction → fails.
    // Split into: update (no include) then findUnique (with include).
    await db.order.update({
      where: { orderNumber: num },
      data: updateData,
    });

    const updated = await db.order.findUnique({
      where: { orderNumber: num },
      include: {
        items: {
          include: {
            product: { select: { name: true, slug: true, nameEn: true } },
          },
        },
      },
    });

    return NextResponse.json({
      success: true,
      trackingCode: result.trackingCode || null,
      order: updated,
    });
  } catch (error) {
    console.error("POST /api/orders/[orderNumber]/ship error:", error);
    return NextResponse.json(
      { error: "صار مشكل في شحن الطلب" },
      { status: 500 }
    );
  }
}

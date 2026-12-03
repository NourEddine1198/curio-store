import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { sendToOrderDZ, ORDERDZ_UNCONFIRMED } from "@/lib/orderdz";

// Admin key — MUST be set in environment. No default = no access.
const ADMIN_KEY = process.env.ADMIN_KEY;

// POST /api/orders/[orderNumber]/orderdz — Push order to OrderDZ for confirmation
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

    // Fetch order with items + product info (slug needed for SKU mapping)
    const order = await db.order.findUnique({
      where: { orderNumber: num },
      include: {
        items: {
          include: {
            product: { select: { name: true, slug: true } },
          },
        },
      },
    });

    if (!order) {
      return NextResponse.json({ error: "الطلب غير موجود" }, { status: 404 });
    }

    // No status restriction — allow pushing any order (old orders may be in various states)

    // Build the items array that sendToOrderDZ expects
    const confirmationItems = order.items.map((item) => ({
      productName: item.product.name,
      slug: item.product.slug,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
    }));

    // Send to OrderDZ
    const result = await sendToOrderDZ({
      orderNumber: order.orderNumber,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      customerPhone2: order.customerPhone2,
      wilayaName: order.wilayaName,
      wilayaCode: order.wilayaCode,
      deliveryType: order.deliveryType,
      address: order.address,
      officeName: order.officeName,
      officeCommune: order.officeCommune,
      deliveryPrice: order.deliveryPrice,
      total: order.total,
      notes: order.notes,
      items: confirmationItems,
    });

    // A timeout is not a refusal (OrderDZ often saves it anyway, see
    // leaveWithOrderDZForCheck): treat it as sent, so nobody presses again and
    // makes a double; the OrderDZ sync confirms within 30 min or alerts.
    if (!result.success && !result.timedOut) {
      return NextResponse.json(
        { error: result.error || "فشل الإرسال إلى OrderDZ" },
        { status: 502 }
      );
    }

    // OrderDZ took it: from now on OrderDZ calls, confirms and ships it, and
    // the OrderDZ status sync brings its status and parcel back into /admin.
    // ⛔ That sync only follows orders with NO agent (orderDZManagedWhere): an
    // order left with the default agent stayed PENDING here while OrderDZ had
    // already confirmed and shipped it (Dec 2026, #1281–#1294). So the agent
    // lets go of it — unless it was already shipped from our side, where the
    // courier tracking sync must keep following our own parcel.
    const handOver = !order.trackingCode;
    await db.order.update({
      where: { orderNumber: num },
      data: {
        externalId: result.success ? result.externalId : ORDERDZ_UNCONFIRMED,
        ...(handOver ? { assignedAgentId: null } : {}),
      },
    });
    await db.orderEvent.create({
      data: {
        orderId: order.id,
        kind: "system",
        actor: "admin",
        note: (handOver
          ? "تبعث لـ OrderDZ من /admin: هوما يعيطو ويأكدو ويبعثو، والحالة تتبدّل هنا وحدها."
          : "تبعث لـ OrderDZ من /admin، بصح الطرد كان مبعوث من عندنا: الحالة تبقى تتبع الطرد تاعنا.") +
          (result.timedOut ? " (OrderDZ ما جاوبش في الوقت: المزامنة تتأكد في أقل من 30 دقيقة.)" : ""),
      },
    });

    // Re-fetch with full includes for the response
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
      externalId: result.success ? result.externalId || null : ORDERDZ_UNCONFIRMED,
      order: updated,
    });
  } catch (error) {
    console.error("POST /api/orders/[orderNumber]/orderdz error:", error);
    return NextResponse.json(
      { error: "صار مشكل في إرسال الطلب إلى OrderDZ" },
      { status: 500 }
    );
  }
}

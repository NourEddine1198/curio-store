import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { agentFromRequest, ownsOrder, notMine } from "@/lib/agent-guard";
import { carrierForOrder } from "@/lib/carrier";
import { courierNameAr, toCourierAr, fellBackNoteAr } from "@/lib/courier-name";

// ZR's bulk throttle can hold a request 6.5s before the call even starts.
// On the default budget the function dies with the parcel already created
// and the order looking untried, which invites a re-send and a second box.
export const maxDuration = 30;
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// POST /api/agent/orders/[orderNumber]/ship — agent sends a confirmed order
// to Ecotrack (parcel created auto-filled from the order). Agent-authenticated.
export async function POST(request: NextRequest, { params }: { params: Promise<{ orderNumber: string }> }) {
  const agent = agentFromRequest(request);
  if (!agent) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const num = parseInt((await params).orderNumber, 10);
  if (isNaN(num)) return NextResponse.json({ error: "رقم غير صحيح" }, { status: 400 });

  try {
    const order = await db.order.findUnique({
      where: { orderNumber: num },
      include: { items: { include: { product: { select: { name: true } } } } },
    });
    if (!order) return NextResponse.json({ error: "الطلب غير موجود" }, { status: 404 });
    if (!ownsOrder(agent.id, order)) return notMine();

    if (!["CONFIRMED", "PROCESSING"].includes(order.status)) {
      return NextResponse.json({ error: "لازم الطلب يكون مأكد قبل ما تبعثو للموصّل" }, { status: 400 });
    }

    const agentRow = await db.agent.findUnique({ where: { id: agent.id }, select: { name: true } });
    const agentName = agentRow?.name || "agent";

    // Already has a parcel. Without this, a double-click or a retry after a
    // timeout creates a SECOND real parcel: two boxes out, one payment
    // collected, and the first tracking code overwritten and orphaned.
    if (order.trackingCode) {
      return NextResponse.json(
        { error: "هذا الطلب عندو كود تتبع من قبل", trackingCode: order.trackingCode },
        { status: 409 }
      );
    }

    const choice = await carrierForOrder(order);
    const result = await choice.carrier.createParcel(order);
    if (!result.success) {
      // Record the refusal on the timeline. Without this line a parcel Ecotrack
      // REFUSED looked exactly like a parcel nobody ever tried to send — the
      // order just sat in مأكد with no trace, which is how 7 of them went
      // unnoticed for a day.
      await db.orderEvent.create({
        data: {
          orderId: order.id, kind: "system", actor: agentName,
          note: `فشل الإرسال ${toCourierAr(choice.carrier.id)} — ${result.error || "سبب غير معروف"}`,
        },
      });
      return NextResponse.json({ error: result.error || `فشل الإرسال ${toCourierAr(choice.carrier.id)}`, rawResponse: result.rawResponse }, { status: 502 });
    }

    // A "success" with no tracking code is not usable. Marking the order
    // SHIPPED with a null code hides it from the tracking sync, from finance
    // and from the follow-up board permanently — the box exists and nothing
    // in our system will ever ask about it again.
    if (!result.trackingCode) {
      return NextResponse.json(
        { error: `${courierNameAr(choice.carrier.id)} قبل الكولي بلا كود تتبع — شوفيه في لوحتهم قبل ما تعاودي` },
        { status: 502 }
      );
    }

    // carrier stamps who took it — every later call must go back to the same one.
    const updateData: Record<string, unknown> = {
      status: "SHIPPED", shippedAt: new Date(), carrier: choice.carrier.id,
      trackingCode: result.trackingCode,
    };
    updateData.webhookPayload = result.rawResponse as never;

    await db.order.update({ where: { orderNumber: num }, data: updateData });
    await db.orderEvent.create({
      data: {
        orderId: order.id, kind: "status", status: "SHIPPED", actor: agentName,
        note:
          (result.trackingCode
            ? `${courierNameAr(choice.carrier.id)} — ${result.trackingCode}`
            : courierNameAr(choice.carrier.id)) +
          (choice.fellBack ? fellBackNoteAr(choice.reason) : ""),
      },
    });

    const updated = await db.order.findUnique({
      where: { orderNumber: num },
      include: { items: { include: { product: { select: { name: true, slug: true } } } }, assignedAgent: { select: { id: true, name: true } } },
    });
    return NextResponse.json({ success: true, trackingCode: result.trackingCode || null, order: updated });
  } catch (error) {
    console.error("POST /api/agent/orders/[n]/ship error:", error);
    return NextResponse.json({ error: "صار مشكل في الشحن" }, { status: 500 });
  }
}

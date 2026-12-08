import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { cleanThreadPhone, isAdmin, REPLY_WINDOW_MS } from "@/lib/wa-admin";
import { phoneVariants, waPhoneToLocal } from "@/lib/whatsapp";

// GET /api/inbox/conversations/:phone — one thread: its messages, the
// customer's orders (matched on the phone, any way it was typed), and
// whether the 24 h reply window is open.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const revalidate = 0;

export async function GET(request: NextRequest, { params }: { params: Promise<{ phone: string }> }) {
  if (!isAdmin(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const phone = cleanThreadPhone((await params).phone);
  if (!phone) return NextResponse.json({ error: "bad phone" }, { status: 400 });
  try {
    const conv = await db.waConversation.findUnique({ where: { phone } });
    const latest = await db.waMessage.findMany({
      where: { phone },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: {
        id: true, direction: true, type: true, body: true, mediaId: true, mimeType: true,
        status: true, error: true, templateName: true, sentBy: true, createdAt: true, claimedAt: true, orderId: true,
      },
    });
    const variants = phoneVariants(phone);
    const orders = await db.order.findMany({
      where: { OR: [{ customerPhone: { in: variants } }, { customerPhone2: { in: variants } }] },
      orderBy: { createdAt: "desc" },
      take: 6,
      select: {
        id: true, orderNumber: true, status: true, createdAt: true, customerName: true,
        wilayaName: true, deliveryType: true, trackingCode: true, carrier: true, total: true,
        items: { select: { quantity: true, product: { select: { name: true } } } },
      },
    });
    const now = Date.now();
    const windowEndsAt =
      conv?.lastInboundAt && now - conv.lastInboundAt.getTime() < REPLY_WINDOW_MS
        ? new Date(conv.lastInboundAt.getTime() + REPLY_WINDOW_MS)
        : null;
    return NextResponse.json({
      phone,
      local: waPhoneToLocal(phone),
      name: conv?.name ?? orders[0]?.customerName ?? null,
      unread: conv?.unread ?? 0,
      windowEndsAt,
      messages: latest.reverse(),
      orders: orders.map((o) => ({
        orderNumber: o.orderNumber, status: o.status, createdAt: o.createdAt, wilayaName: o.wilayaName,
        deliveryType: o.deliveryType, trackingCode: o.trackingCode, carrier: o.carrier, total: o.total,
        products: o.items.map((i) => `${i.product.name}${i.quantity > 1 ? ` ×${i.quantity}` : ""}`).join(" + "),
      })),
    });
  } catch (err) {
    console.error("GET /api/inbox/conversations/[phone]:", err);
    return NextResponse.json({ error: "could not load the conversation" }, { status: 500 });
  }
}

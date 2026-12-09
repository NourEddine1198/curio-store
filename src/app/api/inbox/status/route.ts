import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { isAdmin } from "@/lib/wa-admin";
import { waConfigured } from "@/lib/whatsapp";
import { enabledKinds, notifyMode, officePhoneKinds, testPhone } from "@/lib/whatsapp-notify";
import { telegramConfigured } from "@/lib/telegram";

// GET /api/inbox/status — the health strip on /inbox: is everything wired,
// and how did the delivery updates do this week. No phone numbers here.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const revalidate = 0;

export async function GET(request: NextRequest) {
  if (!isAdmin(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    const since = new Date(Date.now() - 7 * 86400_000);
    const groups = await db.waMessage.groupBy({
      by: ["status"],
      where: { direction: "out", sentBy: "system", createdAt: { gte: since } },
      _count: { _all: true },
    });
    const week: Record<string, number> = { queued: 0, sent: 0, failed: 0, unknown: 0, skipped: 0 };
    for (const g of groups) week[g.status] = g._count._all;
    const lastFailed = await db.waMessage.findMany({
      where: { direction: "out", status: { in: ["failed", "unknown"] }, createdAt: { gte: since } },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { templateName: true, error: true, createdAt: true, payload: true },
    });
    const lastIn = await db.waMessage.findFirst({
      where: { direction: "in" },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    return NextResponse.json({
      mode: notifyMode(),
      kinds: Array.from(enabledKinds()),
      officeKinds: Array.from(officePhoneKinds()),
      config: {
        whatsappKeys: waConfigured(),
        appSecret: Boolean(process.env.WHATSAPP_APP_SECRET),
        verifyToken: Boolean(process.env.WHATSAPP_VERIFY_TOKEN),
        testPhone: Boolean(testPhone()),
        telegram: telegramConfigured(),
      },
      week,
      lastFailed: lastFailed.map((f) => ({
        template: f.templateName,
        error: f.error,
        at: f.createdAt,
        orderNumber: (f.payload as { orderNumber?: number } | null)?.orderNumber ?? null,
      })),
      lastInboundAt: lastIn?.createdAt ?? null,
    });
  } catch (err) {
    console.error("GET /api/inbox/status:", err);
    return NextResponse.json({ error: "could not load status" }, { status: 500 });
  }
}

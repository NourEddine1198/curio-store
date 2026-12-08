import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { isAdmin, REPLY_WINDOW_MS } from "@/lib/wa-admin";
import { waPhoneToLocal } from "@/lib/whatsapp";

// GET /api/inbox/conversations — the inbox list, newest first.
// ?filter=unread narrows to threads with unread customer messages.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const revalidate = 0;

export async function GET(request: NextRequest) {
  if (!isAdmin(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const unreadOnly = request.nextUrl.searchParams.get("filter") === "unread";
  try {
    const rows = await db.waConversation.findMany({
      where: unreadOnly ? { unread: { gt: 0 } } : undefined,
      orderBy: { lastMessageAt: "desc" },
      take: 150,
    });
    const now = Date.now();
    const unreadThreads = unreadOnly ? rows.length : await db.waConversation.count({ where: { unread: { gt: 0 } } });
    return NextResponse.json({
      unreadThreads,
      conversations: rows.map((c) => ({
        phone: c.phone,
        local: waPhoneToLocal(c.phone),
        name: c.name,
        lastMessageAt: c.lastMessageAt,
        lastPreview: c.lastPreview,
        lastDirection: c.lastDirection,
        unread: c.unread,
        windowOpen: !!c.lastInboundAt && now - c.lastInboundAt.getTime() < REPLY_WINDOW_MS,
      })),
    });
  } catch (err) {
    console.error("GET /api/inbox/conversations:", err);
    return NextResponse.json({ error: "could not load conversations" }, { status: 500 });
  }
}

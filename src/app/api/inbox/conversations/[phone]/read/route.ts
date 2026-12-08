import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { cleanThreadPhone, isAdmin } from "@/lib/wa-admin";

// POST /api/inbox/conversations/:phone/read  { seenUpTo? }
// Clears the unread badge — but only for what the page actually showed: a
// message that landed between loading the thread and this call stays unread.
// seenUpTo = the createdAt of the newest message the page had.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function POST(request: NextRequest, { params }: { params: Promise<{ phone: string }> }) {
  if (!isAdmin(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const phone = cleanThreadPhone((await params).phone);
  if (!phone) return NextResponse.json({ error: "bad phone" }, { status: 400 });

  let seenUpTo: Date | null = null;
  try {
    const b = (await request.json()) as { seenUpTo?: unknown };
    if (typeof b.seenUpTo === "string") {
      const d = new Date(b.seenUpTo);
      if (!isNaN(d.getTime())) seenUpTo = d;
    }
  } catch {
    /* no body: clear everything (older page) */
  }

  try {
    const conv = await db.waConversation.findUnique({ where: { phone }, select: { unread: true } });
    if (!conv || conv.unread <= 0) return NextResponse.json({ ok: true, unread: 0 });
    const left = seenUpTo
      ? await db.waMessage.count({ where: { phone, direction: "in", type: { not: "reaction" }, createdAt: { gt: seenUpTo } } })
      : 0;
    const unread = Math.min(left, conv.unread);
    await db.waConversation.update({ where: { phone }, data: { unread } });
    return NextResponse.json({ ok: true, unread });
  } catch (err) {
    console.error("POST /api/inbox/conversations/[phone]/read:", err);
    return NextResponse.json({ error: "could not mark read" }, { status: 500 });
  }
}

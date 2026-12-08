import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { cleanThreadPhone, isAdmin } from "@/lib/wa-admin";

// POST /api/inbox/conversations/:phone/read — clears the unread badge.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function POST(request: NextRequest, { params }: { params: Promise<{ phone: string }> }) {
  if (!isAdmin(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const phone = cleanThreadPhone((await params).phone);
  if (!phone) return NextResponse.json({ error: "bad phone" }, { status: 400 });
  try {
    const conv = await db.waConversation.findUnique({ where: { phone }, select: { unread: true } });
    if (conv && conv.unread > 0) await db.waConversation.update({ where: { phone }, data: { unread: 0 } });
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("POST /api/inbox/conversations/[phone]/read:", err);
    return NextResponse.json({ error: "could not mark read" }, { status: 500 });
  }
}

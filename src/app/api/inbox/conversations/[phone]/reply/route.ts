import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { cleanThreadPhone, isAdmin, REPLY_WINDOW_MS } from "@/lib/wa-admin";
import { sendText } from "@/lib/whatsapp";
import { touchConversation } from "@/lib/wa-store";

// POST /api/inbox/conversations/:phone/reply  { text, by? }
// A free-form text reply. WhatsApp only allows it within 24 h of the
// customer's last message, so that is checked here and the page can say so
// plainly, instead of Meta refusing it later.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 20;

export async function POST(request: NextRequest, { params }: { params: Promise<{ phone: string }> }) {
  if (!isAdmin(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const phone = cleanThreadPhone((await params).phone);
  if (!phone) return NextResponse.json({ error: "bad phone" }, { status: 400 });

  let text = "";
  let by = "admin";
  try {
    const b = (await request.json()) as { text?: unknown; by?: unknown };
    text = typeof b.text === "string" ? b.text.trim() : "";
    if (typeof b.by === "string" && b.by.trim()) by = b.by.trim().slice(0, 40);
  } catch {
    /* empty body */
  }
  if (!text) return NextResponse.json({ error: "empty message" }, { status: 400 });
  if (text.length > 4000) return NextResponse.json({ error: "message too long (4,000 characters max)" }, { status: 400 });

  try {
    const conv = await db.waConversation.findUnique({ where: { phone }, select: { lastInboundAt: true } });
    if (!conv) return NextResponse.json({ error: "no such conversation" }, { status: 404 });
    if (!conv.lastInboundAt || Date.now() - conv.lastInboundAt.getTime() >= REPLY_WINDOW_MS) {
      return NextResponse.json(
        { error: "window_closed", message: "The 24-hour window is closed: WhatsApp only lets us write first with an approved template." },
        { status: 409 }
      );
    }

    // Written down BEFORE sending: if this fails, nothing went out and the
    // page can honestly say "not sent". (And a "failed" receipt from Meta
    // always finds the row.)
    const select = { id: true, direction: true, type: true, body: true, status: true, error: true, sentBy: true, createdAt: true } as const;
    const row = await db.waMessage.create({
      data: { phone, direction: "out", type: "text", body: text, sentBy: by, status: "sending", attempts: 1, claimedAt: new Date() },
      select: { id: true },
    });

    const res = await sendText(phone, text);
    // WhatsApp did not answer in time: it MAY have gone out. Said so plainly
    // ("unknown"), never "not sent" — that is how a customer gets the same
    // message twice when the owner types it again.
    const uncertain = !res.ok && !!res.uncertain;

    // From here the message has gone out (or not). Bookkeeping that fails
    // must not turn a sent reply into "not sent".
    let msg = null;
    try {
      msg = await db.waMessage.update({
        where: { id: row.id },
        data: res.ok
          ? { status: "sent", waMessageId: res.waMessageId }
          : { status: uncertain ? "unknown" : "failed", error: res.error },
        select,
      });
      if (res.ok) {
        // unread is NOT zeroed here: a message that landed while the agent was
        // typing stays unread until the thread really shows it (read route).
        await touchConversation(phone, { preview: text, direction: "out" });
      }
    } catch (err) {
      console.error("reply: sent, but recording it failed:", err);
    }
    return NextResponse.json(
      { ok: res.ok, uncertain, error: res.ok ? undefined : res.error, message: msg },
      { status: res.ok ? 200 : 502 }
    );
  } catch (err) {
    console.error("POST /api/inbox/conversations/[phone]/reply:", err);
    return NextResponse.json({ error: "could not send" }, { status: 500 });
  }
}

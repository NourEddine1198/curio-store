import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { cleanThreadPhone, isAdmin, REPLY_WINDOW_MS } from "@/lib/wa-admin";
import { sendMedia, uploadMedia } from "@/lib/whatsapp";
import { cleanFilename, MAX_UPLOAD_BYTES, mediaPreview, sniffOutgoing } from "@/lib/wa-outgoing";
import { touchConversation } from "@/lib/wa-store";

// POST /api/inbox/conversations/:phone/media   (multipart form)
//   file     — the voice note / photo / PDF / audio file
//   kind     — "voice" (recorded on the page) or "file" (picked from the computer)
//   caption  — optional text under a photo or PDF
// Same rules as a text reply: only within 24 h of the customer's last message,
// written down before sending, and "unclear" (never "not sent") when WhatsApp
// may have taken it. Two steps at Meta: upload the file (the customer gets
// nothing yet), then send it.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 30;

export async function POST(request: NextRequest, { params }: { params: Promise<{ phone: string }> }) {
  if (!isAdmin(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const phone = cleanThreadPhone((await params).phone);
  if (!phone) return NextResponse.json({ error: "bad phone" }, { status: 400 });

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: "send the file as a form" }, { status: 400 });
  }
  const file = form.get("file");
  if (!(file instanceof Blob) || file.size === 0) return NextResponse.json({ error: "no file" }, { status: 400 });
  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json({ error: `too big: ${(file.size / 1048576).toFixed(1)} MB, the limit is 3.5 MB` }, { status: 413 });
  }
  const kind = form.get("kind") === "voice" ? "voice" : "file";
  const rawCaption = form.get("caption");
  const caption = typeof rawCaption === "string" ? rawCaption.trim().slice(0, 1024) : "";
  const rawBy = form.get("by");
  const by = typeof rawBy === "string" && rawBy.trim() ? rawBy.trim().slice(0, 40) : "admin";

  const bytes = new Uint8Array(await file.arrayBuffer());
  const what = sniffOutgoing(bytes, kind);
  if (!what) {
    return NextResponse.json(
      {
        error: "unsupported",
        message:
          kind === "voice"
            ? "This recording can't be sent as a voice note."
            : "Only PDF files, JPG/PNG photos, MP3/M4A/AAC audio and one-channel OGG voice files can be sent.",
      },
      { status: 415 }
    );
  }
  const filename = cleanFilename("name" in file && typeof file.name === "string" ? file.name : "", what.ext);
  const text = what.waType === "audio" ? "" : caption; // WhatsApp puts no caption on audio

  try {
    const conv = await db.waConversation.findUnique({ where: { phone }, select: { lastInboundAt: true } });
    if (!conv) return NextResponse.json({ error: "no such conversation" }, { status: 404 });
    if (!conv.lastInboundAt || Date.now() - conv.lastInboundAt.getTime() >= REPLY_WINDOW_MS) {
      return NextResponse.json(
        { error: "window_closed", message: "The 24-hour window is closed: WhatsApp only lets us write first with an approved template." },
        { status: 409 }
      );
    }

    // 1) Upload. The customer gets nothing yet, so a failure is plainly "not sent".
    const up = await uploadMedia(bytes, what.mime, filename);
    if (!up.ok) return NextResponse.json({ ok: false, error: up.error }, { status: 502 });

    // 2) Written down BEFORE sending (same reasons as a text reply).
    const select = { id: true, direction: true, type: true, body: true, mediaId: true, mimeType: true, status: true, error: true, sentBy: true, createdAt: true } as const;
    const row = await db.waMessage.create({
      data: {
        phone, direction: "out", type: what.waType,
        body: what.waType === "document" ? (text ? `${filename}\n${text}` : filename) : text || null,
        mediaId: up.id, mimeType: what.mime, sentBy: by, status: "sending", attempts: 1, claimedAt: new Date(),
      },
      select: { id: true },
    });

    const res = await sendMedia(
      phone,
      what.waType === "audio"
        ? { kind: "audio", id: up.id, voice: what.voice }
        : what.waType === "image"
          ? { kind: "image", id: up.id, caption: text }
          : { kind: "document", id: up.id, filename, caption: text }
    );
    const uncertain = !res.ok && !!res.uncertain;

    let msg = null;
    try {
      msg = await db.waMessage.update({
        where: { id: row.id },
        data: res.ok
          ? { status: "sent", waMessageId: res.waMessageId }
          : { status: uncertain ? "unknown" : "failed", error: res.error },
        select,
      });
      if (res.ok) await touchConversation(phone, { preview: mediaPreview(what, filename, text), direction: "out" });
    } catch (err) {
      console.error("media reply: sent, but recording it failed:", err);
    }
    return NextResponse.json(
      { ok: res.ok, uncertain, error: res.ok ? undefined : res.error, message: msg },
      { status: res.ok ? 200 : 502 }
    );
  } catch (err) {
    console.error("POST /api/inbox/conversations/[phone]/media:", err);
    return NextResponse.json({ error: "could not send" }, { status: 500 });
  }
}

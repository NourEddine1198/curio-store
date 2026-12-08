import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { sendTelegram } from "@/lib/telegram";
import { verifyWebhookSignature, waPhoneToLocal } from "@/lib/whatsapp";
import { isUniqueViolation, previewOf, touchConversation } from "@/lib/wa-store";

// ─── The WhatsApp doorbell ──────────────────────────────────
// Meta calls this URL for everything that happens on Curio's WhatsApp number:
// a customer writes (→ saved, shows in /inbox, pings Telegram) or one of OUR
// messages changes state (sent / delivered / read / failed).
//
//   GET  — the one-time handshake when the URL is set in the Meta app:
//          Meta sends hub.verify_token, we echo hub.challenge.
//   POST — every event, signed by Meta with the app secret. Unsigned or
//          badly signed = refused: an open door would let anyone plant fake
//          customer messages in the inbox.
//
// COST RULE: Meta sends ~3 status events (sent, delivered, read) for every
// message we send. Those are answered 200 WITHOUT touching the database —
// Neon bills for every wake. Only a real customer message, or a "failed"
// status on one of ours, is written.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 20;

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams;
  const expected = process.env.WHATSAPP_VERIFY_TOKEN;
  if (expected && q.get("hub.mode") === "subscribe" && q.get("hub.verify_token") === expected) {
    return new NextResponse(q.get("hub.challenge") ?? "", { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return new NextResponse("forbidden", { status: 403 });
}

// ── Meta's payload, the parts we read ──
interface WaInbound {
  from: string;
  id: string;
  timestamp?: string;
  type: string;
  text?: { body?: string };
  image?: { id?: string; mime_type?: string; caption?: string };
  video?: { id?: string; mime_type?: string; caption?: string };
  audio?: { id?: string; mime_type?: string };
  voice?: { id?: string; mime_type?: string };
  document?: { id?: string; mime_type?: string; caption?: string; filename?: string };
  sticker?: { id?: string; mime_type?: string };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  reaction?: { emoji?: string };
  contacts?: { name?: { formatted_name?: string } }[];
}
interface WaStatus {
  id: string;
  status: string;
  timestamp?: string;
  errors?: { code?: number; title?: string; message?: string }[];
}
interface WaValue {
  metadata?: { phone_number_id?: string };
  contacts?: { wa_id?: string; profile?: { name?: string } }[];
  messages?: WaInbound[];
  statuses?: WaStatus[];
}

/** One customer message → what we store and show. */
function describe(m: WaInbound): { type: string; body: string; mediaId: string | null; mimeType: string | null } {
  const media = (x?: { id?: string; mime_type?: string }) => ({ mediaId: x?.id ?? null, mimeType: x?.mime_type ?? null });
  switch (m.type) {
    case "text":
      return { type: "text", body: m.text?.body ?? "", mediaId: null, mimeType: null };
    case "image":
      return { type: "image", body: m.image?.caption ?? "", ...media(m.image) };
    case "video":
      return { type: "video", body: m.video?.caption ?? "", ...media(m.video) };
    case "audio":
    case "voice":
      return { type: "audio", body: "", ...media(m.audio ?? m.voice) };
    case "document":
      return { type: "document", body: m.document?.caption || m.document?.filename || "", ...media(m.document) };
    case "sticker":
      return { type: "sticker", body: "", ...media(m.sticker) };
    case "location": {
      const l = m.location;
      const where = [l?.name, l?.address].filter(Boolean).join(" — ");
      const link = l?.latitude != null && l?.longitude != null ? `https://maps.google.com/?q=${l.latitude},${l.longitude}` : "";
      return { type: "location", body: [where, link].filter(Boolean).join("\n"), mediaId: null, mimeType: null };
    }
    case "button":
      return { type: "button", body: m.button?.text ?? "", mediaId: null, mimeType: null };
    case "interactive":
      return { type: "button", body: m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? "", mediaId: null, mimeType: null };
    case "reaction":
      return { type: "reaction", body: m.reaction?.emoji ?? "", mediaId: null, mimeType: null };
    case "contacts":
      return { type: "contacts", body: (m.contacts ?? []).map((c) => c.name?.formatted_name).filter(Boolean).join(", "), mediaId: null, mimeType: null };
    default:
      return { type: m.type || "unknown", body: "", mediaId: null, mimeType: null };
  }
}

// Plain words, no emoji: emoji render badly on the office's Windows Chrome.
const LABEL: Record<string, string> = {
  image: "[Photo]", video: "[Video]", audio: "[Voice note]", document: "[File]",
  sticker: "[Sticker]", location: "[Location]", reaction: "[Reaction]", contacts: "[Contact]",
};

function previewFor(type: string, body: string): string {
  const label = LABEL[type];
  if (!label) return body || `(${type})`;
  return body ? `${label} ${body}` : label;
}

const ALERT_GAP_MS = 10 * 60_000;

async function saveInbound(m: WaInbound, name: string | null): Promise<void> {
  if (!m?.from || !m?.id) return;
  const phone = m.from.replace(/\D/g, "");
  const d = describe(m);
  const at = m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();
  const when = isNaN(at.getTime()) ? new Date() : at;

  try {
    await db.waMessage.create({
      data: {
        phone, direction: "in", type: d.type, body: d.body || null,
        mediaId: d.mediaId, mimeType: d.mimeType, waMessageId: m.id,
        status: "received", createdAt: when,
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // Meta re-delivers when we were slow or answered 500: same wamid = the
    // message is already saved. But the last attempt may have died AFTER the
    // save and before the thread was updated — then the thread would never
    // show it (or keep an old 24 h window). Repair that, and only that.
    const conv = await db.waConversation.findUnique({ where: { phone }, select: { lastInboundAt: true } });
    if (conv?.lastInboundAt && conv.lastInboundAt.getTime() >= when.getTime()) return; // already counted
  }

  const preview = previewFor(d.type, d.body);
  await touchConversation(phone, { name, preview, direction: "in", at: when });

  // Telegram ping — once per thread per 10 minutes, so a customer typing five
  // short messages in a row is one ping, not five.
  try {
    const conv = await db.waConversation.findUnique({ where: { phone }, select: { lastAlertAt: true, name: true } });
    if (!conv?.lastAlertAt || Date.now() - conv.lastAlertAt.getTime() > ALERT_GAP_MS) {
      const who = conv?.name || name || "Customer";
      const ok = await sendTelegram(`💬 WhatsApp — ${who} (${waPhoneToLocal(phone)})\n${previewOf(preview)}\n\nReply in /inbox`);
      if (ok) await db.waConversation.update({ where: { phone }, data: { lastAlertAt: new Date() } });
    }
  } catch (err) {
    console.error("whatsapp webhook: telegram ping failed (message saved):", err);
  }
}

/** Returns "retry" when the receipt is for a message we may not have finished recording yet. */
async function saveFailedStatus(s: WaStatus): Promise<"ok" | "retry"> {
  const row = await db.waMessage.findUnique({ where: { waMessageId: s.id }, select: { id: true } });
  if (!row) {
    // Either not ours (another tool on the number) — nothing to mark — or
    // ours, and Meta's "failed" beat us writing down the message id a moment
    // ago. A fresh receipt gets a 500 so Meta retries in a minute, by which
    // time the id is saved. An old one is let go: no endless retries.
    const ts = Number(s.timestamp) * 1000;
    return Number.isFinite(ts) && Date.now() - ts < 120_000 ? "retry" : "ok";
  }
  const e = s.errors?.[0];
  const error = `delivery failed${e?.code ? ` #${e.code}` : ""}: ${e?.title || e?.message || "unknown"}`.slice(0, 300);
  await db.waMessage.update({ where: { id: row.id }, data: { status: "failed", error } });
  return "ok";
}

export async function POST(request: NextRequest) {
  const raw = await request.text();
  if (!verifyWebhookSignature(raw, request.headers.get("x-hub-signature-256"))) {
    return new NextResponse("bad signature", { status: 401 });
  }

  let body: { object?: string; entry?: { changes?: { field?: string; value?: WaValue }[] }[] };
  try {
    body = JSON.parse(raw);
  } catch {
    return new NextResponse("ok", { status: 200 }); // signed but unreadable: nothing to retry
  }
  if (body.object !== "whatsapp_business_account") return new NextResponse("ok", { status: 200 });

  const ourNumber = process.env.WHATSAPP_PHONE_NUMBER_ID;
  let failedOnce = false;

  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages" || !change.value) continue;
      const v = change.value;
      // The same Meta app could serve another number one day: only ours lands here.
      if (ourNumber && v.metadata?.phone_number_id && v.metadata.phone_number_id !== ourNumber) continue;

      const names = new Map<string, string>();
      for (const c of v.contacts ?? []) if (c.wa_id && c.profile?.name) names.set(c.wa_id, c.profile.name);

      for (const m of v.messages ?? []) {
        try {
          await saveInbound(m, names.get(m.from) ?? null);
        } catch (err) {
          failedOnce = true;
          console.error("whatsapp webhook: could not save a message:", err);
        }
      }
      // sent / delivered / read → nothing to do, and no database wake.
      for (const s of v.statuses ?? []) {
        if (s.status !== "failed") continue;
        try {
          if ((await saveFailedStatus(s)) === "retry") failedOnce = true;
        } catch (err) {
          console.error("whatsapp webhook: could not record a failed status:", err);
        }
      }
    }
  }

  // A message we could not save (or a "failed" receipt that came too early)
  // → 500, so Meta re-delivers it later; the wamid dedupe makes that safe.
  // Everything else → 200.
  return new NextResponse(failedOnce ? "retry" : "ok", { status: failedOnce ? 500 : 200 });
}

import { createHmac, timingSafeEqual } from "node:crypto";
import { toInternationalDZ } from "@/lib/carrier/zr-client";

// ─── WhatsApp Cloud API — the thin client ───────────────────
// Talks to Meta's Graph API for Curio's WhatsApp number (+213 553 74 96 89).
// Everything WhatsApp-shaped in the store goes through here: the delivery
// updates (lib/whatsapp-notify.ts), the inbox replies and the inbox media.
//
// Config (Netlify env):
//   WHATSAPP_ACCESS_TOKEN    — system-user token (never expires)
//   WHATSAPP_PHONE_NUMBER_ID — the number's Graph id
//   WHATSAPP_APP_SECRET      — the Meta app's secret: proves a webhook is Meta's
//   WHATSAPP_VERIFY_TOKEN    — the word Meta echoes when the webhook is set up
//
// HARD RULE, same as Telegram: nothing here ever throws. A WhatsApp hiccup
// must never break a tracking sync or an admin page. Every call returns a
// result the caller can record.

const GRAPH_VERSION = "v22.0";
const TIMEOUT_MS = 8000;

/**
 * Meta's address, except in a local rehearsal: with LOCAL_TEST_DB=1 the base
 * may point at a fake server on THIS machine — never anywhere else. Same rule
 * as ZR_API_BASE_LOCAL, so a stray env var on Netlify can't redirect sends.
 */
function graphBase(): string {
  const local = process.env.WHATSAPP_API_BASE_LOCAL;
  if (
    process.env.LOCAL_TEST_DB === "1" &&
    local &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(local)
  ) {
    return local.replace(/\/+$/, "");
  }
  return `https://graph.facebook.com/${GRAPH_VERSION}`;
}

export function waConfigured(): boolean {
  return Boolean(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
}

/**
 * Any Algerian way of writing a MOBILE number → WhatsApp's form "2135XXXXXXXX".
 * Landlines are refused: they can't have WhatsApp, and a send to one only
 * burns a failed message against the number's quality rating.
 */
export function toWaPhone(raw: string | null | undefined): string | null {
  const intl = toInternationalDZ(raw);
  if (!intl || !/^\+213[567]\d{8}$/.test(intl)) return null;
  return intl.slice(1);
}

/** "213555123456" → "0555123456" — how people in Algeria read a number. */
export function waPhoneToLocal(wa: string): string {
  return wa.startsWith("213") ? `0${wa.slice(3)}` : wa;
}

/** Every way the same customer's number may be stored on an order. */
export function phoneVariants(wa: string): string[] {
  const local9 = wa.startsWith("213") ? wa.slice(3) : wa;
  return Array.from(new Set([`0${local9}`, local9, `213${local9}`, `+213${local9}`, `00213${local9}`]));
}

export type SendResult =
  | { ok: true; waMessageId: string }
  | { ok: false; error: string; code?: number; retryable: boolean };

// Graph error codes worth telling apart. Anything not listed is treated as
// "don't retry" — a bad template or a bad number will be just as bad in
// half an hour, and retrying only spends the number's quality rating.
const RETRYABLE_CODES = new Set([
  1, 2, // API unknown / service — Meta's side
  4, 80007, 130429, 131048, 131056, // rate limits
  131000, // something went wrong (theirs)
  133004, // server temporarily unavailable
]);

async function post(path: string, payload: unknown): Promise<SendResult> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!token || !process.env.WHATSAPP_PHONE_NUMBER_ID) {
    return { ok: false, error: "WhatsApp is not configured (token / phone number id missing)", retryable: false };
  }
  try {
    const res = await fetch(`${graphBase()}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    let json: { messages?: { id?: string }[]; error?: { code?: number; message?: string; error_data?: { details?: string } } } = {};
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON body: handled below */
    }
    const id = json.messages?.[0]?.id;
    if (res.ok && id) return { ok: true, waMessageId: id };
    const code = json.error?.code;
    const detail = json.error?.error_data?.details;
    const msg = json.error?.message || text.slice(0, 200) || `HTTP ${res.status}`;
    return {
      ok: false,
      code,
      error: `WhatsApp ${res.status}${code ? ` #${code}` : ""}: ${msg}${detail ? ` — ${detail}` : ""}`.slice(0, 500),
      retryable: res.status >= 500 || (code != null && RETRYABLE_CODES.has(code)),
    };
  } catch (err) {
    // Timeout or network: the message MAY have gone out. Retrying risks a
    // duplicate, not retrying risks a miss — for a delivery update a rare
    // duplicate is the smaller harm, so this is retryable.
    return { ok: false, error: `WhatsApp unreachable: ${String((err as Error)?.message || err)}`.slice(0, 300), retryable: true };
  }
}

/** Template params can't hold newlines, tabs or 4+ spaces in a row (Meta #132018). */
export function cleanParam(s: string, max = 200): string {
  const one = String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return (one || "-").slice(0, max);
}

/** Send an approved template (the only kind allowed outside the 24 h window). */
export function sendTemplate(to: string, name: string, lang: string, params: string[]): Promise<SendResult> {
  return post(`/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name,
      language: { code: lang },
      ...(params.length
        ? { components: [{ type: "body", parameters: params.map((p) => ({ type: "text", text: cleanParam(p) })) }] }
        : {}),
    },
  });
}

/** A free-form text reply. Meta only delivers it within 24 h of the customer's last message. */
export function sendText(to: string, body: string): Promise<SendResult> {
  return post(`/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    messaging_product: "whatsapp",
    to,
    type: "text",
    text: { preview_url: false, body: body.slice(0, 4096) },
  });
}

/**
 * Download a customer's photo / voice note / file. Two hops: Graph gives a
 * short-lived URL for the media id, and that URL also needs the token.
 * Meta keeps media for about 30 days.
 */
export async function fetchMedia(
  mediaId: string
): Promise<{ ok: true; contentType: string; bytes: ArrayBuffer } | { ok: false; error: string; status: number }> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!token) return { ok: false, error: "WhatsApp is not configured", status: 503 };
  if (!/^\d{5,30}$/.test(mediaId)) return { ok: false, error: "bad media id", status: 400 };
  try {
    const meta = await fetch(`${graphBase()}/${mediaId}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!meta.ok) return { ok: false, error: `media lookup ${meta.status}`, status: meta.status === 404 ? 404 : 502 };
    const { url, mime_type } = (await meta.json()) as { url?: string; mime_type?: string };
    if (!url) return { ok: false, error: "media has no url (expired?)", status: 404 };
    // The download URL must be Meta's own (or the local fake in a rehearsal):
    // the token rides along, so it must never go anywhere else.
    const host = new URL(url).hostname;
    const local = process.env.LOCAL_TEST_DB === "1" && (host === "localhost" || host === "127.0.0.1");
    // Cloud API media is served from lookaside.fbsbx.com today; the others are
    // Meta's own CDNs, allowed in case they move it.
    if (!local && !/(^|\.)(fbsbx\.com|fbcdn\.net|facebook\.com|whatsapp\.net)$/.test(host)) {
      return { ok: false, error: "unexpected media host", status: 502 };
    }
    const file = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!file.ok) return { ok: false, error: `media download ${file.status}`, status: 502 };
    const bytes = await file.arrayBuffer();
    return { ok: true, contentType: mime_type || file.headers.get("content-type") || "application/octet-stream", bytes };
  } catch (err) {
    return { ok: false, error: `media fetch failed: ${String((err as Error)?.message || err)}`, status: 502 };
  }
}

/**
 * Is this webhook POST really from Meta? Meta signs the exact raw body with
 * the app secret (HMAC-SHA256) in X-Hub-Signature-256. No secret configured =
 * refuse everything: an open webhook would let anyone write fake customer
 * messages into the inbox.
 */
export function verifyWebhookSignature(rawBody: string, header: string | null): boolean {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret || !header || !header.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  let given: Buffer;
  try {
    given = Buffer.from(header.slice(7), "hex");
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

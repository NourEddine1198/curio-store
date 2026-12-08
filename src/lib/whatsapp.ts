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

/**
 * How long to wait for Meta on a send. Generous on purpose: a send that times
 * out MAY still have gone out, and is then never retried (see post()), so a
 * short timeout would only turn slow-but-sent messages into "unknown".
 * A rehearsal may shorten it (LOCAL_TEST_DB=1 only).
 */
function sendTimeoutMs(): number {
  const local = Number(process.env.WHATSAPP_TIMEOUT_MS_LOCAL);
  if (process.env.LOCAL_TEST_DB === "1" && Number.isFinite(local) && local > 0) return local;
  return 15_000;
}
const LOOKUP_TIMEOUT_MS = 8000;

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

/** Our number's Graph id. Trimmed: a stray space pasted on Netlify must not silently drop every message. */
export function phoneNumberId(): string {
  return (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
}

export function waConfigured(): boolean {
  return Boolean(process.env.WHATSAPP_ACCESS_TOKEN && phoneNumberId());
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

/**
 * ok:false comes in three flavours, and the difference matters:
 *   • retryable  — Meta answered with an error that means "not sent, try
 *                  later" (rate limit, their hiccup), or we never reached Meta.
 *   • uncertain  — we may have reached Meta and lost the answer (timeout,
 *                  dropped connection, an error page instead of Meta's JSON).
 *                  The customer MAY have the message. Never retried: a
 *                  duplicate message is the one mistake we never risk.
 *   • neither    — refused for good (bad number, bad template…).
 */
export type SendResult =
  | { ok: true; waMessageId: string }
  | { ok: false; error: string; code?: number; retryable: boolean; uncertain?: boolean };

// Graph error codes that mean "not sent, fine to try again later". Anything
// not listed is treated as "don't retry": a bad template or a bad number will
// be just as bad in half an hour, and retrying only spends the number's
// quality rating. 131048 (Meta's spam limit) is deliberately NOT here:
// pushing again is what makes it worse.
const RETRYABLE_CODES = new Set([
  4, 80007, 130429, 131056, // rate limits: refused before sending
  133004, // server temporarily unavailable
]);

// Meta's own "unknown error" codes. Meta may have taken the message before
// failing, so the outcome is unknown: never retried (a duplicate is worse
// than a miss), shown as "unclear".
const UNCERTAIN_CODES = new Set([1, 2, 131000]);

// Network errors that happen BEFORE a request can reach Meta: nothing can
// have been sent, so these alone are safe to retry.
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

/** Node's network error code ("ECONNREFUSED"…). A timeout is a DOMException with a numeric code: named instead. */
function networkCode(err: unknown): string {
  const e = err as { code?: unknown; name?: string; cause?: { code?: unknown } };
  if (typeof e?.cause?.code === "string") return e.cause.code;
  if (typeof e?.code === "string") return e.code;
  return e?.name || "";
}

async function post(path: string, payload: unknown): Promise<SendResult> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!token || !phoneNumberId()) {
    return { ok: false, error: "WhatsApp is not configured (token / phone number id missing)", retryable: false };
  }
  try {
    const res = await fetch(`${graphBase()}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(sendTimeoutMs()),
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
    const error = `WhatsApp ${res.status}${code ? ` #${code}` : ""}: ${msg}${detail ? ` — ${detail}` : ""}`.slice(0, 500);
    // Meta's own error JSON (always with a numeric code) = Meta refused it:
    // nothing went out. An "error" without one is some gateway: judged below.
    if (typeof code === "number") {
      if (UNCERTAIN_CODES.has(code)) {
        return { ok: false, code, error: `${error} (outcome unknown: not retried, to avoid a duplicate)`, retryable: false, uncertain: true };
      }
      return { ok: false, code, error, retryable: RETRYABLE_CODES.has(code) };
    }
    // A 5xx (or a 200) without Meta's error JSON: some gateway answered, and
    // whether Meta processed the send is unknown.
    if (res.status >= 500 || res.ok) {
      return { ok: false, error: `${error} (outcome unknown: not retried, to avoid a duplicate)`, retryable: false, uncertain: true };
    }
    return { ok: false, error, retryable: false };
  } catch (err) {
    const why = String((err as Error)?.message || err).slice(0, 200);
    if (NEVER_CONNECTED.has(networkCode(err))) {
      return { ok: false, error: `WhatsApp unreachable (${networkCode(err)}): ${why}`, retryable: true };
    }
    // Timeout or a connection dropped mid-request: the message MAY have gone
    // out. Not retried — the customer could get it twice.
    return {
      ok: false,
      error: `WhatsApp did not answer (${networkCode(err) || "error"}): outcome unknown, not retried to avoid a duplicate`.slice(0, 300),
      retryable: false,
      uncertain: true,
    };
  }
}

/** Template params can't hold newlines, tabs or 4+ spaces in a row (Meta #132018). */
export function cleanParam(s: string, max = 200): string {
  const one = String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return (one || "-").slice(0, max);
}

/** Send an approved template (the only kind allowed outside the 24 h window). */
export function sendTemplate(to: string, name: string, lang: string, params: string[]): Promise<SendResult> {
  return post(`/${phoneNumberId()}/messages`, {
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
  return post(`/${phoneNumberId()}/messages`, {
    messaging_product: "whatsapp",
    to,
    type: "text",
    text: { preview_url: false, body: body.slice(0, 4096) },
  });
}

/**
 * Hand a file to Meta so it can be sent (step 1 of 2). Nothing reaches the
 * customer here: a failure means "not sent", plainly. Meta keeps it ~30 days.
 */
export async function uploadMedia(
  bytes: Uint8Array,
  mime: string,
  filename: string
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!token || !phoneNumberId()) return { ok: false, error: "WhatsApp is not configured (token / phone number id missing)" };
  try {
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", mime);
    form.append("file", new Blob([bytes.slice()], { type: mime }), filename);
    const res = await fetch(`${graphBase()}/${phoneNumberId()}/media`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      // 12 s upload + 15 s send stays inside the route's 30 s. A slow upload
      // only ever means "not sent": the customer gets nothing from step 1.
      signal: AbortSignal.timeout(12_000),
    });
    const text = await res.text();
    let json: { id?: unknown; error?: { code?: number; message?: string } } = {};
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON body */
    }
    const id = String(json.id ?? "");
    if (res.ok && /^\d{5,30}$/.test(id)) return { ok: true, id };
    const code = json.error?.code;
    const msg = json.error?.message || text.slice(0, 200) || `HTTP ${res.status}`;
    return { ok: false, error: `WhatsApp upload ${res.status}${code ? ` #${code}` : ""}: ${msg}`.slice(0, 400) };
  } catch (err) {
    return { ok: false, error: `WhatsApp upload failed: ${String((err as Error)?.message || err).slice(0, 200)}` };
  }
}

/** Something uploaded with uploadMedia(), as the message the customer gets. */
export type OutMedia =
  | { kind: "audio"; id: string; voice: boolean }
  | { kind: "image"; id: string; caption?: string }
  | { kind: "document"; id: string; filename: string; caption?: string };

/**
 * Step 2: send it. Same 24 h rule and the same result types as sendText.
 * voice:true makes an Ogg/Opus recording show as a real voice note (mic icon).
 */
export function sendMedia(to: string, m: OutMedia): Promise<SendResult> {
  const caption = m.kind !== "audio" && m.caption ? { caption: m.caption.slice(0, 1024) } : {};
  const media =
    m.kind === "audio"
      ? { id: m.id, ...(m.voice ? { voice: true } : {}) }
      : m.kind === "document"
        ? { id: m.id, filename: m.filename, ...caption }
        : { id: m.id, ...caption };
  return post(`/${phoneNumberId()}/messages`, { messaging_product: "whatsapp", to, type: m.kind, [m.kind]: media });
}

/**
 * Media the inbox will serve, by type. Anything else is handed over as a
 * plain download (application/octet-stream), never as something the browser
 * would open and run on the store's own address (HTML, SVG, scripts).
 */
const SAFE_MEDIA_TYPES = new Set([
  "image/jpeg", "image/png", "image/webp",
  "audio/ogg", "audio/mpeg", "audio/mp4", "audio/aac", "audio/amr",
  "video/mp4", "video/3gpp",
  "application/pdf",
]);
export function safeMediaType(mime: string | null | undefined): string {
  const base = String(mime ?? "").split(";")[0].trim().toLowerCase();
  return SAFE_MEDIA_TYPES.has(base) ? base : "application/octet-stream";
}

/** Bigger files can't come back through one Netlify function answer. */
export const MAX_MEDIA_BYTES = 4 * 1024 * 1024;

/** Only Meta's own servers (or the local fake in a rehearsal) ever see the token. */
function isMetaMediaUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (process.env.LOCAL_TEST_DB === "1" && u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return true;
  // Cloud API media is served from lookaside.fbsbx.com today; the others are
  // Meta's own CDNs, allowed in case they move it. HTTPS only: the token
  // must never travel in clear text.
  return u.protocol === "https:" && /(^|\.)(fbsbx\.com|fbcdn\.net|facebook\.com|whatsapp\.net)$/.test(u.hostname);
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
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (!meta.ok) return { ok: false, error: `media lookup ${meta.status}`, status: meta.status === 404 ? 404 : 502 };
    const { url, mime_type, file_size } = (await meta.json()) as { url?: string; mime_type?: string; file_size?: number };
    if (!url) return { ok: false, error: "media has no url (expired?)", status: 404 };
    if (typeof file_size === "number" && file_size > MAX_MEDIA_BYTES) {
      return { ok: false, error: `too big to show here (${(file_size / 1048576).toFixed(1)} MB, the limit is 4 MB)`, status: 413 };
    }

    // Follow redirects by hand, so the token is only ever sent to a Meta host.
    let next = url;
    for (let hop = 0; hop < 4; hop++) {
      if (!isMetaMediaUrl(next)) return { ok: false, error: "unexpected media host", status: 502 };
      const file = await fetch(next, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      });
      if (file.status >= 300 && file.status < 400) {
        const loc = file.headers.get("location");
        if (!loc) return { ok: false, error: `media download ${file.status} with no address`, status: 502 };
        next = new URL(loc, next).toString();
        continue;
      }
      if (!file.ok) return { ok: false, error: `media download ${file.status}`, status: 502 };
      const len = Number(file.headers.get("content-length"));
      if (Number.isFinite(len) && len > MAX_MEDIA_BYTES) {
        return { ok: false, error: `too big to show here (${(len / 1048576).toFixed(1)} MB, the limit is 4 MB)`, status: 413 };
      }
      const bytes = await file.arrayBuffer();
      if (bytes.byteLength > MAX_MEDIA_BYTES) return { ok: false, error: "too big to show here (over 4 MB)", status: 413 };
      return { ok: true, contentType: safeMediaType(mime_type || file.headers.get("content-type")), bytes };
    }
    return { ok: false, error: "too many redirects", status: 502 };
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

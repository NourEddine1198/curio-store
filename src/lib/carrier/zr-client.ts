// ─────────────────────────────────────────────────────────────
// ZR EXPRESS — the raw HTTP layer.
//
// Only this file knows about their URLs, headers and rate limits.
// The adapter above it speaks our language; this one speaks theirs.
//
// Their published quotas (app.zrexpress.app/api-rest/tokens — NOT in
// the public docs):
//   • 200 requests / minute per token
//   • 120 / minute for POST /parcels/search
//   • 10 / minute for bulk create or delete, PER ACCOUNT
//   • 600 / 5 minutes per source IP
// On 429 they send Retry-After and say plainly: do not replay in a loop.
// ─────────────────────────────────────────────────────────────

// The one exception to the real address: a LOCAL rehearsal (scripts/localdb.mjs
// sets LOCAL_TEST_DB=1, never set on Netlify) may point ZR at a fake on this
// computer, so a test can never create a real parcel. Anything else is ignored.
const LOCAL_ZR =
  process.env.LOCAL_TEST_DB === "1" && /^http:\/\/(127\.0\.0\.1|localhost):\d+/.test(process.env.ZR_API_BASE_LOCAL || "")
    ? process.env.ZR_API_BASE_LOCAL!
    : null;
export const ZR_BASE = LOCAL_ZR || "https://api.zrexpress.app/api/v1";

/** Bulk is capped at 10/min for the whole account, so keep calls ~6s apart. */
const BULK_MIN_GAP_MS = 6_500;
let lastBulkAt = 0;

export interface ZrConfig {
  apiKey: string;
  tenantId: string;
}

export function readZrConfig(): { ok: true; cfg: ZrConfig } | { ok: false; error: string } {
  const apiKey = process.env.ZR_API_KEY;
  const tenantId = process.env.ZR_TENANT_ID;
  if (!apiKey) return { ok: false, error: "ZR_API_KEY is not set in environment variables" };
  if (!tenantId) return { ok: false, error: "ZR_TENANT_ID is not set in environment variables" };
  return { ok: true, cfg: { apiKey, tenantId } };
}

export interface ZrResponse<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  retryAfterSec?: number;
}

function headers(cfg: ZrConfig): Record<string, string> {
  return {
    "X-Api-Key": cfg.apiKey,
    "X-Tenant": cfg.tenantId,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

/**
 * One request. Never retries on its own — a silent retry on a parcel
 * create is how a customer ends up with two boxes. Callers decide.
 */
export async function zrFetch<T>(
  cfg: ZrConfig,
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {}
): Promise<ZrResponse<T>> {
  const url = `${ZR_BASE}${path}`;
  try {
    // A hung socket would otherwise burn the whole serverless budget and take
    // the rest of the batch down with it.
    const res = await fetch(url, {
      method: init.method ?? "GET",
      headers: headers(cfg),
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
    });

    // Retry-After is seconds OR an HTTP date. Number() on a date gives NaN,
    // which silently became "no backoff at all".
    const ra = res.headers.get("Retry-After");
    let retryAfterSec: number | undefined;
    if (ra) {
      const asNumber = Number(ra);
      if (Number.isFinite(asNumber) && asNumber >= 0) retryAfterSec = asNumber;
      else {
        const at = Date.parse(ra);
        if (!Number.isNaN(at)) retryAfterSec = Math.max(0, Math.ceil((at - Date.now()) / 1000));
      }
    }

    let data: unknown = null;
    let parsedAsJson = false;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
        parsedAsJson = true;
      } catch {
        data = text;
      }
    }

    // A 200 that isn't JSON is not a success. A proxy, a WAF or a maintenance
    // page answers 200 with HTML; without this check we would mark orders
    // SHIPPED for parcels that were never created.
    if (res.ok && text && !parsedAsJson) {
      return {
        ok: false,
        status: res.status,
        error: `ZR returned ${res.status} but not JSON — a proxy or maintenance page, not a real answer`,
        data: data as T,
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: describeError(res.status, data),
        retryAfterSec,
        data: data as T,
      };
    }
    return { ok: true, status: res.status, data: data as T };
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown";
    return { ok: false, status: 0, error: `Network error reaching ZR Express: ${message}` };
  }
}

/** Space bulk calls so we never trip their 10-per-minute account cap. */
/**
 * Keep bulk creates under ZR's 10-a-minute account cap.
 *
 * KNOWN LIMIT: this counter lives in one serverless instance's memory, so two
 * instances running at once could together exceed the cap. We do NOT put it in
 * the database on purpose — a counter written on every send is exactly the kind
 * of constant traffic that burned through the Neon free quota and took the
 * store down once already.
 *
 * What makes that acceptable: since the bulk-ship route started sending a whole
 * batch in ONE call, a busy day is a handful of these, not one per order. And
 * if we do trip the cap, ZR answers 429 with Retry-After, zrFetch surfaces it,
 * and NOTHING is created — so the worst case is an agent being told to wait,
 * never a duplicated parcel.
 */
export async function throttleBulk(): Promise<void> {
  const wait = lastBulkAt + BULK_MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastBulkAt = Date.now();
}

/** Turn their RFC-7807 problem bodies into one readable sentence. */
function describeError(status: number, data: unknown): string {
  if (status === 401) return "ZR rejected the API key (401). It may have expired — they last at most 365 days.";
  if (status === 403) return "ZR says this token lacks permission (403). The user that made it needs supplier-admin.";
  if (status === 429) return "ZR rate limit hit (429). Back off and retry after the delay they gave.";

  if (data && typeof data === "object") {
    const o = data as Record<string, unknown>;
    const title = typeof o.title === "string" ? o.title : "";
    const detail = typeof o.detail === "string" ? o.detail : "";
    const errs = Array.isArray(o.errors)
      ? (o.errors as Record<string, unknown>[])
          .map((e) => (typeof e?.description === "string" ? e.description : ""))
          .filter(Boolean)
          .join("; ")
      : "";
    const parts = [title, detail, errs].filter(Boolean);
    if (parts.length) return `ZR error (${status}): ${parts.join(" — ")}`;
  }
  return `ZR error (${status})`;
}

// ─────────────────────────────────────────────────────────────
// Phone numbers.
//
// We store what the customer typed: "0550 11 22 33", "0550112233",
// occasionally "+213550112233". ZR wants a valid international
// number or the parcel is refused outright. This is the single most
// likely cause of a failed batch on day one, so it is deliberately
// strict and returns null rather than guessing.
// ─────────────────────────────────────────────────────────────
export function toInternationalDZ(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = String(raw).replace(/[^\d+]/g, "");
  if (!s) return null;

  // Strip the country code if present, THEN the national leading zero.
  // These used to be one else-if chain, which meant "+213 0550 11 22 33" —
  // one of the commonest ways Algerians write their own number — had the
  // +213 removed and the 0 left behind, failed both patterns, and was
  // rejected. Every customer who wrote it that way would have been dropped.
  if (s.startsWith("+213")) s = s.slice(4);
  else if (s.startsWith("00213")) s = s.slice(5);
  else if (s.startsWith("213") && s.length > 9) s = s.slice(3);

  s = s.replace(/\D/g, "");
  if (s.startsWith("0")) s = s.slice(1);

  // Algerian mobiles are 9 digits after the leading zero and start 5, 6 or 7.
  // Landlines are 8 digits starting with 2, 3 or 4. Anything else we refuse,
  // because a parcel with a bad number is worse than a parcel we didn't send.
  if (/^[567]\d{8}$/.test(s)) return `+213${s}`;
  if (/^[234]\d{7}$/.test(s)) return `+213${s}`;
  return null;
}

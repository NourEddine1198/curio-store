// ─────────────────────────────────────────────────────────────
// ZR EXPRESS — shipping labels.
//
// ZR makes the label itself. One call with up to 250 tracking numbers gives
// back ONE web page (a link, valid about 24 hours): 4 labels per A4 sheet,
// each 10 x 14.85 cm, with the barcode, QR code, address, the cash to collect
// and the products. We only decide WHICH orders can have a label, ask ZR, and
// hand the link back. Nothing here writes to the database or creates a parcel.
//
// Endpoint (docs.zrexpress.app, "generatemultiplelabelsendpoint"):
//   POST /parcels/labels/multiple   { trackingNumbers: string[1..250] }
//   → { fileUrl: string | null, failedTrackingNumbers: string[] }
// ─────────────────────────────────────────────────────────────
import { readZrConfig, zrFetch } from "./zr-client";

/** ZR refuses more than this in one call. */
export const ZR_LABEL_MAX = 250;

/** A ZR parcel id (UUID) is NOT a tracking number; ZR's own look like "16-UFK4S1E0A7-ZR". */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZR_TRACKING_RE = /-ZR$/i;

export interface LabelOrderRow {
  orderNumber: number;
  carrier: string | null;
  trackingCode: string | null;
}

export interface LabelSkip {
  orderNumber: number;
  reason: string;
}

export interface LabelPlan {
  /** What we will ask ZR for, in order-number order. */
  wanted: { orderNumber: number; tracking: string }[];
  skipped: LabelSkip[];
}

/**
 * Split the ticked orders into "ZR has a parcel for it" and "cannot print",
 * with a plain reason for every one that cannot. A label for a parcel that is
 * not ZR's, or does not exist yet, would just come back as a failure from ZR
 * with no hint which order it was.
 */
export function planLabels(orderNumbers: number[], rows: LabelOrderRow[]): LabelPlan {
  const byNumber = new Map(rows.map((r) => [r.orderNumber, r]));
  const wanted: LabelPlan["wanted"] = [];
  const skipped: LabelSkip[] = [];

  for (const orderNumber of [...orderNumbers].sort((a, b) => a - b)) {
    const row = byNumber.get(orderNumber);
    if (!row) {
      skipped.push({ orderNumber, reason: "ما لقيناش الطلب" });
      continue;
    }
    const code = (row.trackingCode ?? "").trim();
    if (!code) {
      skipped.push({ orderNumber, reason: "مازال ما تبعثش للشحن (ما عندوش كود تتبع)" });
      continue;
    }
    // OrderDZ reports a parcel by ZR's internal id first; our sync swaps it for
    // the real tracking number within the half hour. ZR's label tool wants the number.
    if (UUID_RE.test(code)) {
      skipped.push({ orderNumber, reason: "كود التتبع مازال ما تحدّثش، عاود بعد شوية" });
      continue;
    }
    if (row.carrier !== "zrexpress" && !ZR_TRACKING_RE.test(code)) {
      skipped.push({ orderNumber, reason: "ماشي ZR (شحن بـ Ecotrack)" });
      continue;
    }
    wanted.push({ orderNumber, tracking: code });
  }
  return { wanted, skipped };
}

export type LabelResult =
  | { ok: true; fileUrl: string; failedTrackingNumbers: string[] }
  | { ok: false; error: string; status: number };

interface ZrLabelBody {
  fileUrl?: string | null;
  failedTrackingNumbers?: string[] | null;
}

/** Ask ZR for one page holding every label. */
export async function fetchZrLabels(trackingNumbers: string[]): Promise<LabelResult> {
  const unique = Array.from(new Set(trackingNumbers.filter(Boolean)));
  if (unique.length === 0) {
    return { ok: false, error: "no tracking numbers to label", status: 400 };
  }
  if (unique.length > ZR_LABEL_MAX) {
    return { ok: false, error: `ZR prints at most ${ZR_LABEL_MAX} labels at a time`, status: 400 };
  }

  const cfg = readZrConfig();
  if (!cfg.ok) return { ok: false, error: cfg.error, status: 503 };

  // 250 labels can take a while to draw; the route's own limit is 30 s.
  const res = await zrFetch<ZrLabelBody>(cfg.cfg, "/parcels/labels/multiple", {
    method: "POST",
    body: { trackingNumbers: unique },
    timeoutMs: 25_000,
  });
  if (!res.ok) return { ok: false, error: res.error ?? "ZR error", status: 502 };

  const fileUrl = res.data?.fileUrl;
  // Only ever hand a browser a real https link, never whatever a proxy sent back.
  if (typeof fileUrl !== "string" || !labelUrlOk(fileUrl, false)) {
    return { ok: false, error: "ZR did not produce any label", status: 502 };
  }
  const failed = res.data?.failedTrackingNumbers;
  return { ok: true, fileUrl, failedTrackingNumbers: Array.isArray(failed) ? failed : [] };
}

/**
 * Is this a link we may hand to a browser (zrOnly=false) or download ourselves
 * (zrOnly=true: only ZR's own file store)? https only — except a rehearsal on
 * this computer (LOCAL_TEST_DB=1, never set on Netlify) may use a fake ZR on
 * localhost, the same rule zr-client.ts uses for the API itself.
 */
function labelUrlOk(raw: string, zrOnly: boolean): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return !zrOnly || u.hostname === "files.zrexpress.app";
    return (
      process.env.LOCAL_TEST_DB === "1" &&
      u.protocol === "http:" &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────
// ONE LABEL PER A5 SHEET.
//
// ZR's page is built for A4: a stack of pages, each a 2 x 2 grid of 105 x 148 mm
// labels (exactly A6) with cut lines. A thermal A5 printer wants one label per
// sheet instead. So we download ZR's own page and add a handful of style rules
// that (1) make the sheet A5, (2) give every label a sheet of its own at ~135%,
// and (3) hide the cut lines. ZR's label markup is not touched.
//
// If ZR ever renames these classes the rules simply stop matching and the page
// looks like the A4 one again, visible in the print preview.
// ─────────────────────────────────────────────────────────────
const A5_CSS = [
  "@page{size:A5 portrait;margin:0}",
  "html,body{width:148mm;height:auto;margin:0}",
  ".a4-page{display:block;width:148mm;height:auto;break-after:auto;page-break-after:auto}",
  ".cut-line-horizontal,.cut-line-vertical,.scissors{display:none}",
  ".bordereau-wrapper{width:148mm;height:210mm;break-after:page;page-break-after:always}",
  // No blank sheet after the very last label.
  ".a4-page.last-page .bordereau-wrapper:last-child{break-after:avoid;page-break-after:avoid}",
  // 105 x 148 mm label x 1.35 = 142 x 200 mm: fills A5 with room for the printer's own margin.
  ".bordereau-wrapper .bordereau-parcel{scale:1.35}",
].join("\n");

/** What one reply from our server can safely carry (Netlify caps a response near 6 MB). */
const MAX_A5_BYTES = 4.5 * 1024 * 1024;

/**
 * ZR writes the same logo (44 KB of base64) into EVERY label. Keep one copy in a
 * CSS variable and point every label at it: 250 labels go from ~12 MB to ~2 MB.
 * Returns the page with the repeats replaced, plus the variable rules to add.
 */
function shareRepeatedImages(html: string): { html: string; rootCss: string } {
  const re = /url\((['"]?)(data:[^'")]{2000,})\1\)/g;
  const counts = new Map<string, number>();
  Array.from(html.matchAll(re)).forEach((m) => counts.set(m[2], (counts.get(m[2]) ?? 0) + 1));

  const names = new Map<string, string>();
  counts.forEach((n, uri) => {
    if (n > 1) names.set(uri, `--curio-img-${names.size}`);
  });
  if (names.size === 0) return { html, rootCss: "" };

  const out = html.replace(re, (whole, _q, uri: string) => (names.has(uri) ? `var(${names.get(uri)})` : whole));
  const rootCss = `:root{${Array.from(names, ([uri, name]) => `${name}:url("${uri}")`).join(";")}}\n`;
  return { html: out, rootCss };
}

/** ZR's label page, re-laid-out as one label per A5 sheet. Pure: no network. */
export function toA5Page(zrHtml: string): string {
  const { html, rootCss } = shareRepeatedImages(zrHtml);
  const style = `<style id="curio-a5">\n${rootCss}${A5_CSS}\n</style>`;
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, () => style + "</head>") : style + html;
}

/** Download ZR's label page and turn it into the A5 version. */
export async function buildA5Page(
  fileUrl: string
): Promise<{ ok: true; html: string } | { ok: false; error: string; status: number }> {
  if (!labelUrlOk(fileUrl, true)) {
    return { ok: false, error: "the label link is not on ZR's file store", status: 502 };
  }
  let text: string;
  try {
    const res = await fetch(fileUrl, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { ok: false, error: `ZR's label file answered ${res.status}`, status: 502 };
    text = await res.text();
  } catch (err) {
    return { ok: false, error: `could not download ZR's label file: ${err instanceof Error ? err.message : "unknown"}`, status: 502 };
  }
  if (!/class=['"][^'"]*\bbordereau-parcel\b/.test(text)) {
    return { ok: false, error: "ZR's label page has no labels in it", status: 502 };
  }
  const html = toA5Page(text);
  if (Buffer.byteLength(html, "utf8") > MAX_A5_BYTES) {
    return { ok: false, error: "too many labels for one A5 page, tick fewer orders", status: 413 };
  }
  return { ok: true, html };
}

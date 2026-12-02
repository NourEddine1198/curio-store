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
  if (typeof fileUrl !== "string" || !/^https:\/\//i.test(fileUrl)) {
    return { ok: false, error: "ZR did not produce any label", status: 502 };
  }
  const failed = res.data?.failedTrackingNumbers;
  return { ok: true, fileUrl, failedTrackingNumbers: Array.isArray(failed) ? failed : [] };
}

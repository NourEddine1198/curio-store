import { db } from "@/lib/db";
import { PAGE_V2_FROM, PLANS, pageSections } from "@/lib/split-guard";

// ─────────────────────────────────────────────────────────────
// The drop-off funnel of a split test, read on /split.
//
// The order page reports each visitor's steps through POST /api/split/step
// (tracking shipped 30 Nov 2026). Rows from before that have no steps at all,
// so the funnel only counts visitors FIRST SEEN after the tracking went live:
// the moment the first page reported in, minus a minute so that first visitor
// (whose row is made a few seconds before their first report) is not cut off.
// `?since=` on the results URL overrides it, to read a later window.
//
// Every step is "did this visitor EVER do it", so each row of the funnel is a
// share of the same people and the drops between rows are real drop-offs.
// ─────────────────────────────────────────────────────────────

export const FUNNEL_STEPS = ["stayed", "order", "plan", "form", "wilaya", "press", "placed"] as const;
type StepKey = (typeof FUNNEL_STEPS)[number];
type Steps = Record<StepKey, number>;

export interface FunnelSide {
  variant: string;
  visitors: number;
  steps: Steps;
  firstPlan: Record<string, number>; // which offer their FIRST tap was
  sections: Record<string, number>; // visitors who saw at least this far down
  feeIfPressed: number | null; // average delivery fee on screen, for those who pressed «أكّد الطلب»
  feeIfLeft: number | null; // …and for those who saw a fee and left without pressing
  errors: { text: string; count: number }[]; // last message shown to those who pressed and never ordered
  ordersInShop: number; // real orders on this version since the start (junk excluded), to check "placed" against
}

export interface FunnelAdRow {
  ad: string | null; // utm_content = the Meta ad id
  campaign: string | null;
  variant: string;
  visitors: number;
  steps: Steps;
}

export interface Funnel {
  since: string | null;
  sinceFrom: "auto" | "param" | "none";
  sections: string[]; // the page's sections top to bottom, for the scroll chart
  sides: FunnelSide[];
  ads: FunnelAdRow[];
}

const LEAD_MS = 60 * 1000;
const JUNK = ["WRONG", "DUPLICATE"];

// Page v2 (from 8 Dec 2026) has the offers third instead of sixth, so each
// visitor's depth is read along the order of the page THEY saw. Only the warm
// door ran on both pages; its rows are told apart by when they were first seen.
const sectionsOf = (test: string, firstSeenAt: Date) =>
  pageSections(test, test === "rakibni-warm" && firstSeenAt >= PAGE_V2_FROM);

const emptySteps = (): Steps => ({ stayed: 0, order: 0, plan: 0, form: 0, wilaya: 0, press: 0, placed: 0 });
const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

export async function buildFunnel(
  test: string,
  versions: string[],
  sinceParam: string | null,
  orders: { splitVariant: string | null; status: string; createdAt: Date }[],
): Promise<Funnel> {
  let since: Date | null = null;
  let sinceFrom: Funnel["sinceFrom"] = "none";
  const asked = sinceParam ? new Date(sinceParam) : null;
  if (asked && !isNaN(asked.getTime())) {
    since = asked;
    sinceFrom = "param";
  } else {
    const first = await db.splitVisitor.aggregate({ where: { test, trackedAt: { not: null } }, _min: { trackedAt: true } });
    if (first._min.trackedAt) {
      since = new Date(first._min.trackedAt.getTime() - LEAD_MS);
      sinceFrom = "auto";
    }
  }
  const chart = sectionsOf(test, new Date());
  if (!since) return { since: null, sinceFrom, sections: chart, sides: [], ads: [] };

  const rows = await db.splitVisitor.findMany({
    where: { test, firstSeenAt: { gte: since } },
    select: {
      variant: true, utmContent: true, utmCampaign: true, firstSeenAt: true,
      trackedAt: true, reachedOrderAt: true, pickedPlanAt: true, firstPlan: true,
      startedFormAt: true, pickedWilayaAt: true, feeShown: true, triedSubmitAt: true,
      lastError: true, placedAt: true, maxSection: true,
    },
  });

  const sides: Record<string, FunnelSide & { _feeP: number[]; _feeL: number[]; _err: Record<string, number> }> = {};
  for (const v of versions) {
    sides[v] = {
      variant: v, visitors: 0, steps: emptySteps(),
      firstPlan: Object.fromEntries(PLANS.map((p) => [p, 0])),
      sections: Object.fromEntries(chart.map((s) => [s, 0])),
      feeIfPressed: null, feeIfLeft: null, errors: [], ordersInShop: 0,
      _feeP: [], _feeL: [], _err: {},
    };
  }
  const ads: Record<string, FunnelAdRow> = {};

  for (const r of rows) {
    const side = sides[r.variant];
    if (!side) continue;
    // Everyone saw the top; a visitor who never reported a section saw only that.
    const secs = sectionsOf(test, r.firstSeenAt);
    const depth = Math.max(0, r.maxSection ? secs.indexOf(r.maxSection) : 0);
    const did: Steps = {
      stayed: r.trackedAt ? 1 : 0,
      // Passing the offers counts as reaching them: a fast flick (or a jump
      // to the bottom) can carry someone past before the page's 30%-of-the-
      // screen check sees the section, yet they reached the questions or the
      // box below it. Anything done in the offers or the form proves it too.
      order: r.reachedOrderAt || depth >= secs.indexOf("order") || r.pickedPlanAt || r.startedFormAt ||
        r.pickedWilayaAt || r.triedSubmitAt || r.placedAt ? 1 : 0,
      plan: r.pickedPlanAt ? 1 : 0,
      form: r.startedFormAt ? 1 : 0,
      wilaya: r.pickedWilayaAt ? 1 : 0,
      press: r.triedSubmitAt ? 1 : 0,
      placed: r.placedAt ? 1 : 0,
    };

    side.visitors++;
    for (const k of FUNNEL_STEPS) side.steps[k] += did[k];
    if (r.firstPlan && side.firstPlan[r.firstPlan] != null) side.firstPlan[r.firstPlan]++;
    for (let i = 0; i <= depth; i++) side.sections[secs[i]]++;
    if (r.pickedWilayaAt && r.feeShown != null) {
      if (r.triedSubmitAt || r.placedAt) side._feeP.push(r.feeShown);
      else side._feeL.push(r.feeShown);
    }
    if (r.triedSubmitAt && !r.placedAt && r.lastError) {
      side._err[r.lastError] = (side._err[r.lastError] || 0) + 1;
    }

    const adKey = (r.utmContent || "") + "|" + r.variant;
    const ad = (ads[adKey] ||= {
      ad: r.utmContent, campaign: r.utmCampaign, variant: r.variant, visitors: 0, steps: emptySteps(),
    });
    ad.visitors++;
    for (const k of FUNNEL_STEPS) ad.steps[k] += did[k];
  }

  for (const o of orders) {
    const side = o.splitVariant ? sides[o.splitVariant] : undefined;
    if (side && o.createdAt >= since && JUNK.indexOf(o.status) === -1) side.ordersInShop++;
  }

  return {
    since: since.toISOString(),
    sinceFrom,
    sections: chart,
    sides: versions.map((v) => {
      const { _feeP, _feeL, _err, ...side } = sides[v];
      side.feeIfPressed = avg(_feeP);
      side.feeIfLeft = avg(_feeL);
      side.errors = Object.entries(_err)
        .map(([text, count]) => ({ text, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 6);
      return side;
    }),
    // Biggest ads first; the untagged visitors (no utm_content) sort with the rest.
    ads: Object.values(ads).sort((a, b) => b.visitors - a.visitors || a.variant.localeCompare(b.variant)),
  };
}

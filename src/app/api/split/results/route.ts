import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { physicalUnitsOf } from "@/lib/product-composition";
import { NOT_A_TEST, RAKIBNI_WORLDS, SPLIT_TESTS, rakibniKind } from "@/lib/rakibni";
import { buildFunnel } from "@/lib/split-funnel";

// ─────────────────────────────────────────────────────────────
// GET /api/split/results?test=rakibni-one — admin. The split test's
// scoreboard, read on /split.
//
// Per version: how many people saw it, what they ordered, and the estimated
// profit per 100 visitors — the one number the verdict is taken from
// (launch playbook, lesson 2c). Ad cost is left out on purpose: one ad feeds
// both pages equally, so it cancels out of the comparison.
//
// The rules were agreed BEFORE the test so nobody reads what they want into
// it later: at least 7 days AND about 40 confirmed orders on each page; a page
// that earns 20%+ more per 100 visitors wins; closer than that is a tie, and a
// tie goes to A (it moves more boxes and its message is simpler).
// ─────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";
export const revalidate = 0;

const ADMIN_KEY = process.env.ADMIN_KEY;

// The playbook's test-reader costs, so this page and that calculator agree.
// Profit of one confirmed order =
//   (1 − returns) × (products − boxes × box − gift sheets − confirmation)
//   − packing − returns × return fee
const COST = { box: 370, giftSheets: 120, confirmation: 120, packing: 70, returnRate: 0.15, returnFee: 50 };
const MIN_DAYS = 7;
const MIN_CONFIRMED = 40;
const WIN_GAP = 0.2;

const JUNK = ["WRONG", "DUPLICATE"];
const DEAD = ["CANCELLED", "EXPIRED"];
const CONFIRMED = [
  "CONFIRMED", "PROCESSING", "SHIPPED", "IN_TRANSIT", "OUT_FOR_DELIVERY",
  "AT_STOPDESK", "DELIVERY_FAILED", "IN_RETURN", "DELIVERED", "RETURNED",
];
const RETURNS = ["RETURNED", "IN_RETURN"];

interface Side {
  variant: string;
  visitors: number;
  visits: number;
  orders: number; // placed, junk excluded
  junk: number;
  cancelled: number;
  waiting: number; // not called through yet
  confirmed: number;
  delivered: number;
  returned: number;
  confirmedMix: { singles: number; duos: number; sets: number };
  boxesConfirmed: number;
  revenueConfirmed: number; // products only, no delivery
  profitEstimate: number;
  profitPer100: number | null;
  boxesPer100: number | null;
  ordersPer100: number | null;
}

function emptySide(variant: string): Side {
  return {
    variant, visitors: 0, visits: 0, orders: 0, junk: 0, cancelled: 0, waiting: 0,
    confirmed: 0, delivered: 0, returned: 0,
    confirmedMix: { singles: 0, duos: 0, sets: 0 },
    boxesConfirmed: 0, revenueConfirmed: 0, profitEstimate: 0,
    profitPer100: null, boxesPer100: null, ordersPer100: null,
  };
}

export async function GET(request: NextRequest) {
  if (!ADMIN_KEY || request.headers.get("x-admin-key") !== ADMIN_KEY) {
    return NextResponse.json({ error: "غير مصرح" }, { status: 401 });
  }
  try {
    const params = new URL(request.url).searchParams;
    const test = params.get("test") || "rakibni-one";
    const versions = SPLIT_TESTS[test];
    if (!versions) return NextResponse.json({ error: "unknown test" }, { status: 400 });

    const sides: Record<string, Side> = {};
    for (const v of versions) sides[v] = emptySide(v);

    const visitorGroups = await db.splitVisitor.groupBy({
      by: ["variant"],
      where: { test },
      _count: { _all: true },
      _sum: { visits: true },
      _min: { firstSeenAt: true },
    });
    let startedAt: Date | null = null;
    for (const g of visitorGroups) {
      const s = sides[g.variant];
      if (!s) continue;
      s.visitors = g._count._all;
      s.visits = g._sum.visits || 0;
      const first = g._min.firstSeenAt;
      if (first && (!startedAt || first < startedAt)) startedAt = first;
    }

    const orders = await db.order.findMany({
      where: { splitTest: test },
      select: {
        orderNumber: true, status: true, subtotal: true, splitVariant: true, createdAt: true,
        items: { select: { quantity: true, product: { select: { slug: true } } } },
      },
    });

    for (const o of orders) {
      const s = o.splitVariant ? sides[o.splitVariant] : undefined;
      if (!s) continue;
      if (JUNK.indexOf(o.status) !== -1) { s.junk++; continue; }
      s.orders++;
      if (DEAD.indexOf(o.status) !== -1) { s.cancelled++; continue; }
      if (CONFIRMED.indexOf(o.status) === -1) { s.waiting++; continue; }

      s.confirmed++;
      if (o.status === "DELIVERED") s.delivered++;
      if (RETURNS.indexOf(o.status) !== -1) s.returned++;

      let boxes = 0;
      let sets = 0;
      for (const it of o.items) {
        const slug = it.product?.slug || "";
        const parts = physicalUnitsOf(slug);
        for (const w of RAKIBNI_WORLDS) boxes += (parts[w] || 0) * it.quantity;
        const kind = rakibniKind(slug);
        if (kind === "set") { sets += it.quantity; s.confirmedMix.sets += it.quantity; }
        else if (kind === "duo") s.confirmedMix.duos += it.quantity;
        else if (kind === "single") s.confirmedMix.singles += it.quantity;
      }
      s.boxesConfirmed += boxes;
      s.revenueConfirmed += o.subtotal;
      s.profitEstimate +=
        (1 - COST.returnRate) * (o.subtotal - boxes * COST.box - sets * COST.giftSheets - COST.confirmation)
        - COST.packing - COST.returnRate * COST.returnFee;
    }

    for (const v of versions) {
      const s = sides[v];
      s.profitEstimate = Math.round(s.profitEstimate);
      if (s.visitors > 0) {
        s.profitPer100 = Math.round((s.profitEstimate / s.visitors) * 100);
        s.boxesPer100 = Math.round((s.boxesConfirmed / s.visitors) * 1000) / 10;
        s.ordersPer100 = Math.round((s.orders / s.visitors) * 1000) / 10;
      }
    }

    // ── The verdict, by the rules agreed before the test ──
    const days = startedAt ? Math.floor((Date.now() - startedAt.getTime()) / 86400000) : 0;
    let verdict: { ready: boolean; winner: string | null; gapPct: number | null; message: string } = {
      ready: false, winner: null, gapPct: null, message: "",
    };
    // Only a real A/B test gets a verdict: not the one-price page, not the
    // people counted apart because they saw an earlier page (NOT_A_TEST).
    if (versions.length === 2 && NOT_A_TEST.indexOf(test) === -1) {
      const [a, b] = versions.map((v) => sides[v]);
      const ready = days >= MIN_DAYS && a.confirmed >= MIN_CONFIRMED && b.confirmed >= MIN_CONFIRMED;
      if (!ready) {
        verdict = {
          ready: false, winner: null, gapPct: null,
          message: `Not yet: needs ${MIN_DAYS}+ days and ~${MIN_CONFIRMED} confirmed orders on EACH page (now ${days} days, ${a.confirmed} / ${b.confirmed}).`,
        };
      } else {
        const pa = a.profitPer100 || 0, pb = b.profitPer100 || 0;
        const hi = Math.max(pa, pb), lo = Math.min(pa, pb);
        const gap = lo > 0 ? (hi - lo) / lo : 1;
        const gapPct = Math.round(gap * 100);
        if (gap >= WIN_GAP) {
          const w = pa > pb ? a.variant : b.variant;
          verdict = { ready: true, winner: w, gapPct, message: `Page ${w} wins: ${gapPct}% more profit per 100 visitors.` };
        } else {
          verdict = { ready: true, winner: a.variant, gapPct, message: `Tie (${gapPct}% apart, under 20%): by the agreed rule, ${a.variant} wins the tie.` };
        }
      }
    }

    // Where on the page people stop. Its own window (from when the step
    // tracking went live), so it never mixes with the verdict's numbers above.
    const funnel = await buildFunnel(test, versions, params.get("since"), orders);

    return NextResponse.json({
      test, startedAt, days, costs: COST,
      rules: { minDays: MIN_DAYS, minConfirmedPerPage: MIN_CONFIRMED, winGap: WIN_GAP },
      sides: versions.map((v) => sides[v]),
      verdict,
      funnel,
    });
  } catch (error) {
    console.error("GET /api/split/results error:", error);
    return NextResponse.json({ error: "صار مشكل" }, { status: 500 });
  }
}

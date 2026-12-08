import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { cleanSplit } from "@/lib/rakibni";
import { BOT_RE, ID_RE, PLANS, clean, pageSections } from "@/lib/split-guard";

// ─────────────────────────────────────────────────────────────
// POST /api/split/step — public. How far down the order page a visitor got.
//
// /api/split/visit says how many people SAW each version; this says where
// they stopped: reached the offers, tapped one, started the form, chose a
// wilaya (the delivery fee appears), pressed «أكّد الطلب», got the thank-you
// screen. /split turns it into a funnel per version and per ad.
//
// The page sends everything it has seen so far in this page load, every few
// seconds while something new happens, and once more as it is closed. So a
// call that gets lost is simply repeated by the next one. Each step is kept
// only the FIRST time (a filled step is never overwritten), so a repeat costs
// one read and no write.
//
// It updates the visitor's EXISTING row and never makes one: only the visit
// counter decides who is a visitor. If the row is not there yet (the visit
// call is still on its way), it answers 202 and the page tries once more a
// few seconds later; everything else gets the usual silent 204. Like the
// visit counter it must never be able to break the page, so nothing here
// fails loudly.
//
// Body (text/plain JSON):
//   { test, variant, visitorId, pv:"v1"|"v2" (which page; v1 if missing),
//     s: { hello, order, plan:"one"|"two"|"set", form, wilaya, fee:<DA>,
//          press, err:"<the message shown>", placed, sec:"<section id>" } }
// ─────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";
export const revalidate = 0;

const NOT_YET = 202;

function answer(status = 204) {
  return new NextResponse(null, { status });
}

export async function POST(request: NextRequest) {
  try {
    const raw = await request.text();
    if (!raw || raw.length > 2000) return answer();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw);
    } catch {
      return answer();
    }

    const split = cleanSplit(body.test, body.variant);
    const visitorId = typeof body.visitorId === "string" ? body.visitorId : "";
    if (!split || !ID_RE.test(visitorId)) return answer();
    const s = body.s && typeof body.s === "object" ? (body.s as Record<string, unknown>) : null;
    if (!s) return answer();

    const ua = request.headers.get("user-agent") || "";
    if (!ua || BOT_RE.test(ua)) return answer();

    const row = await db.splitVisitor.findUnique({
      where: { visitorId_test: { visitorId, test: split.test } },
      select: {
        id: true, trackedAt: true, reachedOrderAt: true, pickedPlanAt: true,
        startedFormAt: true, pickedWilayaAt: true, feeShown: true, triedSubmitAt: true,
        lastError: true, placedAt: true, maxSection: true,
      },
    });
    if (!row) return answer(NOT_YET);

    const now = new Date();
    const data: {
      trackedAt?: Date; reachedOrderAt?: Date; pickedPlanAt?: Date; firstPlan?: string;
      startedFormAt?: Date; pickedWilayaAt?: Date; feeShown?: number; triedSubmitAt?: Date;
      lastError?: string; placedAt?: Date; maxSection?: string;
    } = {};

    if (!row.trackedAt) data.trackedAt = now;
    if (s.order && !row.reachedOrderAt) data.reachedOrderAt = now;
    if (typeof s.plan === "string" && PLANS.indexOf(s.plan) !== -1 && !row.pickedPlanAt) {
      data.pickedPlanAt = now;
      data.firstPlan = s.plan;
    }
    if (s.form && !row.startedFormAt) data.startedFormAt = now;
    if (s.wilaya && !row.pickedWilayaAt) data.pickedWilayaAt = now;
    // The fee is the latest one on screen, not the first: someone who switches
    // to a cheaper stop-desk and still leaves left on THAT price.
    if (typeof s.fee === "number" && Number.isFinite(s.fee) && s.fee >= 0 && s.fee <= 100000) {
      const fee = Math.round(s.fee);
      if (fee !== row.feeShown) data.feeShown = fee;
    }
    if (s.press && !row.triedSubmitAt) data.triedSubmitAt = now;
    const err = clean(s.err, 160);
    if (err && err !== row.lastError) data.lastError = err;
    if (s.placed && !row.placedAt) data.placedAt = now;
    // Furthest section, read along the order of the page that sent it: page v2
    // puts the offers third, page v1 sixth.
    const secs = pageSections(split.test, body.pv === "v2");
    const sec = typeof s.sec === "string" ? secs.indexOf(s.sec) : -1;
    if (sec > (row.maxSection ? secs.indexOf(row.maxSection) : -1)) data.maxSection = secs[sec];

    if (Object.keys(data).length) {
      await db.splitVisitor.update({ where: { id: row.id }, data });
    }
    return answer();
  } catch (error) {
    console.error("POST /api/split/step error:", error);
    return answer();
  }
}

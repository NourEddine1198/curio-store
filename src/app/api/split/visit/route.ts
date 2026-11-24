import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { cleanSplit } from "@/lib/rakibni";

// ─────────────────────────────────────────────────────────────
// POST /api/split/visit — public. The visitor counter of a split test.
//
// A split page calls this once per page load with its test, its version and
// the random id its browser keeps. The first call makes that visitor's row;
// later ones only bump `visits`. Unique visitors per version are the
// denominator of "profit per 100 visitors", so this is half of the verdict.
//
// The page sends it as text/plain — a "simple" request, so there is no CORS
// preflight and it can go out with keepalive as the page loads. Parsed as JSON
// here.
//
// It never fails loudly: a counter must not be able to break a page. Anything
// unusable is dropped with a 204, the same answer as a success.
// ─────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";
export const revalidate = 0;

const ID_RE = /^[a-z0-9]{12,40}$/i;
// Link previews and crawlers load pages too. Meta checks every ad's landing
// page, and none of those visits is a person who could buy.
const BOT_RE = /bot|crawl|spider|slurp|facebookexternalhit|meta-externalagent|headless|lighthouse|preview/i;
// More new "visitors" than this from one address in ten minutes is a script
// (or a test), not a crowd. Past that we stop counting, silently.
const IP_WINDOW_MS = 10 * 60 * 1000;
const IP_MAX_NEW = 40;

function done() {
  return new NextResponse(null, { status: 204 });
}

// Strings only, control characters and quote/angle marks out, length-capped —
// the same treatment the order route gives the utm tags.
function clean(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  let out = "";
  for (const ch of v) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) continue;
    if (ch === "<" || ch === ">" || ch === String.fromCharCode(34) || ch === String.fromCharCode(39)) continue;
    out += ch;
  }
  const s = out.trim().slice(0, max);
  return s.length ? s : null;
}

export async function POST(request: NextRequest) {
  try {
    const raw = await request.text();
    if (!raw || raw.length > 4000) return done();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw);
    } catch {
      return done();
    }

    const split = cleanSplit(body.test, body.variant);
    const visitorId = typeof body.visitorId === "string" ? body.visitorId : "";
    if (!split || !ID_RE.test(visitorId)) return done();

    const ua = request.headers.get("user-agent") || "";
    if (!ua || BOT_RE.test(ua)) return done();

    // A returning visitor is a cheap bump, and keeps the version they were
    // first given — the row is never re-assigned.
    const existing = await db.splitVisitor.findUnique({
      where: { visitorId_test: { visitorId, test: split.test } },
      select: { id: true },
    });
    if (existing) {
      await db.splitVisitor.update({
        where: { id: existing.id },
        data: { visits: { increment: 1 }, lastSeenAt: new Date() },
      });
      return done();
    }

    const ip =
      request.headers.get("x-nf-client-connection-ip") ||
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      null;
    if (ip) {
      const recent = await db.splitVisitor.count({
        where: { ip, firstSeenAt: { gte: new Date(Date.now() - IP_WINDOW_MS) } },
      });
      if (recent >= IP_MAX_NEW) return done();
    }

    await db.splitVisitor
      .create({
        data: {
          visitorId,
          test: split.test,
          variant: split.variant,
          landing: clean(body.landing, 120),
          utmSource: clean(body.utm_source, 40),
          utmCampaign: clean(body.utm_campaign, 120),
          utmContent: clean(body.utm_content, 120),
          referrer: clean(body.referrer, 300),
          ip,
          userAgent: clean(ua, 400),
        },
      })
      // Two first loads racing (a double-opened tab) meet the unique key: the
      // other one already counted this visitor, which is all we wanted.
      .catch(() => null);
    return done();
  } catch (error) {
    console.error("POST /api/split/visit error:", error);
    return done();
  }
}

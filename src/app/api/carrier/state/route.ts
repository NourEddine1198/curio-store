import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  describeRouting,
  invalidateCarrierRouting,
  NEVER_ZR_WILAYAS,
  SETTING_ZR_ENABLED,
  SETTING_ZR_WILAYAS,
} from "@/lib/carrier";
import type { OrderStatus } from "@/generated/prisma/enums";
import delivery from "@/data/delivery.json";
import zrPrices from "@/data/zr-prices.json";
import { PRICE_FLOOR_DA } from "@/lib/carrier/pricing";
import { ecotrackDeskCount } from "@/lib/carrier/ecotrack-territories";
import { zrOfficesFor } from "@/lib/carrier/zr-territories";

// ─────────────────────────────────────────────────────────────
// THE COURIER SWITCH.
//
// GET  — what is live right now, for the panel in /admin.
// POST — change it. In practice: send everything back to Ecotrack.
//
// WHY THIS IS NOT /api/settings
// That route writes any key you hand it and answers `success: true`
// whatever happens. A panel posting "carrier.zrenabled" — one wrong
// letter — would get a 200, create a junk row, and change nothing at
// all. The brake would look pulled and the parcels would keep going to
// ZR. The key names belong to the code that understands them, so this
// route owns them and the browser never spells them.
//
// WHAT THE SWITCH CANNOT DO
// It decides where orders NOT YET TAKEN go. A parcel already created at
// ZR stays at ZR — only ZR can move that, and only by hand. An order
// already taken keeps the courier stamped on it at checkout, which is
// the whole point of that stamp: see intendedCarrier in lib/carrier.
// ─────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const ADMIN_KEY = process.env.ADMIN_KEY;
function isOwner(req: NextRequest) {
  return Boolean(ADMIN_KEY) && req.headers.get("x-admin-key") === ADMIN_KEY;
}

/**
 * Orders already stamped ZR that nobody has sent yet.
 *
 * This is the number the panel must show beside the brake, because it is
 * the number the brake will NOT help: each of these keeps the courier it
 * was promised, by design. Someone has to decide what to do about them by
 * hand.
 *
 * Written as notIn rather than in on purpose. A working state added to
 * OrderStatus later is then counted by default; the other way round it
 * would quietly vanish from this total, and an undercount here reads as
 * "nothing to worry about".
 */
const FINISHED_WITH: OrderStatus[] = [
  "CANCELLED",
  "WRONG",
  "DUPLICATE",
  "EXPIRED",
  "HANDLED",
  "DELIVERED",
  "RETURNED",
  "IN_RETURN",
];

async function pendingZrCounts() {
  const where = {
    carrier: "zrexpress",
    trackingCode: null,
    status: { notIn: FINISHED_WITH },
  };
  const [total, stopDesk] = await Promise.all([
    db.order.count({ where }),
    db.order.count({ where: { ...where, deliveryType: "OFFICE" } }),
  ]);
  return { total, stopDesk };
}

/**
 * One setting, written safely on Neon over HTTP.
 *
 * Read-then-write, never upsert: the HTTP driver has no transactions, and
 * `key` is the primary key, so two writes landing together raise P2002
 * rather than merging. Catch that one case and finish as an update.
 */
async function writeSetting(key: string, value: string): Promise<void> {
  const existing = await db.siteSetting.findUnique({ where: { key } });
  if (existing) {
    if (existing.value === value) return;
    await db.siteSetting.update({ where: { key }, data: { value } });
    return;
  }
  try {
    await db.siteSetting.create({ data: { key, value } });
  } catch (e) {
    if ((e as { code?: string })?.code === "P2002") {
      await db.siteSetting.update({ where: { key }, data: { value } });
      return;
    }
    throw e;
  }
}

/**
 * Every wilaya, with what each courier can actually do there.
 *
 * The panel draws one row per wilaya from THIS, not from a list of its
 * own. A screen that keeps its own copy of which wilayas ZR serves is a
 * screen that will one day offer a wilaya ZR has no rate for.
 */
type ZrPrice = { home: number; stopdesk: number | null };
const ZR_PRICES = (zrPrices as { prices?: Record<string, ZrPrice> }).prices ?? {};

function wilayaRows() {
  const list = (delivery as { wilayas?: { code?: string | number; ar?: string | null }[] }).wilayas ?? [];
  return list.map((w) => {
    const code = String(w.code ?? "").trim().padStart(2, "0");
    const zr = ZR_PRICES[code];
    const never = NEVER_ZR_WILAYAS.has(code);
    const hasRate = Boolean(zr && zr.home >= PRICE_FLOOR_DA);
    return {
      code,
      ar: w.ar ?? code,
      // Can this wilaya be moved to ZR at all? A code, not a sentence: the
      // panel is in Darija and the wording belongs on the screen, not in an
      // API. But the reason IS sent, because "greyed out and no reason" is
      // how a screen gets argued with instead of believed.
      zrPossible: !never && hasRate,
      blockedBecause: never ? "never" : !hasRate ? "no-rate" : null,
      zrHome: zr?.home ?? null,
      zrDesk: zr?.stopdesk ?? null,
      zrOffices: zrOfficesFor(code).length,
      ecotrackDesks: ecotrackDeskCount(code),
    };
  });
}

export async function GET(request: NextRequest) {
  if (!isOwner(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    // Read past this instance's 60-second cache. A panel that shows a stale
    // answer after someone else flipped the switch is worse than a slow one.
    invalidateCarrierRouting();
    const [routing, pending] = await Promise.all([describeRouting(), pendingZrCounts()]);
    return NextResponse.json({
      ...routing,
      neverZr: Array.from(NEVER_ZR_WILAYAS).sort(),
      allWilayas: wilayaRows(),
      pendingZr: pending,
      // What the panel must tell the user about timing. Both are real and
      // both have bitten us; neither is "instant".
      timing: {
        newParcelsSeconds: 60,
        websiteSeconds: 600,
      },
    });
  } catch (error) {
    console.error("GET /api/carrier/state failed:", error);
    return NextResponse.json({ error: "Could not read the courier state" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  if (!isOwner(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let before: Awaited<ReturnType<typeof describeRouting>> | null = null;
  try {
    const body = await request.json();

    if (typeof body?.enabled !== "boolean") {
      return NextResponse.json({ error: "enabled must be true or false" }, { status: 400 });
    }
    const enabled: boolean = body.enabled;

    // `wilayas` is optional. Leaving it out keeps the list exactly as it is,
    // which is what the brake wants: turn ZR off now, turn it back on later
    // over the same wilayas without retyping them.
    let wilayaValue: string | null = null;
    if (body.wilayas !== undefined && body.wilayas !== null) {
      if (body.wilayas === "*") {
        // "*" is the whole country. It must be typed on purpose, never
        // arrived at by a checkbox that happened to be ticked.
        if (body.confirmAll !== true) {
          return NextResponse.json(
            { error: 'Sending every wilaya to ZR needs confirmAll: true' },
            { status: 400 }
          );
        }
        wilayaValue = "*";
      } else if (Array.isArray(body.wilayas)) {
        const codes: string[] = [];
        for (const raw of body.wilayas) {
          const code = String(raw ?? "").trim().padStart(2, "0");
          if (!/^[0-9]{2}$/.test(code) || code === "00") {
            return NextResponse.json({ error: `Not a wilaya code: ${String(raw)}` }, { status: 400 });
          }
          if (NEVER_ZR_WILAYAS.has(code)) {
            return NextResponse.json(
              { error: `ZR has no office and no rate in wilaya ${code}` },
              { status: 400 }
            );
          }
          if (!codes.includes(code)) codes.push(code);
        }
        wilayaValue = codes.sort().join(",");
      } else {
        return NextResponse.json({ error: "wilayas must be a list or \"*\"" }, { status: 400 });
      }
    }

    invalidateCarrierRouting();
    before = await describeRouting();

    // ORDER MATTERS, and it is the opposite each way.
    //
    // Turning ZR ON: write the wilaya list first, the flag second. The other
    // way round there is a window where the flag is on and the list is the
    // OLD one — which, if the old list was "*", is the entire country on ZR
    // for as long as the second write takes.
    //
    // Turning ZR OFF: write the flag first. Everything else can wait; what
    // matters is that no further order is routed to ZR from this moment.
    if (enabled) {
      if (wilayaValue !== null) await writeSetting(SETTING_ZR_WILAYAS, wilayaValue);
      await writeSetting(SETTING_ZR_ENABLED, "1");
    } else {
      await writeSetting(SETTING_ZR_ENABLED, "0");
      if (wilayaValue !== null) await writeSetting(SETTING_ZR_WILAYAS, wilayaValue);
    }

    // Say nothing we have not read back. The routing cache deliberately
    // keeps serving the last known-good state when the database wobbles —
    // and the write that pulls the brake is itself a database write, so the
    // moment the brake matters most is the moment it may not have landed.
    invalidateCarrierRouting();
    const after = await describeRouting();
    const confirmed =
      after.enabled === enabled &&
      (wilayaValue === null ||
        (wilayaValue === "*"
          ? after.wilayas === "all"
          : Array.isArray(after.wilayas) &&
            after.wilayas.join(",") === (wilayaValue === "" ? "" : wilayaValue)));

    // The settings table has no "who" column, so this log is the only record
    // of who moved the country's deliveries and when. console.error so it
    // survives into Netlify's function logs rather than being filtered out.
    console.error(
      "[carrier-switch] %s | before: enabled=%s scope=%s | after: enabled=%s scope=%s | confirmed=%s",
      new Date().toISOString(),
      before.enabled,
      before.scope,
      after.enabled,
      after.scope,
      confirmed
    );

    return NextResponse.json({
      // NOT "success". It is true only when we read our own change back.
      confirmed,
      ...after,
      pendingZr: await pendingZrCounts(),
      note: confirmed
        ? "Saved. New parcels follow this within about a minute; the website's own copy can take about ten, and a page already open may never update."
        : "The change was sent but could NOT be read back. Reload this panel and check before relying on it.",
    });
  } catch (error) {
    console.error("[carrier-switch] FAILED", { before, error });
    return NextResponse.json(
      { error: "The courier switch did not save. Nothing has been changed for certain — reload and check." },
      { status: 500 }
    );
  }
}

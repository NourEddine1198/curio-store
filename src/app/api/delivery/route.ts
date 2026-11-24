import { NextResponse } from "next/server";
import delivery from "@/data/delivery.json";
import ecotrackOffices from "@/data/ecotrack-offices.json";
import zrOffices from "@/data/zr-offices.json";
import { carrierForWilaya } from "@/lib/carrier/routing";
import { priceDelivery } from "@/lib/carrier/pricing";
import { labelOffices } from "@/lib/carrier/office-label";

// GET /api/delivery — public. Everything the checkout dropdowns need:
// wilayas, communes, prices, and the stop-desk offices.
//
// ─────────────────────────────────────────────────────────────
// WHY THIS IS NO LONGER A STATIC FILE
//
// We are moving from Ecotrack to ZR Express one batch of wilayas at a
// time, and the two couriers have almost different office networks —
// only 57 of our 92 Ecotrack office-communes have a ZR pickup point,
// and in Constantine, Bordj Bou Arreridj and In Salah the overlap is
// ZERO.
//
// So the office list cannot be hardcoded in the frontend: the moment a
// wilaya flips to ZR, every stop-desk order against the old list is a
// parcel nobody can create. This endpoint reads the live routing and
// serves whichever offices and prices actually apply to that wilaya
// right now, so switching a wilaya needs no frontend deploy.
//
// It costs no extra database load: carrierForWilaya() reads two
// settings rows behind a 60s in-process cache, and everything else is
// static JSON.
// ─────────────────────────────────────────────────────────────

export const dynamic = "force-dynamic";

type OfficeOut = {
  hubId: string | null;
  name: string;
  nameAr: string | null;
  commune: string | null;
  address: string | null;
  hours: string | null;
  phone: string[];
};

// What both screens actually print. See src/lib/carrier/office-label.ts for
// why the wording is decided here and not on either screen.
type OfficeLine = OfficeOut & { label: string };

const ZR = (zrOffices as { wilayas: Record<string, { offices: OfficeOut[] }> }).wilayas ?? {};
const ECO = (ecotrackOffices as { wilayas: Record<string, { offices: OfficeOut[] }> }).wilayas ?? {};

/** Same normalisation the address resolver uses, so the two agree on a name. */
const norm = (s: string) =>
  String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export async function GET() {
  const wilayas = await Promise.all(
    delivery.wilayas.map(async (w) => {
      const code = String(w.code).padStart(2, "0");
      const carrier = await carrierForWilaya(code);
      const onZr = carrier === "zrexpress";

      // Priced through the SAME function that charges the customer in
      // /api/orders. Two copies of this rule is how a shop quotes 500 and
      // takes 450.
      const fallback = { home: w.home, office: w.stopdesk };
      const home = (await priceDelivery(code, "HOME", fallback)).price;
      const stopdesk = (await priceDelivery(code, "OFFICE", fallback)).price;

      const offices = onZr ? (ZR[code]?.offices ?? []) : (ECO[code]?.offices ?? []);
      const sellable = stopdesk !== null;

      // ── The part your live pages actually read ──
      //
      // index.html, roubla/, dlala/ and pack/ each build their stop-desk
      // dropdown from `communes[].desk` — not from `offices`. So when a wilaya
      // moves to ZR, those flags MUST move with it, or the page keeps offering
      // Ecotrack's pickup communes for a courier that has none of them. In
      // Constantine, Bordj Bou Arreridj and In Salah the two networks share
      // not one commune.
      const openCommunes = new Set(
        sellable ? offices.map((o) => norm(o.commune ?? "")).filter(Boolean) : []
      );
      const communes = onZr
        ? w.communes.map((c) => ({ ...c, desk: openCommunes.has(norm(c.name)) }))
        : w.communes;

      return {
        ...w,
        home,
        // Null means this wilaya has no stop desk at all — ZR has no office
        // there (In Guezzam, El M'Ghair). The checkout must offer home only.
        stopdesk: stopdesk ?? null,
        carrier,
        communes,
        offices: sellable ? (labelOffices(offices) as OfficeLine[]) : ([] as OfficeLine[]),
      };
    })
  );

  return NextResponse.json(
    { ...delivery, wilayas, servedAt: new Date().toISOString() },
    {
      headers: {
        // Short, with a long grace period. The old 24-hour edge cache would
        // have kept serving the wrong courier's offices for a full day after
        // a wilaya was switched.
        "Cache-Control": "public, max-age=0, s-maxage=60, stale-while-revalidate=600",
      },
    }
  );
}

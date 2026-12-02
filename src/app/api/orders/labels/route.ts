import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { buildA5Page, fetchZrLabels, planLabels, ZR_LABEL_MAX } from "@/lib/carrier/zr-labels";

// ─── POST /api/orders/labels — print the ZR labels of the ticked orders ───
//
// Body: { orderNumbers: number[], layout?: "a4" | "a5" }   (one order from the
// pop-up, or a whole ticked batch from the orders table)
//
// Gives back ONE link to a page holding every label (ZR draws it: 4 per A4
// sheet). With layout "a5" it also returns that page re-laid-out as ONE label
// per A5 sheet, in `html`, for the thermal A5 printer. Orders that cannot have a ZR label (Ecotrack parcels, not shipped
// yet, a tracking number still being swapped in) come back in `skipped` with a
// plain reason, so nobody finds out at the printer that a box is missing.
//
// Read-only: it creates no parcel and changes no order.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
// Drawing 250 labels can take a while on ZR's side.
export const maxDuration = 30;

const ADMIN_KEY = process.env.ADMIN_KEY;

export async function POST(request: NextRequest) {
  if (!ADMIN_KEY || request.headers.get("x-admin-key") !== ADMIN_KEY) {
    return NextResponse.json({ error: "غير مصرح" }, { status: 401 });
  }

  try {
    const body = await request.json().catch(() => null);
    const nums: number[] = Array.isArray(body?.orderNumbers)
      ? Array.from(
          new Set(
            (body.orderNumbers as unknown[])
              .map((n) => parseInt(String(n), 10))
              .filter((n) => !isNaN(n))
          )
        )
      : [];

    if (!nums.length) return NextResponse.json({ error: "ما خترت حتى طلب" }, { status: 400 });
    if (nums.length > ZR_LABEL_MAX) {
      return NextResponse.json({ error: `ماكس ${ZR_LABEL_MAX} ملصق في المرة` }, { status: 400 });
    }

    const rows = await db.order.findMany({
      where: { orderNumber: { in: nums } },
      select: { orderNumber: true, carrier: true, trackingCode: true },
    });

    const plan = planLabels(nums, rows);
    if (!plan.wanted.length) {
      return NextResponse.json(
        { error: "ما كاين حتى طلب فيهم يتطبع ملصقو من ZR", skipped: plan.skipped },
        { status: 400 }
      );
    }

    const result = await fetchZrLabels(plan.wanted.map((w) => w.tracking));
    if (!result.ok) {
      console.error("POST /api/orders/labels — ZR:", result.error);
      return NextResponse.json(
        { error: "ZR ما عطاناش الملصقات: " + result.error, skipped: plan.skipped },
        { status: result.status }
      );
    }

    // A5: one label per sheet. We download ZR's page, re-lay it out and send the
    // whole page back for the browser to open (see zr-labels.ts).
    let html: string | undefined;
    if (body?.layout === "a5") {
      const page = await buildA5Page(result.fileUrl);
      if (!page.ok) {
        console.error("POST /api/orders/labels — A5:", page.error);
        return NextResponse.json(
          { error: "ما قدرناش نحضّرو ورقة A5: " + page.error, skipped: plan.skipped },
          { status: page.status }
        );
      }
      html = page.html;
    }

    // ZR names the tracking numbers it could not draw; say which ORDERS they are.
    const failedSet = new Set(result.failedTrackingNumbers);
    const failed = plan.wanted.filter((w) => failedSet.has(w.tracking)).map((w) => w.orderNumber);

    return NextResponse.json({
      success: true,
      fileUrl: result.fileUrl,
      html,
      labelled: plan.wanted.length - failed.length,
      skipped: plan.skipped,
      failed,
    });
  } catch (error) {
    console.error("POST /api/orders/labels error:", error);
    return NextResponse.json({ error: "صار مشكل في تحضير الملصقات" }, { status: 500 });
  }
}

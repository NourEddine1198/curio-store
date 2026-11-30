import { NextRequest, NextResponse } from "next/server";
import { runOrderDZSync } from "@/lib/orderdz-sync";

// POST /api/sync/orderdz — asks OrderDZ where each of its orders is and
// updates our status, stock and tracking (see src/lib/orderdz-sync.ts).
// Called twice an hour by the Netlify scheduled function, or by hand.
// Guarded by the same SYNC_SECRET as the courier tracking sync.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

const SYNC_SECRET = process.env.SYNC_SECRET;

export async function POST(request: NextRequest) {
  if (!SYNC_SECRET) {
    return NextResponse.json({ error: "SYNC_SECRET not set — sync disabled" }, { status: 401 });
  }
  if (request.headers.get("x-sync-secret") !== SYNC_SECRET) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const report = await runOrderDZSync();
    return NextResponse.json(report, { status: report.ok ? 200 : 502 });
  } catch (error) {
    console.error("POST /api/sync/orderdz error:", error);
    return NextResponse.json({ error: "orderdz sync failed" }, { status: 500 });
  }
}

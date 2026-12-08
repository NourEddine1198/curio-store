import { NextRequest, NextResponse } from "next/server";
import { sendQueuedUpdates } from "@/lib/whatsapp-notify";

// POST /api/sync/whatsapp — sends the queued WhatsApp delivery updates.
// Called by the whatsapp-send Netlify scheduled function a few minutes after
// each tracking sync, or manually. Same SYNC_SECRET guard as the other syncs.
// With WHATSAPP_NOTIFY unset/off it returns at once without touching the DB.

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
    const report = await sendQueuedUpdates();
    return NextResponse.json(report, { status: 200 });
  } catch (error) {
    console.error("POST /api/sync/whatsapp error:", error);
    return NextResponse.json({ error: "whatsapp send failed" }, { status: 500 });
  }
}

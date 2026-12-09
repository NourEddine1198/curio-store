import { NextRequest, NextResponse } from "next/server";
import { isAdmin } from "@/lib/wa-admin";
import { sendTemplateSamples } from "@/lib/whatsapp-notify";

// POST /api/inbox/samples — sends one of each of the five delivery updates to
// the TEST phone (WHATSAPP_TEST_PHONE), never to anyone else. The button on
// /inbox, for checking every message's words, driver line and map pin before
// customers get them. At most once every 10 minutes.
// ?office=1 sends the three office-number versions instead (once Meta has
// approved them), so they can be checked before WHATSAPP_OFFICE_PHONE_KINDS
// switches them on for customers.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  if (!isAdmin(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    const r = await sendTemplateSamples({ office: request.nextUrl.searchParams.get("office") === "1" });
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json({ ok: true, results: r.results });
  } catch (err) {
    console.error("POST /api/inbox/samples:", err);
    return NextResponse.json({ error: "could not send the samples" }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { isAdmin } from "@/lib/wa-admin";
import { fetchMedia } from "@/lib/whatsapp";

// GET /api/inbox/media/:mediaId — a photo / voice note / file in a thread
// (the customer's, or one we sent from the inbox), fetched from Meta with our
// token. Only media recorded in OUR inbox can be asked for. Meta keeps media
// for about 30 days; after that this says so.

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 25;

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!isAdmin(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const id = (await params).id;
  if (!/^\d{5,30}$/.test(id)) return NextResponse.json({ error: "bad media id" }, { status: 400 });
  try {
    const known = await db.waMessage.findFirst({ where: { mediaId: id }, select: { id: true } });
    if (!known) return NextResponse.json({ error: "unknown media" }, { status: 404 });

    const r = await fetchMedia(id);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    // A customer's file is never allowed to act as a web page on our address:
    // safe type only (fetchMedia), no type guessing, and sandboxed if opened.
    const viewable = /^(image|audio|video)\//.test(r.contentType);
    return new NextResponse(r.bytes, {
      status: 200,
      headers: {
        "Content-Type": r.contentType,
        "Cache-Control": "private, max-age=3600",
        "Content-Disposition": viewable ? "inline" : "attachment",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'; media-src 'self'",
      },
    });
  } catch (err) {
    console.error("GET /api/inbox/media/[id]:", err);
    return NextResponse.json({ error: "could not load the media" }, { status: 500 });
  }
}

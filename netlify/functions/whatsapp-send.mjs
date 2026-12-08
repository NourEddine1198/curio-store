// Netlify scheduled function — sends the queued WhatsApp delivery updates.
// It simply calls our own API route with the sync secret. If SYNC_SECRET
// isn't configured, it does nothing (safe no-op). With WHATSAPP_NOTIFY off
// (the default) the route returns at once without waking the database.
export default async () => {
  const secret = process.env.SYNC_SECRET;
  const base = process.env.URL || "https://stirring-marigold-3dd8e9.netlify.app";
  if (!secret) {
    console.log("whatsapp-send: SYNC_SECRET not set — skipping");
    return new Response("skipped", { status: 200 });
  }
  try {
    const res = await fetch(`${base}/api/sync/whatsapp`, {
      method: "POST",
      headers: { "x-sync-secret": secret },
    });
    const body = await res.text();
    console.log("whatsapp-send:", res.status, body.slice(0, 500));
    return new Response("ok", { status: 200 });
  } catch (e) {
    console.error("whatsapp-send failed:", e);
    return new Response("error", { status: 200 });
  }
};

export const config = {
  // Five minutes after each tracking sync (which runs at :14 and :44), so the
  // updates it queued go out in the same half hour, while the database is
  // still awake from the sync — no extra wake-up. Same hours as the sync:
  // 06:00-20:59 UTC = 07:00-21:59 Algiers. Nobody gets a WhatsApp at 3 am.
  schedule: "19,49 6-20 * * *",
};

// Netlify scheduled function — runs the OrderDZ status sync (the store asks
// OrderDZ where each of its orders is). It simply calls our own API route
// with the sync secret. If SYNC_SECRET isn't configured, it does nothing.
export default async () => {
  const secret = process.env.SYNC_SECRET;
  const base = process.env.URL || "https://stirring-marigold-3dd8e9.netlify.app";
  if (!secret) {
    console.log("orderdz-sync: SYNC_SECRET not set — skipping");
    return new Response("skipped", { status: 200 });
  }
  try {
    const res = await fetch(`${base}/api/sync/orderdz`, {
      method: "POST",
      headers: { "x-sync-secret": secret },
    });
    const body = await res.text();
    console.log("orderdz-sync:", res.status, body.slice(0, 500));
    return new Response("ok", { status: 200 });
  } catch (e) {
    console.error("orderdz-sync failed:", e);
    return new Response("error", { status: 200 });
  }
};

export const config = {
  // Twice an hour, 07:00-21:59 Algiers, two minutes AFTER the courier
  // tracking sync (14,44): the database is already awake, so this adds no
  // extra wake-ups to the Neon quota (the 31 Aug outage was too many wakes).
  // OrderDZ's agents call in the day; overnight nothing moves.
  schedule: "16,46 6-20 * * *",
};

import { db } from "@/lib/db";

// ─── Inbox threads — shared by the sender, the webhook and the inbox ───
// One WaConversation row per phone. Neon's HTTP driver has no transactions,
// so no upsert: read, then create or update; a create that loses a race to
// another request (P2002) falls back to the update.

export function previewOf(text: string | null | undefined): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
}

export function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string })?.code === "P2002";
}

/**
 * Record a message on its thread.
 *   quiet — an inbound event that is not a real message (a reaction): kept
 *           in the thread, but no unread badge, no new reply window, and the
 *           list order and preview stay as they are.
 * Times only move FORWARD: Meta does not promise delivery order, and a
 * message it re-delivers an hour late must not drag the thread (or the 24 h
 * reply window) back in time.
 */
export async function touchConversation(
  phone: string,
  opts: { name?: string | null; preview: string; direction: "in" | "out"; at?: Date; quiet?: boolean }
): Promise<void> {
  const at = opts.at ?? new Date();
  const counts = opts.direction === "in" && !opts.quiet;
  const name = opts.name ? opts.name.slice(0, 80) : null;

  const update = (cur: { lastMessageAt: Date; lastInboundAt: Date | null }) => ({
    ...(!opts.quiet && at >= cur.lastMessageAt
      ? { lastMessageAt: at, lastPreview: previewOf(opts.preview), lastDirection: opts.direction }
      : {}),
    ...(counts ? { unread: { increment: 1 } } : {}),
    ...(counts && (!cur.lastInboundAt || at > cur.lastInboundAt) ? { lastInboundAt: at } : {}),
    ...(name ? { name } : {}),
  });
  const read = () =>
    db.waConversation.findUnique({ where: { phone }, select: { lastMessageAt: true, lastInboundAt: true } });

  const existing = await read();
  if (existing) {
    const data = update(existing);
    if (Object.keys(data).length) await db.waConversation.update({ where: { phone }, data });
    return;
  }
  try {
    await db.waConversation.create({
      data: {
        phone,
        name,
        lastMessageAt: at,
        lastPreview: previewOf(opts.preview),
        lastDirection: opts.direction,
        lastInboundAt: counts ? at : null,
        unread: counts ? 1 : 0,
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const now = await read();
    if (now) {
      const data = update(now);
      if (Object.keys(data).length) await db.waConversation.update({ where: { phone }, data });
    }
  }
}

/** A small key/value stamp in SiteSetting (no upsert — see above). */
export async function readStamp(key: string): Promise<string | null> {
  const row = await db.siteSetting.findUnique({ where: { key } });
  return row?.value ?? null;
}

export async function writeStamp(key: string, value: string): Promise<void> {
  const row = await db.siteSetting.findUnique({ where: { key }, select: { key: true } });
  if (row) await db.siteSetting.update({ where: { key }, data: { value } });
  else {
    try {
      await db.siteSetting.create({ data: { key, value } });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      await db.siteSetting.update({ where: { key }, data: { value } });
    }
  }
}

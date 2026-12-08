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

export async function touchConversation(
  phone: string,
  opts: { name?: string | null; preview: string; direction: "in" | "out"; at?: Date }
): Promise<void> {
  const at = opts.at ?? new Date();
  const inbound = opts.direction === "in";
  const update = {
    lastMessageAt: at,
    lastPreview: previewOf(opts.preview),
    lastDirection: opts.direction,
    ...(inbound ? { lastInboundAt: at, unread: { increment: 1 } } : {}),
    ...(opts.name ? { name: opts.name.slice(0, 80) } : {}),
  };
  const existing = await db.waConversation.findUnique({ where: { phone }, select: { phone: true } });
  if (existing) {
    await db.waConversation.update({ where: { phone }, data: update });
    return;
  }
  try {
    await db.waConversation.create({
      data: {
        phone,
        name: opts.name ? opts.name.slice(0, 80) : null,
        lastMessageAt: at,
        lastPreview: previewOf(opts.preview),
        lastDirection: opts.direction,
        lastInboundAt: inbound ? at : null,
        unread: inbound ? 1 : 0,
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    await db.waConversation.update({ where: { phone }, data: update });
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

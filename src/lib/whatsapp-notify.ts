import { db } from "@/lib/db";
import zrOffices from "@/data/zr-offices.json";
import type { TrackingInfo } from "@/lib/carrier/types";
import { toInternationalDZ } from "@/lib/carrier/zr-client";
import { sendTelegram } from "@/lib/telegram";
import { cleanParam, sendTemplate, toWaPhone, waConfigured } from "@/lib/whatsapp";
import { isUniqueViolation, readStamp, touchConversation, writeStamp } from "@/lib/wa-store";

// ─────────────────────────────────────────────────────────────
// WHATSAPP DELIVERY UPDATES
//
// What the Railway tracker used to do, now inside the store, and now for ZR
// as well as Ecotrack. Two halves, on purpose:
//
//   1. QUEUE — the tracking sync calls queueDeliveryUpdate() the moment it
//      moves an order to a new status. That only writes a row ("queued").
//      It never talks to WhatsApp, so a slow or broken WhatsApp can never
//      hold up or break the status sync.
//   2. SEND  — sendQueuedUpdates() (its own scheduled job, a few minutes
//      after each sync) sends what is queued and records the outcome.
//
// The rails:
//   • WHATSAPP_NOTIFY = off (default) | test | on. "test" sends every
//     message to WHATSAPP_TEST_PHONE only — never to a customer.
//   • Only NEW status moves queue anything. Switching on sends nothing for
//     parcels that already moved: no backfill, no surprise blast.
//   • One message per order per kind (a unique key in the database), except
//     "out for delivery" and "problem", which may come once per day — a
//     second attempt tomorrow is real news, a second sync today is not.
//   • Latest only: a message that sat queued over 6 hours is dropped, never
//     sent late ("your parcel is with the driver" the next morning is wrong).
//   • Failures ping Telegram, at most every 6 hours.
// ─────────────────────────────────────────────────────────────

export type NotifyKind = "picked_up" | "out_for_delivery" | "ready_for_pickup" | "problem" | "delivered";
export const ALL_KINDS: NotifyKind[] = ["picked_up", "out_for_delivery", "ready_for_pickup", "problem", "delivered"];

// The approved templates, exactly as the old tracker sent them for months.
// out_for_delivery really is registered under "en" (its text is Darija).
export const TEMPLATES: Record<NotifyKind, { name: string; lang: string; body: string }> = {
  picked_up: {
    name: "delivery_picked_up",
    lang: "ar_MA",
    body: "السلام عليكم {{1}} 👋\nالكوموند تاعك ({{2}}) راهي وصلت لشركة التوصيل 🚚.\nغدوة ولا غير غدوة إن شاء الله تلحقلك لباب الدار 🏠. راح نبعتولك ميساج هنا غير توصل للولاية تاعك.\nشكراً على الثقة تاعك! ✨",
  },
  out_for_delivery: {
    name: "delivery_out_for_delivery",
    lang: "en",
    body: "السلام عليكم {{1}} 👋\nالكوموند تاعك {{2}} راهي عند الليفرور اليوم وراهو جاي في الطريق لعندك 🚚\nمن فضلك خلي تيليفونك قدامك، الليفرور راح يعيطلك باش يسلملك الأمانة تاعك.\n🚚 رقم الليفرور للتواصل: {{3}}\nبصحتك مسبقاً! ❤️",
  },
  ready_for_pickup: {
    name: "delivery_ready_for_pickup",
    lang: "ar_MA",
    body: "السلام عليكم {{1}} 👋\nالكوموند تاعك ({{2}}) راهي وصلت لمكتب شركة التوصيل وراهي تسنى فيك! 📦✅\nتقدر تروح تجيبها في أي وقت.\n📍 موقع المكتب على Google Maps:\n{{3}}\nيرجى استلامها في أقرب وقت. شكراً على ثقتك!",
  },
  problem: {
    name: "delivery_problem",
    lang: "ar_MA",
    body: "السلام عليكم {{1}} 👋\nالليفرور أعلمنا بلي كاين مشكل صغير في تسليم الطلبية تاعك ({{2}}).\nالسبب: {{3}} ⚠️\nيرجى التواصل معنا في أقرب وقت لتأكيد موعد التسليم، برك جاوبنا على هذا الميساج باش نريڤلو الحالة. 🤝 🙏\nشكراً على تفهمك! ✨",
  },
  delivered: {
    name: "delivery_completed",
    lang: "ar_MA",
    body: "السلام عليكم {{1}} 👋\nتم تسليم طلبيتك بنجاح: {{2}} 📦✅\nإن شاء الله تكون عجباتك ولقيتها كيما كنت متوقع! إذا عندك أي استفسار أو مشكل، رانا هنا باش نعاونوك. 😊\nبصحتك وبارك الله فيك! ✨",
  },
};

/** How a sent update reads in the inbox list (the full text is in the thread). */
const KIND_PREVIEW: Record<NotifyKind, string> = {
  picked_up: "picked up",
  out_for_delivery: "out for delivery",
  ready_for_pickup: "ready at the office",
  problem: "problem",
  delivered: "delivered",
};

/** Kinds that may be sent again on a later day (a new attempt is new news). */
const DAILY_KINDS = new Set<NotifyKind>(["out_for_delivery", "problem"]);

const STALE_MS = 6 * 3600_000;
const MAX_ATTEMPTS = 3;
const TEST_DAILY_CAP = 15;
const SHIPPED_MAX_AGE_MS = 30 * 86400_000;
const ALERT_EVERY_MS = 6 * 3600_000;

// ─── Config ─────────────────────────────────────────────────
export type NotifyMode = "off" | "test" | "on";

export function notifyMode(): NotifyMode {
  const v = (process.env.WHATSAPP_NOTIFY || "").trim().toLowerCase();
  return v === "on" ? "on" : v === "test" ? "test" : "off";
}

/** WHATSAPP_NOTIFY_KINDS="problem,out_for_delivery,ready_for_pickup" narrows the set. Empty = all five. */
export function enabledKinds(): Set<NotifyKind> {
  const raw = (process.env.WHATSAPP_NOTIFY_KINDS || "").trim();
  if (!raw) return new Set(ALL_KINDS);
  return new Set(
    raw.split(",").map((s) => s.trim()).filter((s): s is NotifyKind => (ALL_KINDS as string[]).includes(s))
  );
}

export function testPhone(): string | null {
  return toWaPhone(process.env.WHATSAPP_TEST_PHONE);
}

// ─── What a status move means for the customer ──────────────
function norm(s: string | null | undefined): string {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * The courier's failure words → a short Darija reason for {{3}} of
 * delivery_problem («السبب: …»). Never blames the customer.
 * null = send nothing: they cancelled, refused, or the number is wrong
 * (a message to a wrong number reaches the wrong person).
 */
export function problemReason(info: Pick<TrackingInfo, "rawSituation" | "attempts" | "status">): string | null {
  const last = info.attempts?.length ? info.attempts[info.attempts.length - 1]?.text : "";
  const s = `${norm(info.rawSituation)} ${norm(last)}`;
  if (/annul|faux_num|mauvais_num|refus/.test(s)) return null;
  if (/repond|reponse|repondeur|no_answer/.test(s)) return "الليفرور عيّطلك وما لحقش يحكمك";
  if (/injoignable|eteint|ferme|hors_service|joignable/.test(s)) return "التيليفون تاعك كان مطفي ولا ما يدخلش";
  if (/commune/.test(s)) return "كاين غلطة في البلدية تاع الكوموند";
  if (/adresse|introuvable/.test(s)) return "الليفرور ما لقاش العنوان";
  return "مشكل في التوصيل";
}

export function kindForMove(mapped: string, info: Pick<TrackingInfo, "carrier" | "atDestinationOffice">): NotifyKind | null {
  switch (mapped) {
    case "IN_TRANSIT":
      return "picked_up";
    case "OUT_FOR_DELIVERY":
      return "out_for_delivery";
    case "AT_STOPDESK":
      // ZR says confirme_au_bureau at the ORIGIN office in Algiers too. Only
      // the office the customer collects from is worth a message.
      if (info.carrier === "zrexpress" && info.atDestinationOffice !== true) return null;
      return "ready_for_pickup";
    case "DELIVERY_FAILED":
      return "problem";
    case "DELIVERED":
      return "delivered";
    default:
      return null;
  }
}

// ─── Building the words ─────────────────────────────────────
type OfficeRow = { hubId: string; name?: string; nameAr?: string; coordinates?: { lat?: number; lng?: number } };
let officeIndex: Map<string, OfficeRow> | null = null;
function officeByHub(hubId: string | null | undefined): OfficeRow | null {
  if (!hubId) return null;
  if (!officeIndex) {
    officeIndex = new Map();
    const wilayas = (zrOffices as unknown as { wilayas: Record<string, { offices?: OfficeRow[] }> }).wilayas;
    for (const w of Object.values(wilayas)) for (const o of w.offices ?? []) officeIndex.set(o.hubId, o);
  }
  return officeIndex.get(hubId) ?? null;
}

export function mapLinkFor(hubId: string | null | undefined, fallback: { officeName?: string | null; officeCommune?: string | null; wilayaName?: string | null }): string {
  const o = officeByHub(hubId);
  const lat = o?.coordinates?.lat;
  const lng = o?.coordinates?.lng;
  if (typeof lat === "number" && typeof lng === "number") return `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
  // No GPS (every Ecotrack office): a Maps search for the office still lands close.
  const q = [o?.name || fallback.officeName, fallback.officeCommune, fallback.wilayaName].filter(Boolean).join(" ");
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q || "bureau livraison")}`;
}

export function productText(items: { quantity: number; product: { name: string } }[]): string {
  const parts = items
    .filter((i) => i.product?.name)
    .map((i) => (i.quantity > 1 ? `${i.product.name} ×${i.quantity}` : i.product.name));
  return parts.length ? parts.join(" و ") : "Curio";
}

export function driverPhoneText(raw: string | null | undefined): string {
  const intl = toInternationalDZ(raw);
  return intl ? `0${intl.slice(4)}` : "هو اللي راح يعيطلك";
}

export function renderTemplate(kind: NotifyKind, params: string[]): string {
  return TEMPLATES[kind].body.replace(/\{\{(\d)\}\}/g, (_, n) => params[Number(n) - 1] ?? "");
}

/** Algiers calendar day (UTC+1, no DST) — the unit for "once per day". */
function algiersDay(d = new Date()): string {
  return new Date(d.getTime() + 3600_000).toISOString().slice(0, 10);
}

// ─── 1. QUEUE ───────────────────────────────────────────────
export type QueueOutcome = "queued" | "off" | "not-a-message" | "kind-disabled" | "too-old" | "no-reason" | "duplicate" | "no-phone" | "no-test-phone" | "test-cap";

/**
 * Called by the tracking sync right after it records a status move.
 * Writes at most one row. Never throws (the caller also wraps it).
 */
export async function queueDeliveryUpdate(
  o: { id: string; shippedAt: Date | null },
  mapped: string,
  info: TrackingInfo
): Promise<QueueOutcome> {
  const mode = notifyMode();
  if (mode === "off") return "off";
  const kind = kindForMove(mapped, info);
  if (!kind) return "not-a-message";
  if (!enabledKinds().has(kind)) return "kind-disabled";
  // Cheap check first; the order's own createdAt is checked after the read below.
  if (o.shippedAt && Date.now() - o.shippedAt.getTime() > SHIPPED_MAX_AGE_MS) return "too-old";

  let third: string | null = null;
  if (kind === "problem") {
    third = problemReason(info);
    if (!third) return "no-reason";
  }

  const order = await db.order.findUnique({
    where: { id: o.id },
    select: {
      orderNumber: true, customerName: true, customerPhone: true, createdAt: true,
      officeHubId: true, officeName: true, officeCommune: true, wilayaName: true,
      items: { select: { quantity: true, product: { select: { name: true } } } },
    },
  });
  if (!order) return "not-a-message";
  // An order the courier picks up without a ship date (an OrderDZ hand-over)
  // is aged by when it was placed: a tracking code that turns up months late
  // must not send "delivered" for a box that arrived long ago.
  if (!o.shippedAt && Date.now() - order.createdAt.getTime() > SHIPPED_MAX_AGE_MS) return "too-old";

  const testMode = mode === "test";
  const day = algiersDay();
  const notifyKey = `${testMode ? "test:" : ""}${o.id}:${kind}${DAILY_KINDS.has(kind) ? `:${day}` : ""}`;

  // The courier's copy of the number wins: the agent fixes it there on the
  // confirmation call, and that is the number the driver is ringing.
  const customer = toWaPhone(info.customerPhone) ?? toWaPhone(order.customerPhone);
  let dest = customer;
  // Test mode re-addresses to the test phone, but only what would really be
  // sent: a customer with no mobile is skipped in test exactly as in real life.
  if (testMode && customer) {
    dest = testPhone();
    if (!dest) return "no-test-phone";
    const todayStart = new Date(`${day}T00:00:00+01:00`);
    const sentToday = await db.waMessage.count({
      where: { notifyKey: { startsWith: "test:" }, createdAt: { gte: todayStart } },
    });
    if (sentToday >= TEST_DAILY_CAP) return "test-cap";
  }

  if (kind === "out_for_delivery") third = driverPhoneText(info.driverPhone);
  if (kind === "ready_for_pickup") third = mapLinkFor(info.destinationHubId ?? order.officeHubId, order);

  const params = [cleanParam(order.customerName, 60), cleanParam(productText(order.items), 120)];
  if (third) params.push(cleanParam(third, 200));
  const t = TEMPLATES[kind];

  try {
    await db.waMessage.create({
      data: {
        phone: dest ?? "-",
        direction: "out",
        type: "template",
        body: renderTemplate(kind, params),
        templateName: t.name,
        payload: { kind, lang: t.lang, params, orderNumber: order.orderNumber, test: testMode },
        orderId: o.id,
        notifyKey,
        sentBy: "system",
        // No WhatsApp-able number: recorded (the inbox status shows how many)
        // but never sent.
        status: dest ? "queued" : "skipped",
        error: dest ? null : "no mobile number on the order or the parcel",
      },
    });
  } catch (err) {
    if (isUniqueViolation(err)) return "duplicate";
    throw err;
  }
  return dest ? "queued" : "no-phone";
}

// ─── 2. SEND ────────────────────────────────────────────────
export interface SendReport {
  ok: boolean;
  mode: NotifyMode;
  picked: number;
  sent: number;
  failed: number;
  retrying: number;
  skipped: number;
  errors: string[];
  ranAt: string;
}

async function alertOnce(key: string, text: string): Promise<void> {
  try {
    const last = await readStamp(key);
    if (last && Date.now() - new Date(last).getTime() < ALERT_EVERY_MS) return;
    if (await sendTelegram(text)) await writeStamp(key, new Date().toISOString());
  } catch (err) {
    console.error("whatsapp alert failed:", err);
  }
}

export async function sendQueuedUpdates(budgetMs = 40_000): Promise<SendReport> {
  const started = Date.now();
  const mode = notifyMode();
  const report: SendReport = { ok: true, mode, picked: 0, sent: 0, failed: 0, retrying: 0, skipped: 0, errors: [], ranAt: new Date().toISOString() };

  // Off = not even a database read: the job wakes nothing.
  if (mode === "off") return report;
  if (!waConfigured()) {
    report.ok = false;
    report.errors.push("WHATSAPP_NOTIFY is on but the WhatsApp keys are missing");
    await alertOnce("waAlertConfigAt", `⚠️ WhatsApp updates are switched ${mode.toUpperCase()} but the WhatsApp keys are missing on Netlify — nothing is being sent.`);
    return report;
  }

  // A row left in "sending" means a run died between sending and writing
  // down the result. It MAY have reached the customer, so it is never sent
  // again: marked failed with an honest "unknown" instead. A duplicate
  // message is the one mistake we never risk.
  try {
    const stuck = await db.waMessage.findMany({
      where: { status: "sending", claimedAt: { lt: new Date(Date.now() - 10 * 60_000) } },
      select: { id: true },
      take: 50,
    });
    for (const r of stuck) {
      await db.waMessage.update({ where: { id: r.id }, data: { status: "failed", error: "outcome unknown: the run stopped mid-send (not retried, to avoid a duplicate)" } });
      report.failed += 1;
      if (report.errors.length < 5) report.errors.push("a send stopped midway (outcome unknown)");
    }
  } catch (err) {
    console.error("whatsapp: sweeping stuck sends failed:", err);
  }

  const rows = await db.waMessage.findMany({
    where: { status: "queued", direction: "out" },
    orderBy: { createdAt: "asc" },
    take: 60,
    select: { id: true, phone: true, templateName: true, payload: true, body: true, attempts: true, createdAt: true },
  });
  report.picked = rows.length;

  const tPhone = testPhone();
  let cursor = 0;

  async function handle(r: (typeof rows)[number]) {
    const p = (r.payload ?? {}) as { lang?: string; params?: string[]; kind?: NotifyKind };

    if (Date.now() - r.createdAt.getTime() > STALE_MS) {
      await db.waMessage.update({ where: { id: r.id }, data: { status: "skipped", error: "too old to send (over 6 h in the queue)" } });
      report.skipped += 1;
      return;
    }
    // Belt and braces for test mode: whatever is in the queue, only the
    // test phone may receive anything.
    if (mode === "test" && r.phone !== tPhone) {
      await db.waMessage.update({ where: { id: r.id }, data: { status: "skipped", error: "test mode: not the test phone" } });
      report.skipped += 1;
      return;
    }
    if (!r.templateName || !p.lang) {
      await db.waMessage.update({ where: { id: r.id }, data: { status: "failed", error: "row has no template" } });
      report.failed += 1;
      return;
    }

    // CLAIM: one UPDATE … WHERE id AND status='queued'. If another run (or a
    // manual call) got here first, this finds nothing and we step aside.
    try {
      await db.waMessage.update({ where: { id: r.id, status: "queued" }, data: { status: "sending", attempts: { increment: 1 }, claimedAt: new Date() } });
    } catch (err) {
      if ((err as { code?: string })?.code === "P2025") return; // someone else has it
      throw err;
    }
    const attempts = r.attempts + 1;

    const res = await sendTemplate(r.phone, r.templateName, p.lang, p.params ?? []);

    // From here the message has (or has not) gone out. Writing that down may
    // fail; if it does the row stays "sending" and is never re-sent.
    try {
      if (res.ok) {
        await db.waMessage.update({ where: { id: r.id }, data: { status: "sent", waMessageId: res.waMessageId, error: null } });
        report.sent += 1;
        const name = p.params?.[0] && p.params[0] !== "-" ? p.params[0] : null;
        const label = p.kind ? KIND_PREVIEW[p.kind] : r.templateName;
        await touchConversation(r.phone, { name: mode === "test" ? "TEST" : name, preview: `[Delivery update: ${label}]`, direction: "out" });
      } else if (res.retryable && attempts < MAX_ATTEMPTS) {
        // Meta said "not now" (or did not answer): back in the queue for the next run.
        await db.waMessage.update({ where: { id: r.id }, data: { status: "queued", error: res.error } });
        report.retrying += 1;
        if (report.errors.length < 5) report.errors.push(res.error);
      } else {
        await db.waMessage.update({ where: { id: r.id }, data: { status: "failed", error: res.error } });
        report.failed += 1;
        if (report.errors.length < 5) report.errors.push(res.error);
      }
    } catch (err) {
      console.error("whatsapp: recording a send result failed (row stays 'sending', never re-sent):", err);
    }
  }

  async function worker() {
    while (cursor < rows.length && Date.now() - started < budgetMs) {
      const r = rows[cursor++];
      try {
        await handle(r);
      } catch (err) {
        // One bad row must not stop the others.
        report.ok = false;
        if (report.errors.length < 5) report.errors.push(`row error: ${String((err as Error)?.message || err).slice(0, 160)}`);
        console.error("whatsapp: row failed:", err);
      }
    }
  }

  await Promise.all([worker(), worker(), worker(), worker()]);

  if (report.failed > 0) {
    report.ok = false;
    await alertOnce(
      "waAlertSendAt",
      `⚠️ WhatsApp delivery updates: ${report.failed} failed, ${report.sent} sent this run.\nFirst error: ${report.errors[0] ?? "?"}\nOpen /inbox to see them.`
    );
  }
  return report;
}

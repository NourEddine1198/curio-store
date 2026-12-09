import { db } from "@/lib/db";
import { SHIP_RANK } from "@/lib/order-status";
import zrOffices from "@/data/zr-offices.json";
import zrOfficePhones from "@/data/zr-office-phones.json";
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
//   • Latest only: "out for delivery" that sat queued over 6 hours is dropped
//     ("your parcel is with the driver" the next morning is wrong). The
//     others may wait out the night (moves seen late in the evening go out
//     at the first morning run), but never more than 16 hours.
//   • Forward only: a parcel that moves BACK (office → road again) sends
//     nothing once the customer heard of a later step. And an update only
//     goes if, at send time, the parcel is STILL where the message says:
//     no "picked up" the morning after "out for delivery", no "waiting at
//     the office" for a parcel that has left it.
//   • A cancel or a wrong number anywhere in the parcel's story = nothing,
//     whatever the update (it would reach someone who said no, or a stranger).
//   • A send whose outcome is unknown (timeout) is never re-sent: it is
//     marked "unknown". A duplicate message is the one mistake we never risk.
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

// The same three updates, with the phone number of the ZR office that
// delivers the parcel (ZR never gives us the driver's). Used ONLY when the
// parcel's office has a checked number (src/data/zr-office-phones.json,
// use=true) AND the kind is listed in WHATSAPP_OFFICE_PHONE_KINDS. Every other
// parcel gets the template above, word for word as before. Meta must approve
// these three before the switch is set: until then, a send would fail.
// The number is never called the driver's: «رقم الليفرور» stays with a real
// driver number only.
export type OfficeKind = "out_for_delivery" | "ready_for_pickup" | "problem";
export const OFFICE_KINDS: OfficeKind[] = ["out_for_delivery", "ready_for_pickup", "problem"];
export const OFFICE_TEMPLATES: Record<OfficeKind, { name: string; lang: string; body: string }> = {
  // {{3}} = the office's number
  out_for_delivery: {
    name: "delivery_out_for_delivery_office",
    // English, like delivery_out_for_delivery: Meta's check said the Arabic
    // (MAR) version would be refused as "utility" (9 Dec), the English one passed.
    lang: "en",
    body: "السلام عليكم {{1}} 👋\nالكوموند تاعك {{2}} راهي عند الليفرور اليوم وراهو جاي في الطريق لعندك 🚚\nمن فضلك خلي تيليفونك قدامك، الليفرور راح يعيطلك باش يسلملك الأمانة تاعك.\n☎️ عندك سؤال على التوصيل؟ عيط لمكتب ZR Express تاع منطقتك: {{3}}\nبصحتك مسبقاً! ❤️",
  },
  // {{3}} = map link (as today), {{4}} = the office's number
  ready_for_pickup: {
    name: "delivery_ready_for_pickup_office",
    lang: "ar_MA",
    body: "السلام عليكم {{1}} 👋\nالكوموند تاعك ({{2}}) راهي وصلت لمكتب ZR Express وراهي تستنى فيك! 📦✅\nتقدر تروح تجيبها وقتاش ما حبيت.\n📍 موقع المكتب على Google Maps:\n{{3}}\n☎️ رقم المكتب: {{4}}\nروح جيبها في أقرب وقت. شكراً على ثقتك! ✨",
  },
  // {{3}} = the reason (as today), {{4}} = the office's number
  problem: {
    name: "delivery_problem_office",
    lang: "ar_MA",
    body: "السلام عليكم {{1}} 👋\nالليفرور قالنا بلي كاين مشكل صغير في تسليم الطلبية تاعك ({{2}}).\nالسبب: {{3}} ⚠️\nجاوبنا على هذا الميساج باش نريڤلو الحالة مع بعض 🤝\nولا عيط ديريكت لمكتب ZR Express لي يوصل لمنطقتك: {{4}}\nشكراً على تفهمك! ✨",
  },
};

function isOfficeKind(kind: NotifyKind): kind is OfficeKind {
  return (OFFICE_KINDS as string[]).includes(kind);
}

/** Every template name an update of this kind may go out under. */
function templateNamesFor(kind: NotifyKind): string[] {
  return isOfficeKind(kind) ? [TEMPLATES[kind].name, OFFICE_TEMPLATES[kind].name] : [TEMPLATES[kind].name];
}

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

/** How long a queued update may wait before it is no longer worth sending. */
const STALE_MS: Record<NotifyKind, number> = {
  out_for_delivery: 6 * 3600_000, // same-day news only
  problem: 14 * 3600_000, // an evening failure is still worth a call-back the next morning
  picked_up: 16 * 3600_000,
  ready_for_pickup: 16 * 3600_000,
  delivered: 16 * 3600_000,
};
const STALE_FALLBACK_MS = 6 * 3600_000;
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

/**
 * WHATSAPP_OFFICE_PHONE_KINDS="out_for_delivery,ready_for_pickup,problem"
 * switches the office-number versions on, kind by kind. Empty (the default)
 * = off: every message stays exactly as before.
 */
export function officePhoneKinds(): Set<OfficeKind> {
  const raw = (process.env.WHATSAPP_OFFICE_PHONE_KINDS || "").trim();
  if (!raw) return new Set();
  return new Set(
    raw.split(",").map((s) => s.trim()).filter((s): s is OfficeKind => (OFFICE_KINDS as string[]).includes(s))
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

// Any of these anywhere in the parcel's story = send nothing: the customer
// cancelled or refused, or the number is wrong (a message to a wrong number
// reaches a stranger, with our customer's name and order in it). Never
// "errone" alone: «adresse erronée» is a normal failure with a reason.
const NO_MESSAGE_WORDS =
  /ann?ul|refus|ne_veut|veut_pas|pas_interess|retour_demand|demande_retour|faux|mauvais_(?:num|tel)|wrong_num|erreur_d\w*_(?:num|tel)|num\w*_(?:erron|incorrect|invalid|inexist)|(?:^|[\s_])(?:tel|telephone|n|no)_(?:erron|incorrect|invalid)|n_existe|pas_attribu|non_attribu|non_valid|inexistant/;

/**
 * The parcel's story says "send nothing": its state, situation and attempts,
 * plus the courier notes saved on the order (ZR keeps only its LATEST
 * situation; an earlier «Faux numéro» lives on in those notes).
 */
function saysNoMessage(info: Pick<TrackingInfo, "rawSituation" | "attempts" | "status">, notes: (string | null)[] = []): boolean {
  const story = [info.rawSituation, info.status, ...(info.attempts ?? []).map((a) => a?.text), ...notes].map(norm).join(" ");
  return NO_MESSAGE_WORDS.test(story);
}

/**
 * The courier's failure words → a short Darija reason for {{3}} of
 * delivery_problem («السبب: …»). Never blames the customer.
 * null = send nothing. Only the four reasons below send anything: a courier
 * word we don't recognise could hide a cancel or a wrong number, and a vague
 * "problem" message helps nobody.
 */
export function problemReason(info: Pick<TrackingInfo, "rawSituation" | "attempts" | "status">): string | null {
  if (saysNoMessage(info)) return null;
  // The reason itself is read from the LATEST word only.
  const last = info.attempts?.length ? info.attempts[info.attempts.length - 1]?.text : "";
  const s = `${norm(info.rawSituation)} ${norm(last)}`;
  if (/repond|reponse|repondeur|decroche|no_answer/.test(s)) return "الليفرور عيّطلك وما لحقش يحكمك";
  if (/injoignable|eteint|ferme|hors_service|joignable/.test(s)) return "التيليفون تاعك كان مطفي ولا ما يدخلش";
  if (/commune/.test(s)) return "كاين غلطة في البلدية تاع الكوموند";
  if (/adresse|introuvable/.test(s)) return "الليفرور ما لقاش العنوان";
  return null;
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

// ─── The office's phone number ──────────────────────────────
type OfficePhoneRow = { hubId: string; wilaya: string | null; phone: string | null; use: boolean };
let officePhoneIndex: Map<string, { phone: string; wilaya: string }> | null = null;

/**
 * The checked phone number of a ZR office, as "0XXXXXXXXX". null = we have no
 * number we are sure of (unknown office, a number only ZR's list gives, or one
 * the office's public listing contradicts), or the office is not in the
 * customer's wilaya (a parcel ZR still shows at a sorting centre elsewhere
 * would hand a Médéa customer a Blida number). A missed number is fine; a
 * wrong person is not.
 */
export function officePhoneFor(hubId: string | null | undefined, customerWilaya: string | null | undefined): string | null {
  if (!hubId || !customerWilaya) return null;
  if (!officePhoneIndex) {
    officePhoneIndex = new Map();
    for (const o of (zrOfficePhones as unknown as { offices: OfficePhoneRow[] }).offices) {
      if (!o.use || !o.phone || !o.wilaya) continue;
      const intl = toInternationalDZ(o.phone);
      if (intl) officePhoneIndex.set(o.hubId, { phone: `0${intl.slice(4)}`, wilaya: o.wilaya.padStart(2, "0") });
    }
  }
  const hit = officePhoneIndex.get(hubId);
  return hit && hit.wilaya === String(customerWilaya).trim().padStart(2, "0") ? hit.phone : null;
}

/**
 * The ZR office a customer should call about this update.
 *  - out for delivery (home): the office the parcel is in now: its driver carries it.
 *  - ready at the office: the office it waits in (the one the map pin shows).
 *  - problem: home = the office that tried to deliver; office order = the office it waits in.
 * Proven on our parcels (9 Dec 2026): every attempt, retries included, left
 * from the office ZR reports the parcel in, and that office delivered it.
 */
export function officeHubFor(
  kind: NotifyKind,
  info: Pick<TrackingInfo, "carrier" | "currentHubId" | "destinationHubId">,
  officeHubId: string | null | undefined,
  atOffice: boolean
): string | null {
  if (info.carrier !== "zrexpress") return null;
  const waitsIn = info.destinationHubId ?? officeHubId ?? null;
  if (kind === "ready_for_pickup") return waitsIn;
  if (kind === "out_for_delivery") return atOffice ? null : info.currentHubId ?? null;
  if (kind === "problem") return atOffice ? waitsIn : info.currentHubId ?? null;
  return null;
}

function fill(body: string, params: string[]): string {
  return body.replace(/\{\{(\d)\}\}/g, (_, n) => params[Number(n) - 1] ?? "");
}

export function renderTemplate(kind: NotifyKind, params: string[]): string {
  return fill(TEMPLATES[kind].body, params);
}

export function renderOfficeTemplate(kind: OfficeKind, params: string[]): string {
  return fill(OFFICE_TEMPLATES[kind].body, params);
}

/** Algiers calendar day (UTC+1, no DST) — the unit for "once per day". */
function algiersDay(d = new Date()): string {
  return new Date(d.getTime() + 3600_000).toISOString().slice(0, 10);
}

// ─── 1. QUEUE ───────────────────────────────────────────────
export type QueueOutcome =
  | "queued" | "off" | "not-a-message" | "kind-disabled" | "too-old" | "no-reason" | "duplicate"
  | "no-phone" | "no-test-phone" | "test-cap" | "moved-back" | "office-order" | "no-contact";

/** The status each update announces. At send time the order must still be in it. */
const KIND_STATUS: Record<NotifyKind, string> = {
  picked_up: "IN_TRANSIT",
  out_for_delivery: "OUT_FOR_DELIVERY",
  ready_for_pickup: "AT_STOPDESK",
  problem: "DELIVERY_FAILED",
  delivered: "DELIVERED",
};

/** Statuses that mean the customer has heard (or will) of a step past "picked up". */
const PAST_PICKUP = ["OUT_FOR_DELIVERY", "DELIVERY_FAILED", "DELIVERED"];

/**
 * Called by the tracking sync right after it records a status move.
 * Writes at most one row. Never throws (the caller also wraps it).
 */
export async function queueDeliveryUpdate(
  o: { id: string; shippedAt: Date | null; status: string },
  mapped: string,
  info: TrackingInfo
): Promise<QueueOutcome> {
  const mode = notifyMode();
  if (mode === "off") return "off";
  const kind = kindForMove(mapped, info);
  if (!kind) return "not-a-message";
  if (!enabledKinds().has(kind)) return "kind-disabled";
  // Forward only, as the customer sees it. The sync lets a ZR parcel go back
  // on the road (office → in transit, `o.status` is the status BEFORE this
  // move). Leaving the SENDING office is real news ("picked up"); after the
  // driver had it, or after any later update, it would be wrong.
  if ((SHIP_RANK[mapped] ?? 0) < (SHIP_RANK[o.status] ?? 0)) {
    if (o.status !== "AT_STOPDESK") return "moved-back";
    const [laterStep, laterUpdate] = await Promise.all([
      db.orderEvent.findFirst({ where: { orderId: o.id, kind: "status", status: { in: PAST_PICKUP } }, select: { id: true } }),
      db.waMessage.findFirst({ where: { orderId: o.id, sentBy: "system", templateName: { notIn: templateNamesFor(kind) } }, select: { id: true } }),
    ]);
    if (laterStep || laterUpdate) return "moved-back";
  }
  // ZR's money ladder is livré → encaissé → recouvert. «recouvert» (ZR has
  // paid us) seen FIRST means we missed the delivery by days: "delivered"
  // now is stale. (Encaissé first is common, 23 of 53 on 8 Dec: still sent.)
  if (kind === "delivered" && info.carrier === "zrexpress" && norm(info.rawState) === "recouvert") return "too-old";
  // Cheap check first; the order's own createdAt is checked after the read below.
  if (o.shippedAt && Date.now() - o.shippedAt.getTime() > SHIPPED_MAX_AGE_MS) return "too-old";

  let third: string | null = null;
  if (kind === "problem") {
    third = problemReason(info);
    if (!third) return "no-reason";
  }

  const [order, courierNotes] = await Promise.all([
    db.order.findUnique({
      where: { id: o.id },
      select: {
        orderNumber: true, customerName: true, customerPhone: true, createdAt: true, deliveryType: true,
        officeHubId: true, officeName: true, officeCommune: true, wilayaName: true, wilayaCode: true,
        items: { select: { quantity: true, product: { select: { name: true } } } },
      },
    }),
    db.orderEvent.findMany({ where: { orderId: o.id, kind: "courier" }, select: { note: true }, take: 50 }),
  ]);
  if (!order) return "not-a-message";
  // Whatever the update: a cancel or a wrong number in the story = nothing.
  // A ZR situation the status mapper doesn't know (say «N° erroné») even
  // leaves the parcel "out for delivery".
  if (saysNoMessage(info, courierNotes.map((n) => n.note))) return "no-contact";
  // "The driver is on his way to you" is wrong for a customer collecting
  // from an office. The courier's own home/office flag wins over ours (an
  // agent can switch it on the confirmation call).
  const atOffice = info.stopDesk ?? order.deliveryType === "OFFICE";
  if (kind === "out_for_delivery" && atOffice) return "office-order";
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
  let t = TEMPLATES[kind];
  let body = renderTemplate(kind, params);

  // The office-number version: only when it is switched on for this kind AND
  // the parcel's office has a number we are sure of. Anything else = the
  // template above, unchanged. A real driver number (ZR has never sent one)
  // keeps the driver template, which is what «رقم الليفرور» promises.
  let officeHub: string | null = null;
  if (isOfficeKind(kind) && officePhoneKinds().has(kind)) {
    const hub = officeHubFor(kind, info, order.officeHubId, atOffice);
    const phone = officePhoneFor(hub, order.wilayaCode);
    const realDriver = kind === "out_for_delivery" && !!toInternationalDZ(info.driverPhone);
    if (phone && !realDriver) {
      if (kind === "out_for_delivery") params[2] = cleanParam(phone, 20); // {{3}} = the office's number
      else params.push(cleanParam(phone, 20)); // {{4}} = the office's number
      t = OFFICE_TEMPLATES[kind];
      body = renderOfficeTemplate(kind, params);
      officeHub = hub;
    }
  }

  try {
    await db.waMessage.create({
      data: {
        phone: dest ?? "-",
        direction: "out",
        type: "template",
        body,
        templateName: t.name,
        payload: { kind, lang: t.lang, params, orderNumber: order.orderNumber, test: testMode, ...(officeHub ? { officeHub } : {}) },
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
  /** may or may not have reached the customer; never re-sent */
  unknown: number;
  retrying: number;
  skipped: number;
  errors: string[];
  ranAt: string;
}

/** Telegram ping, at most once per ALERT_EVERY_MS per key. Never throws. */
export async function alertOnce(key: string, text: string): Promise<void> {
  try {
    const last = await readStamp(key);
    if (last && Date.now() - new Date(last).getTime() < ALERT_EVERY_MS) return;
    // Short: this runs at the very end of a job with a time ceiling.
    if (await sendTelegram(text, 3000)) await writeStamp(key, new Date().toISOString());
  } catch (err) {
    console.error("whatsapp alert failed:", err);
  }
}

export async function sendQueuedUpdates(budgetMs = 25_000): Promise<SendReport> {
  const started = Date.now();
  const mode = notifyMode();
  const report: SendReport = { ok: true, mode, picked: 0, sent: 0, failed: 0, unknown: 0, retrying: 0, skipped: 0, errors: [], ranAt: new Date().toISOString() };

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
  // again: marked "unknown" instead. A duplicate message is the one mistake
  // we never risk. (Only this job's own rows: inbox replies are the inbox's.)
  try {
    const stuck = await db.waMessage.findMany({
      where: { status: "sending", sentBy: "system", claimedAt: { lt: new Date(Date.now() - 10 * 60_000) } },
      select: { id: true },
      take: 50,
    });
    for (const r of stuck) {
      if (await moveRow(r.id, "sending", { status: "unknown", error: "outcome unknown: the run stopped mid-send (not retried, to avoid a duplicate)" })) {
        report.unknown += 1;
        if (report.errors.length < 5) report.errors.push("a send stopped midway (outcome unknown)");
      }
    }
  } catch (err) {
    console.error("whatsapp: sweeping stuck sends failed:", err);
  }

  const rows = await db.waMessage.findMany({
    where: { status: "queued", direction: "out" },
    orderBy: { createdAt: "asc" },
    take: 60,
    select: { id: true, phone: true, templateName: true, payload: true, body: true, attempts: true, createdAt: true, orderId: true },
  });
  report.picked = rows.length;

  // Where each order is NOW. A row queued last night may have been overtaken
  // (out for delivery this morning, or back on the road): a message only
  // goes while the parcel is still exactly where it says. This also keeps
  // two updates for one order from racing each other across the workers.
  const orderIds = Array.from(new Set(rows.map((r) => r.orderId).filter((x): x is string => !!x)));
  const ordersNow = orderIds.length
    ? await db.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, status: true } })
    : [];
  const statusNow = new Map(ordersNow.map((o) => [o.id, o.status as string]));

  const tPhone = testPhone();
  let cursor = 0;

  async function handle(r: (typeof rows)[number]) {
    const p = (r.payload ?? {}) as { lang?: string; params?: string[]; kind?: NotifyKind };

    // Every status change below is guarded on the status we read: if another
    // run moved the row meanwhile, ours finds nothing and steps aside.
    const staleAfter = (p.kind && STALE_MS[p.kind]) || STALE_FALLBACK_MS;
    if (Date.now() - r.createdAt.getTime() > staleAfter) {
      if (await moveRow(r.id, "queued", { status: "skipped", error: `too old to send (over ${Math.round(staleAfter / 3600_000)} h in the queue)` })) report.skipped += 1;
      return;
    }
    if (p.kind && r.orderId) {
      const now = statusNow.get(r.orderId);
      if (now !== KIND_STATUS[p.kind]) {
        if (await moveRow(r.id, "queued", { status: "skipped", error: now ? `old news: the parcel is now ${now}` : "the order no longer exists" })) report.skipped += 1;
        return;
      }
    }
    // Belt and braces for test mode: whatever is in the queue, only the
    // test phone may receive anything.
    if (mode === "test" && r.phone !== tPhone) {
      if (await moveRow(r.id, "queued", { status: "skipped", error: "test mode: not the test phone" })) report.skipped += 1;
      return;
    }
    if (!r.templateName || !p.lang) {
      if (await moveRow(r.id, "queued", { status: "failed", error: "row has no template" })) report.failed += 1;
      return;
    }

    // CLAIM: one UPDATE … WHERE id AND status='queued'. If another run (or a
    // manual call) got here first, this finds nothing and we step aside.
    if (!(await moveRow(r.id, "queued", { status: "sending", attempts: { increment: 1 }, claimedAt: new Date() }))) return;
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
      } else if (res.uncertain) {
        // Meta may have it. Never re-sent: a duplicate is worse than a miss.
        await db.waMessage.update({ where: { id: r.id }, data: { status: "unknown", error: res.error } });
        report.unknown += 1;
        if (report.errors.length < 5) report.errors.push(res.error);
      } else if (res.retryable && attempts < MAX_ATTEMPTS) {
        // Meta said "not now", or we never reached it: back in the queue.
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

  if (report.failed > 0 || report.unknown > 0) {
    report.ok = false;
    await alertOnce(
      "waAlertSendAt",
      `⚠️ WhatsApp delivery updates: ${report.failed} failed, ${report.unknown} unclear (maybe sent, not retried), ${report.sent} sent this run.\nFirst error: ${report.errors[0] ?? "?"}\nOpen /inbox to see them.`
    );
  }
  return report;
}

// ─── 3. SAMPLES — all five templates to the test phone ──────
// The safest check there is before customers get anything: the owner sees
// every message, with real wording and a real map pin, on his own phone.
// A normal test day may never produce a "problem" or a "ready at the
// office"; this button does, on demand. Test phone ONLY, whatever the mode.
const SAMPLE_GAP_MS = 10 * 60_000;

export interface SampleResult {
  kind: NotifyKind;
  ok: boolean;
  error?: string;
}

/**
 * office=false: the five templates, as customers get them today.
 * office=true: the three office-number versions (works once Meta has
 * approved them, whatever WHATSAPP_OFFICE_PHONE_KINDS says: this is how the
 * owner checks them on his own phone before switching them on).
 */
export async function sendTemplateSamples(opts: { office?: boolean } = {}): Promise<
  { ok: true; to: string; results: SampleResult[] } | { ok: false; error: string; status: number }
> {
  if (!waConfigured()) return { ok: false, error: "The WhatsApp keys are not set on Netlify yet.", status: 503 };
  const to = testPhone();
  if (!to) return { ok: false, error: "WHATSAPP_TEST_PHONE is not set (or is not a mobile number).", status: 503 };
  // A real Algiers office with real GPS (and, for the office samples, a
  // checked phone number: the pin and the number are the same office).
  const wilayas = (zrOffices as unknown as { wilayas: Record<string, { offices?: OfficeRow[] }> }).wilayas;
  const algiers = (wilayas["16"]?.offices ?? []).filter((x) => typeof x.coordinates?.lat === "number");
  const algiersOffice = (opts.office ? algiers.find((x) => officePhoneFor(x.hubId, "16")) : null) ?? algiers[0];
  const officePhone = officePhoneFor(algiersOffice?.hubId, "16");
  if (opts.office && !officePhone) return { ok: false, error: "No Algiers office with a checked number in zr-office-phones.json.", status: 500 };

  const stampKey = opts.office ? "waOfficeSampleSentAt" : "waSampleSentAt";
  const last = await readStamp(stampKey);
  if (last && Date.now() - new Date(last).getTime() < SAMPLE_GAP_MS) {
    return { ok: false, error: "Samples were sent less than 10 minutes ago. Check the test phone first.", status: 429 };
  }
  await writeStamp(stampKey, new Date().toISOString());
  const name = "تجربة";
  const product = "ركّبني";
  const mapLink = mapLinkFor(algiersOffice?.hubId, { officeName: "Alger" });
  const reason = problemReason({ rawSituation: "Ne répond pas 1", attempts: [], status: "" });

  type Sample = { kind: NotifyKind; name: string; lang: string; params: string[]; body: string };
  const samples: Sample[] = [];
  if (opts.office && officePhone) {
    const third: Record<OfficeKind, string[]> = {
      out_for_delivery: [officePhone],
      ready_for_pickup: [mapLink, officePhone],
      problem: [reason ?? "", officePhone],
    };
    for (const kind of OFFICE_KINDS) {
      const params = [name, product, ...third[kind]].map((x) => cleanParam(x, 200));
      const t = OFFICE_TEMPLATES[kind];
      samples.push({ kind, name: t.name, lang: t.lang, params, body: renderOfficeTemplate(kind, params) });
    }
  } else {
    const third: Record<NotifyKind, string | null> = {
      picked_up: null,
      out_for_delivery: driverPhoneText(null),
      ready_for_pickup: mapLink,
      problem: reason,
      delivered: null,
    };
    for (const kind of ALL_KINDS) {
      const params = [name, product, ...(third[kind] ? [third[kind] as string] : [])].map((x) => cleanParam(x, 200));
      const t = TEMPLATES[kind];
      samples.push({ kind, name: t.name, lang: t.lang, params, body: renderTemplate(kind, params) });
    }
  }

  const results: SampleResult[] = [];
  for (const { kind, params, body, ...t } of samples) {
    const row = await db.waMessage.create({
      data: {
        phone: to, direction: "out", type: "template", body, templateName: t.name,
        payload: { kind, lang: t.lang, params, sample: true }, sentBy: "sample", status: "sending", attempts: 1, claimedAt: new Date(),
      },
      select: { id: true },
    });
    const res = await sendTemplate(to, t.name, t.lang, params);
    try {
      await db.waMessage.update({
        where: { id: row.id },
        data: res.ok
          ? { status: "sent", waMessageId: res.waMessageId }
          : { status: res.uncertain ? "unknown" : "failed", error: res.error },
      });
    } catch (err) {
      console.error("whatsapp samples: recording a result failed:", err);
    }
    results.push(res.ok ? { kind, ok: true } : { kind, ok: false, error: res.error });
  }
  try {
    await touchConversation(to, { name: "TEST", preview: "[Sample delivery updates]", direction: "out" });
  } catch (err) {
    console.error("whatsapp samples: thread update failed:", err);
  }
  return { ok: true, to, results };
}

/**
 * Move a row from one status to the next in ONE statement (UPDATE … WHERE id
 * AND status = from). false = another run moved it first: leave it alone.
 */
async function moveRow(id: string, from: string, data: Record<string, unknown>): Promise<boolean> {
  try {
    await db.waMessage.update({ where: { id, status: from }, data });
    return true;
  } catch (err) {
    if ((err as { code?: string })?.code === "P2025") return false;
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────
// WHAT THE STAFF SHOULD CALL THE COURIER.
//
// Every screen the agents use said «إيكوتراك» in hard-coded text — the
// buttons, the confirmations, the money warning, and the line telling
// them where to go to answer a driver. All of it was written when
// Ecotrack was the only courier we had.
//
// Once a wilaya moves to ZR, those words send a real person to the
// wrong dashboard to look for a parcel that is not there. This is the
// one place that decides the name, so the screens can never disagree
// with the parcel.
//
// No imports on purpose: client components use it too, and pulling in
// @/lib/carrier would drag the adapters (and their env reads) into the
// browser bundle.
// ─────────────────────────────────────────────────────────────

/** Latin name, for Telegram alerts, logs and the owner's screens. */
export function courierName(carrier?: string | null): string {
  return carrier === "zrexpress" ? "ZR Express" : "Ecotrack";
}

/** Darija name, for the confirmation agents' screens. */
export function courierNameAr(carrier?: string | null): string {
  return carrier === "zrexpress" ? "ZR" : "إيكوتراك";
}

/** «لإيكوتراك» / «لـ ZR» — the "to the courier" form, which does not
 *  take a prefix letter cleanly on a Latin name. */
export function toCourierAr(carrier?: string | null): string {
  return carrier === "zrexpress" ? "لـ ZR" : "لإيكوتراك";
}

/**
 * The line that says an order meant for ZR had to go to Ecotrack instead.
 *
 * carrierForOrder has always worked this out and set `fellBack` - and
 * nothing has ever read it. A parcel quietly changing courier between the
 * order and the label is exactly the kind of thing that must leave a mark:
 * she needs to know which dashboard to look in, and we need to know which
 * addresses still have no ZR equivalent.
 *
 * Appended to the timeline line the ship step already writes, so it costs
 * no extra write and cannot fail on its own.
 */
export function fellBackNoteAr(reason?: string | null): string {
  return ` · تنبيه: كان مقرّر مع ZR — العنوان ما خدمش عندهم، راح مع إيكوتراك${reason ? ` (${reason})` : ""}`;
}

/** «من إيكوتراك» / «من ZR» */
export function fromCourierAr(carrier?: string | null): string {
  return `من ${courierNameAr(carrier)}`;
}

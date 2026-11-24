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

/** «من إيكوتراك» / «من ZR» */
export function fromCourierAr(carrier?: string | null): string {
  return `من ${courierNameAr(carrier)}`;
}

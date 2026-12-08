// ─────────────────────────────────────────────────────────────
// ركّبني — the three worlds, the sets, and the split tests.
//
// One place for everything the store must agree on about ركّبني: which
// products exist, which offer each door sells, and which set a buyer is
// offered after checkout. The order route, the thank-you upgrade, the visitor
// counter and the /split results all read from here.
//
// THE FIRST TEST, "rakibni-launch" (25–30 Nov 2026, ended): A against a ladder.
//   A · one world 2,200 · or the full collection 4,400 ("pay 2, the 3rd world
//       is a gift") + the gift sheets + the swap guarantee
//   B · the ladder: one world 2,200 · two worlds 3,900 · the full set 4,900
//
// THE PRICE TEST, "rakibni-price" (from 30 Nov 2026, Nounouti: "to test if
// this is an offer problem"): the same page, the same words, only the price.
//   A · unchanged: one world 2,200 · full collection 4,400 (3rd is a gift)
//   B · one world 1,600 · full collection 3,200 (3rd is a gift) — products of
//       its own (rakibni-b2-*), so the server charges 1,600 only to page B.
// Visitors who had already seen the page before the switch keep their side
// (old A stays A, old B moves to the cheaper B, never to a dearer price) but
// are counted APART, in "rakibni-carry", so the price test only counts people
// who saw nothing else.
//
// ONE PRICE, "rakibni-one" (from 8 Dec 2026 on page v2, Nounouti: "Yes, lock it"). The
// price test came out a tie on profit per visitor, so he picked the middle:
// one world 1,900 · full collection 3,800 (pay 2, the 3rd is a gift), for
// everyone, on the plain page-A products (rakibni-algeria… + rakibni-set-gift,
// repriced in the admin). No coin flip any more.
//   · New visitors from the switch on → "rakibni-one", version A.
//   · Anyone who saw the page before the switch (price test, carry-over or
//     the first test) → "rakibni-back", version = the side they saw before
//     (A = 2,200, B = 1,600). Same 1,900 offer; counted apart so the first
//     days at 1,900 read cleanly against the old A and B.
//   · The page-B products (rakibni-b2-*) stay on for two days after the
//     switch only so a page opened before it still orders at the price it
//     showed; then they are switched off (never deleted: old orders use them).
//
// Past buyers come in through their own door ("rakibni-warm"): they always get
// offer A — loyal customers never pay more than strangers — and their orders
// are counted apart, outside every test.
//
// PRICES live on the product rows, never here: the server charges what the row
// says. This file only says which product belongs to which offer.
// ─────────────────────────────────────────────────────────────

/** The three real boxes. These are the only ركّبني rows that hold stock. */
export const RAKIBNI_WORLDS = ["rakibni-algeria", "rakibni-animals", "rakibni-vehicles"];

/** The full collection, at the prices of the different offers. */
export const RAKIBNI_SET_A = "rakibni-set-gift"; // 3,800 since 8 Dec 2026 (was 4,400) — everyone's set
export const RAKIBNI_SET_B = "rakibni-set"; // 4,900 — the ladder (retired)
export const RAKIBNI_SET_B2 = "rakibni-b2-set-gift"; // 3,200 — price test, page B

// The ladder's middle step: any two worlds. One product per pair, so the
// agent console, the parcel and the stock counters all see exactly which two
// boxes to pick — a "2 worlds" line that did not say which would be unpackable.
export const RAKIBNI_DUOS = [
  "rakibni-duo-algeria-animals",
  "rakibni-duo-algeria-vehicles",
  "rakibni-duo-animals-vehicles",
];

/** The price test's page-B worlds: 1,600 each, boxes from the same three shelves. */
export const RAKIBNI_WORLDS_B2 = ["rakibni-b2-algeria", "rakibni-b2-animals", "rakibni-b2-vehicles"];

/** The split tests that exist, and their versions. Anything else is ignored. */
export const SPLIT_TESTS: Record<string, string[]> = {
  "rakibni-one": ["A"], // one price for everyone, from 8 Dec 2026
  "rakibni-back": ["A", "B"], // saw the page before 8 Dec; version = the side they saw then
  "rakibni-launch": ["A", "B"], // ended 30 Nov 2026 — kept so its results still read
  "rakibni-price": ["A", "B"], // ended 8 Dec 2026 — kept so its results still read
  "rakibni-carry": ["A", "B"], // seen before the price test: same offers, counted apart
  "rakibni-warm": ["A"], // past buyers' door — always A, never counted in a test
};

/** Doors that are not an A/B test: they never get a verdict on /split. */
export const NOT_A_TEST = ["rakibni-one", "rakibni-back", "rakibni-carry", "rakibni-warm"];

/** What one offer sells, and which of its lines the thank-you upgrade turns into which set. */
interface Offer {
  sells: string[];
  set: string;
  upgradeFrom: string[];
}

const OFFER_A: Offer = { sells: [...RAKIBNI_WORLDS, RAKIBNI_SET_A], set: RAKIBNI_SET_A, upgradeFrom: RAKIBNI_WORLDS };
const OFFER_LADDER: Offer = {
  sells: [...RAKIBNI_WORLDS, ...RAKIBNI_DUOS, RAKIBNI_SET_B],
  set: RAKIBNI_SET_B,
  upgradeFrom: [...RAKIBNI_WORLDS, ...RAKIBNI_DUOS],
};
const OFFER_B2: Offer = { sells: [...RAKIBNI_WORLDS_B2, RAKIBNI_SET_B2], set: RAKIBNI_SET_B2, upgradeFrom: RAKIBNI_WORLDS_B2 };

/** Which offer each door (test + version) shows. */
// A page loaded before 8 Dec keeps working after it: its old test name still
// maps to the offer it showed (and its products still exist).
const OFFERS: Record<string, Record<string, Offer>> = {
  "rakibni-one": { A: OFFER_A },
  "rakibni-back": { A: OFFER_A, B: OFFER_A },
  "rakibni-launch": { A: OFFER_A, B: OFFER_LADDER },
  "rakibni-price": { A: OFFER_A, B: OFFER_B2 },
  "rakibni-carry": { A: OFFER_A, B: OFFER_B2 },
  "rakibni-warm": { A: OFFER_A },
};

export interface Split {
  test: string;
  variant: string;
}

export function isRakibni(slug: string | null | undefined): boolean {
  return !!slug && slug.indexOf("rakibni-") === 0;
}

/** The test + version the page sent, or null when either is not a real one. */
export function cleanSplit(test: unknown, variant: unknown): Split | null {
  if (typeof test !== "string" || typeof variant !== "string") return null;
  const t = test.trim().toLowerCase();
  const v = variant.trim().toUpperCase();
  const versions = SPLIT_TESTS[t];
  return versions && versions.indexOf(v) !== -1 ? { test: t, variant: v } : null;
}

/** The offer a door shows, or null for an order that came through no door. */
export function offerFor(split: Split | null): Offer | null {
  return split ? OFFERS[split.test]?.[split.variant] || null : null;
}

/**
 * Products in the cart that the visitor's page does not sell — e.g. the 4,400
 * set on an order from the 1,600 page. That should never happen through the
 * pages (the version is fixed per browser), so it means a hand-made request or
 * someone who saw both offers. We still take the order (goodwill beats a lost
 * customer, and the price is the product's own either way) and flag it for the
 * agent. With no door at all, only the plain worlds (1,900 since 8 Dec) go unflagged.
 */
export function offerMismatch(slugs: string[], split: Split | null): string[] {
  const offer = offerFor(split);
  return slugs.filter((s) =>
    isRakibni(s) && (offer ? offer.sells.indexOf(s) === -1 : RAKIBNI_WORLDS.indexOf(s) === -1)
  );
}

/** Which kind of ركّبني line this is, for counting what people chose. */
export function rakibniKind(slug: string): "single" | "duo" | "set" | null {
  if (slug === RAKIBNI_SET_A || slug === RAKIBNI_SET_B || slug === RAKIBNI_SET_B2) return "set";
  if (RAKIBNI_DUOS.indexOf(slug) !== -1) return "duo";
  if (RAKIBNI_WORLDS.indexOf(slug) !== -1 || RAKIBNI_WORLDS_B2.indexOf(slug) !== -1) return "single";
  return null;
}

/**
 * The two product rows whose prices the agent must quote for a door: one
 * world, and the set its upgrade leads to. The order route reads their live
 * prices so the note can never disagree with what the server charged.
 */
export function offerPriceSlugs(split: Split | null): { world: string; set: string } | null {
  const offer = offerFor(split);
  return offer ? { world: offer.upgradeFrom[0], set: offer.set } : null;
}

const da = (n: number) => n.toLocaleString("en");

/**
 * The first thing the agent reads: which offer this customer was shown, with
 * the prices of THAT offer read from the product rows when the order was made
 * (never written here: 8 Dec 2026 moved them, and a note quoting yesterday's
 * price is how an agent upsells the wrong set).
 */
export function splitNote(split: Split | null, prices?: { world: number; set: number } | null): string | null {
  if (!split) return null;
  if (split.test === "rakibni-launch") return `ركّبني: صفحة ${split.variant}`;
  const nums = prices ? ` — عالم ${da(prices.world)} · المجموعة ${da(prices.set)} (الثالث هدية)` : "";
  if (split.test === "rakibni-warm") return `ركّبني: عائلة كيوريو${nums}`;
  if (split.test === "rakibni-one") return `ركّبني: سعر واحد${nums}`;
  // Back from the 1,600 page (price test, side B): they may expect 1,600 on the call.
  if (split.test === "rakibni-back") return `ركّبني: سعر واحد${nums}${split.variant === "B" ? " (شاف 1,600 قبل)" : ""}`;
  // A page opened before 8 Dec: say which side, and its own prices.
  if (split.test === "rakibni-price" || split.test === "rakibni-carry") return `ركّبني: صفحة ${split.variant}${nums}`;
  return null;
}

// ─────────────────────────────────────────────────────────────
// ركّبني — the three worlds, the sets, and the launch split test.
//
// One place for everything the store must agree on about ركّبني: which
// products exist, which offer page each one belongs to, and which set a
// buyer is offered after checkout. The order route, the thank-you upgrade,
// the visitor counter and the /split results all read from here.
//
// THE TEST (Nounouti's design, launch playbook lesson 2c, locked 11 Oct 2026)
// One link. Each visitor is sent at random to one of two offer pages and kept
// there for good:
//   A · one world 2,200 · or the full collection 4,400 ("pay 2, the 3rd world
//       is a gift") + the gift sheets + the swap guarantee
//   B · the ladder: one world 2,200 · two worlds 3,900 · the full set 4,900
//       + the gift sheets + the swap guarantee
// The winner is the page that earns more per 100 visitors (/split).
// Past buyers come in through their own door ("rakibni-warm"): they always get
// offer A — loyal customers never pay more than strangers — and their orders
// are counted apart, outside the test.
//
// PRICES live on the product rows, never here: the server charges what the row
// says. This file only says which product belongs to which page.
// ─────────────────────────────────────────────────────────────

/** The three real boxes. These are the only ركّبني rows that hold stock. */
export const RAKIBNI_WORLDS = ["rakibni-algeria", "rakibni-animals", "rakibni-vehicles"];

/** The full collection, at the two prices of the two pages. */
export const RAKIBNI_SET_A = "rakibni-set-gift"; // 4,400 — page A and past buyers
export const RAKIBNI_SET_B = "rakibni-set"; // 4,900 — page B

// Page B's middle step: any two worlds. One product per pair, so the agent
// console, the parcel and the stock counters all see exactly which two boxes
// to pick — a "2 worlds" line that did not say which would be unpackable.
export const RAKIBNI_DUOS = [
  "rakibni-duo-algeria-animals",
  "rakibni-duo-algeria-vehicles",
  "rakibni-duo-animals-vehicles",
];

/** The split tests that exist, and their versions. Anything else is ignored. */
export const SPLIT_TESTS: Record<string, string[]> = {
  "rakibni-launch": ["A", "B"],
  "rakibni-warm": ["A"], // past buyers' door — always A, never counted in the test
};

/** Products that only one version of the offer sells (absent = both). */
const OFFER_OF: Record<string, string> = {
  [RAKIBNI_SET_A]: "A",
  [RAKIBNI_SET_B]: "B",
  [RAKIBNI_DUOS[0]]: "B",
  [RAKIBNI_DUOS[1]]: "B",
  [RAKIBNI_DUOS[2]]: "B",
};

/** The set a buyer of one world (or, on B, two) is offered after checkout. */
export const UPGRADE_SET: Record<string, string> = { A: RAKIBNI_SET_A, B: RAKIBNI_SET_B };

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

/**
 * Products in the cart that the visitor's page does not sell — e.g. the 4,400
 * set on an order tagged B. That should never happen through the pages (the
 * version is fixed per browser), so it means a hand-made request or someone who
 * saw both offers. We still take the order (goodwill beats a lost customer, and
 * the price is the product's own either way) and flag it for the agent.
 */
export function offerMismatch(slugs: string[], split: Split | null): string[] {
  return slugs.filter((s) => OFFER_OF[s] && (!split || OFFER_OF[s] !== split.variant));
}

/** The first thing the agent reads: which offer this customer was shown. */
export function splitNote(split: Split | null): string | null {
  if (!split) return null;
  if (split.test === "rakibni-warm") return "ركّبني: عائلة كيوريو (عرض A)";
  if (split.test === "rakibni-launch") return `ركّبني: صفحة ${split.variant}`;
  return null;
}

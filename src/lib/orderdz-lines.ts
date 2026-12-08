/**
 * What OrderDZ's call agents see for one of our orders: the product lines and
 * the note. No database and no network here, so it can be checked on its own.
 *
 * ⛔ THE RULE (3 Dec 2026): the lines we send must add up EXACTLY to the price
 * the customer was promised. OrderDZ shows our total while an order waits, but
 * the moment an agent confirms it, OrderDZ adds up the line prices again, and
 * that sum is what the courier collects at the door. A discount that lived
 * only in our total (the Roubla + Dlala pair −800, a coupon) left every agent
 * to re-price by hand: of the first 4 thank-you-page cross-sells, one came out
 * right, one charged the customer 200 too much, and two lost Dlala altogether
 * (#1300, #1312). The one order sent as a single pack line (#1310) came
 * through untouched.
 */

export interface OrderDZItemIn {
  productName: string;
  slug: string;
  quantity: number;
  unitPrice: number;
}

export interface OrderDZLine {
  item_name: string;
  price: number;
  quantity: number;
  sku: string;
  variant_name?: string;
  offer_name?: string;
}

// ─── SKU Mapping ─────────────────────────────────────────────
// Maps our product slugs to OrderDZ's internal SKU codes.
// If we add a new product, add its SKU here too.
// ⛔ OrderDZ REFUSES the whole order when one line's SKU is unknown to it,
// so a product missing from this map (or from the OrderDZ catalogue) means
// its orders never reach the call centre.
const SKU_MAP: Record<string, string> = {
  "goul-bla-matgoul": "PRDPQBZQ",
  roubla: "PRDAISNA",
  "eid-2026-bundle": "PRDAYLRL",
  // Added 30 Nov 2026 (created in OrderDZ with these codes).
  dlala: "DLALA",
  "roubla-dlala-pack": "ROUBLA-DLALA-PACK",
};

// The pack OrderDZ already sells (3,800). A Roubla and a Dlala in the same
// order ARE this pack, whichever way the customer got there (both at
// checkout, or Dlala added on the thank-you page).
const PACK_SKU = SKU_MAP["roubla-dlala-pack"];
const PACK_NAME = "باك روبلة + دلالة";

// ─── ركّبني in OrderDZ (Nounouti's design, 30 Nov 2026) ─────────
// ONE OrderDZ product «ركّبني» (sku RKB, id 3113) with a choice «العالم»
// (3 worlds, 1,900 each since 8 Dec 2026; 2,200 before) and two OrderDZ
// offers: «عالم واحد» 1 for 1,900 and «المجموعة الكاملة (الثالث هدية)» 3 for
// 3,800 — the offers are for the agents' upsell during the call.
// Each order line carries its own price (1,900 since 8 Dec; until then 2,200
// on page A, 1,600 on the price test's page B); the page side is in the
// order notes for the agent.
const RAKIBNI_WORLDS: Record<string, { sku: string; world: string; name: string }> = {
  algeria: { sku: "RKB-ALGERIA", world: "الجزائر", name: "ركّبني — عالم الجزائر" },
  animals: { sku: "RKB-ANIMALS", world: "الحيوانات", name: "ركّبني — عالم الحيوانات" },
  vehicles: { sku: "RKB-VEHICLES", world: "المركبات", name: "ركّبني — عالم المركبات" },
};
const RAKIBNI_SINGLE: Record<string, string> = {
  "rakibni-algeria": "algeria",
  "rakibni-animals": "animals",
  "rakibni-vehicles": "vehicles",
  "rakibni-b2-algeria": "algeria",
  "rakibni-b2-animals": "animals",
  "rakibni-b2-vehicles": "vehicles",
};
// ⛔ A set is sent as THREE lines, one per world (two paid, the third at 0),
// never as «world × 3»: OrderDZ's offer counts copies of ONE choice, so a
// single line would read «عالم الجزائر × 3» and be packed as three Algeria boxes.
const RAKIBNI_SETS = ["rakibni-set-gift", "rakibni-b2-set-gift", "rakibni-set"];
const RAKIBNI_SET_OFFER = "المجموعة الكاملة (الثالث هدية)";

/** One store line → the OrderDZ line(s) it becomes. */
function toOrderDZLines(item: OrderDZItemIn): OrderDZLine[] {
  const single = RAKIBNI_SINGLE[item.slug];
  if (single) {
    const w = RAKIBNI_WORLDS[single];
    return [{ item_name: w.name, price: item.unitPrice, quantity: item.quantity, sku: w.sku, variant_name: w.world }];
  }
  if (RAKIBNI_SETS.indexOf(item.slug) !== -1) {
    // Two paid halves that add up to the set price exactly, the third free.
    const first = Math.floor(item.unitPrice / 2);
    const prices = [first, item.unitPrice - first, 0];
    return ["algeria", "animals", "vehicles"].map((k, i) => ({
      item_name: RAKIBNI_WORLDS[k].name,
      price: prices[i],
      quantity: item.quantity,
      sku: RAKIBNI_WORLDS[k].sku,
      variant_name: RAKIBNI_WORLDS[k].world,
      offer_name: RAKIBNI_SET_OFFER,
    }));
  }
  return [{ item_name: item.productName, price: item.unitPrice, quantity: item.quantity, sku: SKU_MAP[item.slug] || "" }];
}

const lineSum = (lines: OrderDZLine[]) => lines.reduce((s, l) => s + l.price * l.quantity, 0);

/**
 * The lines OrderDZ gets for an order, adding up to exactly
 * `total − deliveryPrice` whenever our total holds a discount.
 *
 * 1. Every Roubla + Dlala pair becomes one pack line.
 * 2. Whatever discount the total still holds (the pair −800, a coupon) comes
 *    off the lines: the pack first, where the pair discount belongs, then the
 *    dearest line. Never below 0.
 */
export function orderDZLines(order: { items: OrderDZItemIn[]; deliveryPrice: number; total: number }): OrderDZLine[] {
  const items = order.items.map((i) => ({ ...i }));
  const lines: OrderDZLine[] = [];

  const roubla = items.find((i) => i.slug === "roubla");
  const dlala = items.find((i) => i.slug === "dlala");
  if (roubla && dlala) {
    const pairs = Math.min(roubla.quantity, dlala.quantity);
    lines.push({ item_name: PACK_NAME, price: roubla.unitPrice + dlala.unitPrice, quantity: pairs, sku: PACK_SKU });
    roubla.quantity -= pairs;
    dlala.quantity -= pairs;
  }
  for (const i of items) if (i.quantity > 0) lines.push(...toOrderDZLines(i));

  // Nothing to take off. (Our total is never above the lines: it only ever
  // goes down from them. If it somehow were, the lines stay as they are.)
  let gap = lineSum(lines) + order.deliveryPrice - order.total;
  if (gap <= 0) return lines;

  const byPriority = [...lines].sort(
    (a, b) => Number(b.sku === PACK_SKU) - Number(a.sku === PACK_SKU) || b.price - a.price
  );
  for (const line of byPriority) {
    if (gap <= 0) break;
    if (line.price <= 0) continue;
    if (line.quantity > 1) {
      // The same cut on every copy first...
      const each = Math.min(line.price, Math.floor(gap / line.quantity));
      line.price -= each;
      gap -= each * line.quantity;
      // ...then what is left on one copy, split off as its own line.
      if (gap > 0 && line.price > 0) {
        const cut = Math.min(line.price, gap);
        line.quantity -= 1;
        lines.push({ ...line, quantity: 1, price: line.price - cut });
        gap -= cut;
      }
    } else {
      const cut = Math.min(line.price, gap);
      line.price -= cut;
      gap -= cut;
    }
  }
  return lines;
}

/**
 * The note OrderDZ gets. Once a discount is inside the line prices, the old
 * «باك روبلة+دلالة: -800 دج» / «كود التخفيض: X (-400 دج)» notes would invite an
 * agent to take it off a second time, so they go, and the final price is
 * said plainly instead (in French: OrderDZ's agents write their comments in
 * French).
 */
export function orderDZNotes(order: { items: OrderDZItemIn[]; deliveryPrice: number; total: number; notes: string | null }): string {
  const original = order.notes || "";
  const full = order.items.reduce((s, i) => s + i.unitPrice * i.quantity, 0) + order.deliveryPrice;
  if (full <= order.total) return original;

  const kept = original
    .split(" | ")
    .filter((part) => !/^باك روبلة\+دلالة: -\d+ دج$/.test(part.trim()))
    .map((part) => part.replace(/^(كود التخفيض: \S+) \(-\d+ دج\)$/, "$1"))
    .filter((part) => part.trim() !== "");
  kept.push(`Prix final: ${order.total} DA (livraison incluse, remise déjà dans les prix)`);
  return kept.join(" | ");
}

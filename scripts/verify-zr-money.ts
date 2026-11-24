// Prove the money layer reads each courier in its OWN language.
//
//   npx tsx scripts/verify-zr-money.ts
//
// No database, no network. Pure checks on the tables and helpers that
// decide whether a delivered parcel reads as "they owe us", "they already
// paid us", or the alarm: "delivered and nobody ever collected the cash".

import { mapZrStatus, zrGlobalStatus, zrMoneyStage, ZR_KNOWN_STATES } from "../src/lib/carrier/zr-status";
import { courierName, courierNameAr, toCourierAr } from "../src/lib/courier-name";
import { resolveHome, resolveDesk } from "../src/lib/carrier/zr-territories";
import { labelOffices } from "../src/lib/carrier/office-label";
import zrOffices from "../src/data/zr-offices.json";

let fails = 0;
function check(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fails += 1;
  console.log(`${ok ? "  ok " : "FAIL "} ${label}${ok ? "" : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`);
}

console.log("\n── 1. every ZR state maps somewhere ──");
const unmapped = ZR_KNOWN_STATES.filter(
  (s) => mapZrStatus({ state: s, deliveryType: "HOME" }) === null
);
check(`all ${ZR_KNOWN_STATES.length} states map`, unmapped, []);
check("RETURNED is reachable", mapZrStatus({ state: "reinjecte_dans_stock", deliveryType: "HOME" }), "RETURNED");
check("a box back on our shelf is NOT in transit", mapZrStatus({ state: "reinjecte_dans_stock", deliveryType: "HOME" }) !== "IN_TRANSIT", true);
check("hub stage vs driver out", [
  mapZrStatus({ state: "en_livraison", deliveryType: "HOME" }),
  mapZrStatus({ state: "sortie_en_livraison", deliveryType: "HOME" }),
], ["IN_TRANSIT", "OUT_FOR_DELIVERY"]);
check("a stop-desk parcel waits at the counter", mapZrStatus({ state: "sortie_en_livraison", deliveryType: "OFFICE" }), "AT_STOPDESK");
check("a failed attempt outranks the state", mapZrStatus({ state: "sortie_en_livraison", situation: "Ne répond pas 2", deliveryType: "HOME" }), "DELIVERY_FAILED");
check("«commande annulée» stays visible, not CANCELLED", mapZrStatus({ state: "sortie_en_livraison", situation: "Commande annulée", deliveryType: "HOME" }), "DELIVERY_FAILED");
check("a postponement is not a failure", mapZrStatus({ state: "sortie_en_livraison", situation: "Reporté", deliveryType: "HOME" }), "OUT_FOR_DELIVERY");
check("an unknown state is admitted, not guessed", mapZrStatus({ state: "quelque_chose_de_nouveau", deliveryType: "HOME" }), null);

console.log("\n── 2. the coarse bucket the money screens read ──");
check("livre", zrGlobalStatus("livre"), "livre");
check("encaisse is still delivered", zrGlobalStatus("encaisse"), "livre");
check("recouvert is still delivered", zrGlobalStatus("recouvert"), "livre");
check("back on our shelf is a return", zrGlobalStatus("reinjecte_dans_stock"), "retour");
check("moving is neither", zrGlobalStatus("vers_wilaya"), "en_process");

console.log("\n── 3. THE BUG THIS WAS FOR: where is the cash? ──");
check("livre → delivered, not yet collected", zrMoneyStage("livre"), "delivered");
check("encaisse → they hold our money", zrMoneyStage("encaisse"), "collected");
check("recouvert → they have ALREADY PAID US", zrMoneyStage("recouvert"), "paid");
check("recouvert is NOT read as uncollected", zrMoneyStage("recouvert") !== null, true);

// The old code ran Ecotrack's test over ZR's words. Reproduce it to show
// what it did: «Livré encaissé non payé» has "encaisse", `recouvert` does not.
const ecotrackTest = (s: string) =>
  s.toLowerCase().includes("encaisse") && !s.toLowerCase().includes("non encaisse");
check("the old Ecotrack test called settled ZR money 'never collected'", ecotrackTest("recouvert"), false);

console.log("\n── 4. the staff screens name the right courier ──");
check("latin", [courierName("zrexpress"), courierName("ecotrack"), courierName(null)], ["ZR Express", "Ecotrack", "Ecotrack"]);
check("darija", [courierNameAr("zrexpress"), courierNameAr(null)], ["ZR", "إيكوتراك"]);
check("«to the courier»", [toCourierAr("zrexpress"), toCourierAr(null)], ["لـ ZR", "لإيكوتراك"]);

console.log("\n── 5. the nine commune names ZR spells differently ──");
const ALIASES: [string, string][] = [
  ["05", "Lemsane"], ["10", "Z'barbar"], ["11", "Abalessa"], ["16", "Bains Romains"],
  ["18", "Erraguene"], ["26", "Deux Bassins"], ["26", "Meftaha"], ["34", "Tesmart"], ["43", "Tessala"],
];
for (const [code, name] of ALIASES) {
  const r = resolveHome(code, name);
  check(`${code} ${name}`, r.ok, true);
}
console.log("   and the four ZR genuinely does not serve must still FAIL:");
for (const [code, name] of [["10", "Taourirt"], ["13", "Oued Chouly"], ["24", "Ain Hessania"], ["26", "Damiat"]] as [string, string][]) {
  check(`${code} ${name} falls back to Ecotrack`, resolveHome(code, name).ok, false);
}

console.log("\n── 6. one parcel, one answer (isReturn) ──");
// These two mappers used to disagree: the order screen read DELIVERED off the
// state while the money screen read «retour» off the flag — counting revenue
// on one and a return fee on the other, for the same parcel.
check("a moving parcel flagged as a return IS a return",
  mapZrStatus({ state: "vers_wilaya", deliveryType: "HOME", isReturn: true }), "IN_RETURN");
check("a DELIVERED parcel is never un-delivered by the flag",
  mapZrStatus({ state: "livre", deliveryType: "HOME", isReturn: true }), "DELIVERED");
check("and the money screen agrees with it",
  zrGlobalStatus("livre", true), "livre");
check("...and on the moving one too",
  zrGlobalStatus("vers_wilaya", true), "retour");

console.log("\n── 7. ambiguous pickup points are refused, not guessed ──");
// ZR has three offices inside Oran commune and three inside Constantine. The
// hub table holds one per commune, so resolving by name picked whichever
// survived the build — possibly the other side of the city.
for (const [code, name, offices] of [["31", "Oran", 3], ["25", "Constantine", 3], ["22", "Sidi Bel-Abbes", 2]] as [string, string, number][]) {
  check(`${name} (${offices} ZR offices) refuses to pick one`, resolveDesk(code, name).ok, false);
}
check("a commune with exactly ONE office still resolves", resolveDesk("09", "Blida").ok, true);

console.log("\n── 8. the office line both screens print ──");
// Written once, in src/lib/carrier/office-label.ts, and served by
// /api/delivery — so the customer's checkout and her console can never
// describe the same counter differently.
{
  const all = zrOffices as { wilayas: Record<string, { offices: Parameters<typeof labelOffices>[0] }> };
  const labelsIn = (code: string) => labelOffices(all.wilayas[code]?.offices ?? []).map((o) => o.label);

  check("Oran's three counters are told apart by name alone",
    labelsIn("31"), ["مكتب المرشد", "مكتب كاناستال", "مكتب مارافال"]);
  check("Constantine's three, likewise",
    labelsIn("25"), ["مكتب المدينة الجديدة", "مكتب المنظر الجميل", "مكتب زواغي"]);
  check("a lone office in a wilaya needs no commune after it",
    labelsIn("13").every((l) => !l.includes(" — ")), true);

  // The one line that earns its suffix: «الجمهورية» does not tell an Algiers
  // customer that the counter is in Les Eucalyptus.
  check("and where the name does NOT say the town, it is added",
    labelsIn("16").filter((l) => l.includes(" — ")).length >= 1, true);

  // Across all 83, almost nothing should need it. A jump here means the rule
  // has broken and the lists have gone back to repeating themselves.
  const noisy = Object.keys(all.wilayas)
    .flatMap((code) => labelsIn(code))
    .filter((l) => l.includes(" — "));
  check("at most a couple of suffixes in the whole country", noisy.length <= 3, true);
  console.log(`   (${noisy.length} of 83: ${noisy.join(" · ")})`);
}

console.log("\n── 9. a wilaya name is never accepted as a commune ──");
check("Tizi Ouzou the WILAYA is not an address", resolveHome("15", "").ok, false);
check("an empty office is not an address", resolveDesk("16", "").ok, false);

console.log(fails === 0 ? "\nALL CHECKS PASSED\n" : `\n${fails} CHECK(S) FAILED\n`);
process.exit(fails === 0 ? 0 : 1);

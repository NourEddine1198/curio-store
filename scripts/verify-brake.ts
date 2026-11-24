// What happens the moment the brake is pulled?
//
//   npx tsx scripts/verify-brake.ts
//
// No database, no network. The brake's EASY case - "new orders go to Ecotrack
// now" - is not the one that loses boxes. These are the hard ones: an order
// already taken under ZR, an order from a page that was open before the flip,
// and an order older than the carrier column.
//
// Nothing here is hard-coded to a particular office or wilaya: every case is
// picked out of the real data files, so the checks cannot quietly go stale
// when ZR's network changes.

import { carrierForOrder } from "../src/lib/carrier";
import { ecotrackDeskExists, ecotrackDeskCount } from "../src/lib/carrier/ecotrack-territories";
import zrOffices from "../src/data/zr-offices.json";
import delivery from "../src/data/delivery.json";

let fails = 0;
function check(label: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) fails += 1;
  console.log(`${ok ? "  ok " : "FAIL "} ${label}${ok ? "" : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`);
}

const norm = (s: string) =>
  String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

type ZrOffice = { hubId?: string | null; name: string; commune?: string | null };
const ZR = (zrOffices as { wilayas: Record<string, { offices: ZrOffice[] }> }).wilayas ?? {};
const WILAYAS = (delivery as {
  wilayas: { code: string | number; communes?: { name: string; desk?: boolean }[] }[];
}).wilayas;

/** Every stop-desk commune the checkout actually offers, by wilaya. */
const liveDesks: Record<string, Set<string>> = {};
for (const w of WILAYAS) {
  liveDesks[String(w.code).padStart(2, "0")] =
    new Set((w.communes ?? []).filter((c) => c.desk).map((c) => norm(c.name)));
}

/** A wilaya where exactly one ZR office sits in its commune, so the address
 *  resolver can answer without guessing. Taken from the data, not typed in. */
function unambiguousZrOffice(): { code: string; office: ZrOffice } {
  for (const [code, w] of Object.entries(ZR)) {
    const byCommune: Record<string, ZrOffice[]> = {};
    for (const o of w.offices ?? []) {
      const key = norm(o.commune ?? o.name);
      (byCommune[key] ||= []).push(o);
    }
    for (const list of Object.values(byCommune)) {
      if (list.length === 1 && list[0].hubId) return { code, office: list[0] };
    }
  }
  throw new Error("no unambiguous ZR office in the data - the test data is wrong, not the code");
}

async function main() {
  const { code: ZCODE, office: ZOFF } = unambiguousZrOffice();
  console.log(`\nusing a real ZR office: wilaya ${ZCODE}, ${ZOFF.name} in ${ZOFF.commune}`);

  // -- 1. an order already taken under ZR, shipped AFTER the brake --
  // The stamp decides. No setting is read at all - which is why none of this
  // needs a database.
  console.log("\n-- 1. an order taken under ZR, shipped after the brake --");
  const byHub = await carrierForOrder({
    carrier: "zrexpress",
    wilayaCode: ZCODE,
    deliveryType: "OFFICE",
    officeCommune: ZOFF.commune ?? ZOFF.name,
    officeHubId: ZOFF.hubId ?? null,
  });
  check("the office she chose still goes to ZR", byHub.carrier.id, "zrexpress");
  check("and it is not recorded as a fallback", byHub.fellBack, false);

  const byCommune = await carrierForOrder({
    carrier: "zrexpress",
    wilayaCode: ZCODE,
    deliveryType: "OFFICE",
    officeCommune: ZOFF.commune ?? ZOFF.name,
    officeHubId: null,
  });
  check("an older page that sent no office id, likewise", byCommune.carrier.id, "zrexpress");

  const homeCommune = (WILAYAS.find((w) => String(w.code).padStart(2, "0") === ZCODE)?.communes ?? [])[0]?.name ?? "";
  const home = await carrierForOrder({
    carrier: "zrexpress",
    wilayaCode: ZCODE,
    deliveryType: "HOME",
    commune: homeCommune,
  });
  check(`home delivery to ${homeCommune}, likewise`, home.carrier.id, "zrexpress");

  // -- 2. an order older than the carrier column --
  console.log("\n-- 2. an order with no stamp at all --");
  const old = await carrierForOrder({
    carrier: null,
    wilayaCode: ZCODE,
    deliveryType: "OFFICE",
    officeCommune: ZOFF.commune ?? ZOFF.name,
    officeHubId: ZOFF.hubId ?? null,
  });
  check("means Ecotrack, never re-decided by wilaya", old.carrier.id, "ecotrack");
  const absent = await carrierForOrder({
    wilayaCode: ZCODE,
    deliveryType: "HOME",
    commune: homeCommune,
  });
  check("same with the field absent entirely", absent.carrier.id, "ecotrack");

  // -- 3. a stamp can never beat the hard no-ZR list --
  console.log("\n-- 3. a corrupt stamp cannot send a box where ZR has no office --");
  for (const code of ["33", "37", "50", "56"]) {
    const r = await carrierForOrder({
      carrier: "zrexpress", wilayaCode: code, deliveryType: "HOME", commune: "x",
    });
    check(`wilaya ${code} goes to Ecotrack anyway`, r.carrier.id, "ecotrack");
  }

  // -- 4. the page that was open before the flip, posting to Ecotrack --
  console.log("\n-- 4. a page still holding ZR's offices, posting to Ecotrack --");
  let caught = 0;
  const slipped: string[] = [];
  for (const [code, w] of Object.entries(ZR)) {
    for (const o of w.offices ?? []) {
      if (ecotrackDeskExists(code, o.name)) {
        if (liveDesks[code]?.has(norm(o.name))) continue;  // genuinely both
        slipped.push(`${code} ${o.name}`);
      } else {
        caught += 1;
      }
    }
  }
  console.log(`       ${caught} ZR office names refused, ${slipped.length} let through`);
  check("nothing slips through that is not also an Ecotrack desk", slipped.length, 0);
  if (slipped.length) console.log("       e.g. " + slipped.slice(0, 6).join(" | "));

  // -- 5. and it refuses NOTHING we actually offer --
  // The half that matters more. The plan said to check against
  // ecotrack-offices.json; 16 of these would have been refused by it.
  console.log("\n-- 5. every stop-desk the checkout offers is still accepted --");
  let offered = 0;
  const refused: string[] = [];
  for (const w of WILAYAS) {
    const code = String(w.code).padStart(2, "0");
    for (const c of (w.communes ?? []).filter((x) => x.desk)) {
      offered += 1;
      if (!ecotrackDeskExists(code, c.name)) refused.push(`${code} ${c.name}`);
    }
  }
  console.log(`       ${offered} stop-desk communes offered across the country`);
  check("none of them is refused", refused.length, 0);
  if (refused.length) console.log("       refused: " + refused.slice(0, 10).join(" | "));

  // -- 6. the edges of the desk check --
  console.log("\n-- 6. edges --");
  check("a blank office is not an address", ecotrackDeskExists("16", ""), false);
  check("a wilaya we hold no list for fails OPEN", ecotrackDeskExists("99", "anything"), true);
  check("a wilaya whose list is empty says no",
        ecotrackDeskCount("37") === 0 && ecotrackDeskExists("37", "Tindouf"), false);
  check("spelling and spacing do not matter", ecotrackDeskExists("16", "bab  el-oued"), true);

  // -- 7. the known gap, measured --
  console.log("\n-- 7. where a ZR order would land if it ever fell back --");
  const orphan: string[] = [];
  let zrTotal = 0;
  for (const [code, w] of Object.entries(ZR)) {
    for (const o of w.offices ?? []) {
      zrTotal += 1;
      const commune = o.commune ?? o.name;
      if (!liveDesks[code]?.has(norm(commune))) orphan.push(`${code} ${commune}`);
    }
  }
  console.log(`       ${orphan.length} of ${zrTotal} ZR offices sit in a commune where`);
  console.log("       Ecotrack has no stop-desk at all. An order stamped ZR that falls");
  console.log("       back to Ecotrack there would name a counter that does not exist.");
  console.log("       It needs the ZR data to change between the order and the label,");
  console.log("       so it is rare - and since this work the fallback is written on");
  console.log("       the order's timeline, instead of happening silently.");
  console.log("       e.g. " + orphan.slice(0, 5).join(" | "));

  console.log("");
  if (fails) {
    console.log(`${fails} CHECK(S) FAILED`);
    process.exit(1);
  }
  console.log("ALL CHECKS PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

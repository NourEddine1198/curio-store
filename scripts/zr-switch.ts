// Turn ZR Express on or off, one wilaya at a time.
//
//   npx tsx scripts/zr-switch.ts status
//   npx tsx scripts/zr-switch.ts on 16
//   npx tsx scripts/zr-switch.ts on 16,09,42
//   npx tsx scripts/zr-switch.ts off
//
// This is THE switch. Nothing else decides which courier takes a new order.
//
// It talks to the live store over its own settings API, reading ADMIN_KEY out
// of .env so the key never appears in a command you type or in your shell
// history. It never touches the database directly.
//
// Three things worth knowing before you use it:
//
//   • It only affects NEW parcels. A parcel already created stays with the
//     courier that created it, forever. There is no way to move a box that
//     is already out.
//   • The change takes up to 60 seconds to reach every server.
//   • `off` is a real undo. Switch it off and the very next order goes to
//     Ecotrack exactly as it does today.

import { readFileSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.CURIO_API ?? "https://stirring-marigold-3dd8e9.netlify.app";
const ENABLED = "carrier.zrEnabled";
const WILAYAS = "carrier.zrWilayas";

// ZR has no rate and no office in these four, so they can never move.
// Illizi, Tindouf, Bordj Badji Mokhtar, Djanet.
const NEVER = new Set(["33", "37", "50", "56"]);

const NAMES: Record<string, string> = {
  "16": "Alger", "31": "Oran", "09": "Blida", "25": "Constantine", "19": "Setif",
  "15": "Tizi Ouzou", "06": "Bejaia", "35": "Boumerdes", "42": "Tipaza", "13": "Tlemcen",
  "23": "Annaba", "05": "Batna", "27": "Mostaganem", "02": "Chlef", "44": "Ain Defla",
};

const WRONG_KEY = [
  "",
  "  The store refused the key (401).",
  "",
  "  The key in website/store/.env is the one this machine uses for local work.",
  "  The LIVE store has its own copy, and the two drifted apart when the key",
  "  was rotated after the security audit.",
  "",
  "  Get the live one from Netlify → the curio-store site → Site configuration",
  "  → Environment variables → ADMIN_KEY, then run this with it in front:",
  "",
  "      $env:CURIO_ADMIN_KEY='paste-it-here'; npx tsx scripts/zr-switch.ts status",
  "",
  "  Close that terminal tab afterwards so the key does not sit in your history.",
  "",
].join("\n");

function adminKey(): string {
  // An env var wins, so the live key never has to be written into a file.
  const fromEnv = process.env.CURIO_ADMIN_KEY?.trim();
  if (fromEnv) return fromEnv;

  const env = readFileSync(join(process.cwd(), ".env"), "utf8");
  const m = env.match(/^\s*ADMIN_KEY\s*=\s*(.+)$/m);
  const key = m?.[1]?.trim().replace(/^["']|["']$/g, "");
  if (!key) throw new Error("ADMIN_KEY is not in website/store/.env — run this from that folder.");
  return key;
}

async function readSettings(key: string): Promise<Record<string, string>> {
  const res = await fetch(`${BASE}/api/settings`, {
    headers: { "x-admin-key": key },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 401) throw new Error(WRONG_KEY);
  if (!res.ok) throw new Error(`Could not read settings (${res.status}).`);
  return (await res.json()).settings ?? {};
}

async function write(key: string, k: string, v: string): Promise<void> {
  const res = await fetch(`${BASE}/api/settings`, {
    method: "PUT",
    headers: { "x-admin-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ key: k, value: v }),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 401) throw new Error(WRONG_KEY);
  if (!res.ok) throw new Error(`Failed to save ${k} (${res.status}). Nothing was changed.`);
}

function describe(s: Record<string, string>): void {
  const on = ["1", "true", "yes", "on"].includes((s[ENABLED] ?? "").trim().toLowerCase());
  const raw = (s[WILAYAS] ?? "").trim();
  console.log(`\n  ZR Express is ${on ? "ON" : "OFF"}`);
  if (!on) {
    console.log("  Every new order goes to Ecotrack.\n");
    if (raw) console.log(`  (a wilaya list is saved but idle: ${raw})\n`);
    return;
  }
  if (raw === "*") {
    console.log("  EVERY wilaya, except Illizi, Tindouf, Bordj Badji Mokhtar and Djanet.\n");
    return;
  }
  const codes = raw.split(/[,\s]+/).filter(Boolean).map((c) => c.padStart(2, "0"));
  if (!codes.length) {
    console.log("  …but no wilayas are listed, so everything still goes to Ecotrack.\n");
    return;
  }
  console.log(`  ${codes.length} wilaya(s) on ZR:`);
  for (const c of codes.sort()) console.log(`    ${c}  ${NAMES[c] ?? ""}`);
  console.log("  Everywhere else goes to Ecotrack.\n");
}

async function main(): Promise<void> {
  const [cmd, arg] = process.argv.slice(2);
  const key = adminKey();

  if (!cmd || cmd === "status") {
    describe(await readSettings(key));
    console.log("  on 16      put Alger on ZR");
    console.log("  on 16,09   put Alger and Blida on ZR");
    console.log("  off        everything back to Ecotrack\n");
    return;
  }

  if (cmd === "off") {
    await write(key, ENABLED, "0");
    console.log("\n  ZR is OFF. Every new order goes to Ecotrack.");
    console.log("  Parcels already with ZR stay with ZR — that is correct, they have the boxes.");
    console.log("  Give it 60 seconds to reach every server.\n");
    return;
  }

  if (cmd === "on") {
    if (!arg) {
      console.error("\n  Which wilayas? e.g.  npx tsx scripts/zr-switch.ts on 16\n");
      process.exit(1);
    }
    const codes = arg.split(/[,\s]+/).filter(Boolean).map((c) => c.trim().padStart(2, "0"));
    const blocked = codes.filter((c) => NEVER.has(c));
    const good = codes.filter((c) => !NEVER.has(c));

    if (blocked.length) {
      console.log(`\n  Skipping ${blocked.join(", ")} — ZR has no rate and no office there.`);
    }
    if (!good.length) {
      console.error("  Nothing left to switch on.\n");
      process.exit(1);
    }

    console.log("\n  BEFORE:");
    describe(await readSettings(key));

    await write(key, WILAYAS, good.join(","));
    await write(key, ENABLED, "1");

    console.log("  AFTER:");
    describe(await readSettings(key));
    console.log("  Give it 60 seconds, then place ONE real order there and watch it.");
    console.log("  To undo:  npx tsx scripts/zr-switch.ts off\n");
    return;
  }

  console.error(`\n  Don't know "${cmd}". Use: status | on <wilayas> | off\n`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exitCode = 1;
});

// Is the ZR work actually ready to go out?
//
//   npx tsx scripts/zr-preflight.ts
//
// Run this from website/store before you push anything. It checks the things
// that would break the site quietly rather than loudly — a new file left out
// of git, a database column the code expects and the database has not got,
// a credential that has expired.
//
// It only reads. It changes nothing, deploys nothing, and never prints a key.

import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Status = "pass" | "fail" | "warn";
const rows: { status: Status; title: string; detail: string }[] = [];
const add = (status: Status, title: string, detail: string) => rows.push({ status, title, detail });

const ROOT = process.cwd();
const sh = (cmd: string): string => {
  try {
    return execSync(cmd, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return "";
  }
};

// ── 1. the three columns the new code writes ──────────────────
const schema = readFileSync(join(ROOT, "prisma/schema.prisma"), "utf8");

/** One model, start to closing brace. A fixed-length slice silently cut the
 *  Order model in half and reported a column that was there as missing. */
function modelBlock(name: string): string {
  const start = schema.search(new RegExp(`^model ${name}\\s*\\{`, "m"));
  if (start < 0) return "";
  const end = schema.indexOf("\n}", start);
  return schema.slice(start, end < 0 ? schema.length : end);
}
const orderBlock = modelBlock("Order");
const parcelBlock = modelBlock("ParcelTracking");
const wantCols: [string, string, boolean][] = [
  ["Order.carrier", "carrier", /^\s*carrier\s+String\?/m.test(orderBlock)],
  ["Order.officeHubId", "officeHubId", /^\s*officeHubId\s+String\?/m.test(orderBlock)],
  ["ParcelTracking.carrier", "carrier", /^\s*carrier\s+String\?/m.test(parcelBlock)],
];
const missingCols = wantCols.filter(([, , ok]) => !ok).map(([n]) => n);
add(
  missingCols.length ? "fail" : "pass",
  "The three new database columns are in the schema",
  missingCols.length ? `missing: ${missingCols.join(", ")}` : wantCols.map(([n]) => n).join(" · ")
);

// ── 2. every new file is actually tracked by git ──────────────
const untracked = sh("git ls-files --others --exclude-standard src/ prisma/")
  .split("\n").map((s) => s.trim()).filter(Boolean);
add(
  untracked.length ? "fail" : "pass",
  "Every file the site needs is tracked by git",
  untracked.length
    ? `${untracked.length} file(s) would be left behind:\n       ${untracked.slice(0, 14).join("\n       ")}` +
      `\n       → git add ${untracked.length > 6 ? "src/lib/carrier src/lib/courier-name.ts src/data" : untracked.join(" ")}`
    : "nothing untracked under src/ or prisma/"
);

// ── 3. what is about to be pushed ─────────────────────────────
const branch = sh("git branch --show-current");
const ahead = sh("git rev-list --count @{u}..HEAD") || "?";
const dirty = sh("git status --porcelain").split("\n").filter(Boolean).length;
add(
  branch === "main" ? "pass" : "warn",
  "On the branch that deploys",
  `branch "${branch || "?"}" · ${ahead} commit(s) ahead of GitHub · ${dirty} uncommitted change(s)`
);

// ── 4. the data files the code reads at runtime ───────────────
const dataFiles = ["zr-territories.json", "zr-offices.json", "zr-prices.json", "zr-workflow.json", "ecotrack-offices.json"];
const missingData = dataFiles.filter((f) => !existsSync(join(ROOT, "src/data", f)));
let communes = 0, wilayas = 0, hubs = 0;
if (!missingData.includes("zr-territories.json")) {
  const t = JSON.parse(readFileSync(join(ROOT, "src/data/zr-territories.json"), "utf8")).wilayas ?? {};
  wilayas = Object.keys(t).length;
  for (const w of Object.values(t) as { communes?: object; hubs?: object }[]) {
    communes += Object.keys(w.communes ?? {}).length;
    hubs += Object.keys(w.hubs ?? {}).length;
  }
}
add(
  missingData.length ? "fail" : communes > 1500 ? "pass" : "fail",
  "The ZR address map is built",
  missingData.length
    ? `missing: ${missingData.join(", ")}`
    : `${wilayas} wilayas · ${communes} communes · ${hubs} pickup points`
);

// ── 5. credentials present locally, and not expiring soon ─────
const envPath = join(ROOT, ".env");
// Annotated: without it the ?? [] branch is never[], so .includes(string)
// is a type error - and this file is type-checked by the build now that it
// is in git.
const envNames: string[] = existsSync(envPath)
  ? (readFileSync(envPath, "utf8").match(/^[A-Z_]+(?==)/gm) ?? [])
  : [];
const needed = ["ZR_API_KEY", "ZR_TENANT_ID", "ECOTRACK_TOKEN", "ADMIN_KEY", "DATABASE_URL"];
const absent = needed.filter((n) => !envNames.includes(n));
add(
  absent.length ? "fail" : "pass",
  "Local credentials are present",
  absent.length ? `not in .env: ${absent.join(", ")}` : `${needed.join(" · ")} (values never read or printed)`
);

const EXPIRES = new Date("2027-11-23");
const daysLeft = Math.round((EXPIRES.getTime() - Date.now()) / 86_400_000);
add(
  daysLeft > 60 ? "pass" : "warn",
  "The ZR key is still valid",
  `expires ${EXPIRES.toISOString().slice(0, 10)} — ${daysLeft} days left`
);

// ── 6. the code compiles ──────────────────────────────────────
const tscRaw = (() => {
  try {
    execSync("npx tsc --noEmit", { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return "";
  } catch (e) {
    return String((e as { stdout?: string }).stdout ?? "");
  }
})();
const srcErrors = tscRaw.split("\n").filter((l) => /^src\//.test(l) && !/^src\/generated/.test(l));
add(
  srcErrors.length ? "fail" : "pass",
  "The code compiles",
  srcErrors.length ? srcErrors.slice(0, 5).join("\n       ") : "no type errors in src/"
);

// ── 7. the behaviour checks ───────────────────────────────────
for (const [label, file] of [
  ["Money and status checks pass", "scripts/verify-zr-money.ts"],
] as [string, string][]) {
  let out = "";
  let ok = true;
  try {
    out = execSync(`npx tsx ${file}`, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    ok = false;
    out = String((e as { stdout?: string }).stdout ?? "");
  }
  const fails = out.split("\n").filter((l) => l.startsWith("FAIL")).length;
  add(ok && fails === 0 ? "pass" : "fail", label, fails ? `${fails} check(s) failed — run: npx tsx ${file}` : "all checks passed");
}

// ── report ────────────────────────────────────────────────────
const mark = { pass: "  OK  ", fail: " FAIL ", warn: " NOTE " };
console.log("\n  ZR EXPRESS — READY TO DEPLOY?\n  " + "-".repeat(56));
for (const r of rows) {
  console.log(`\n ${mark[r.status]} ${r.title}`);
  console.log(`       ${r.detail}`);
}

const failed = rows.filter((r) => r.status === "fail").length;
const warned = rows.filter((r) => r.status === "warn").length;
console.log("\n  " + "-".repeat(56));
if (failed) {
  console.log(`\n  ${failed} thing(s) must be fixed before you push.\n`);
} else {
  console.log(`\n  Everything checks out${warned ? ` (${warned} note${warned > 1 ? "s" : ""} above)` : ""}.`);
  console.log("  Next: push the DATABASE first (npm run db:push), wait for it to");
  console.log("  finish, and only then push the code to GitHub.\n");
}
process.exitCode = failed ? 1 : 0;

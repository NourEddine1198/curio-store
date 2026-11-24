// Adds the 8 ركّبني product rows to the LIVE database. Deploy step 1b.
//
// Only ever INSERTS (ON CONFLICT DO NOTHING): it never changes or deletes a
// row that already exists, so running it twice is harmless.
//
//   DATABASE_URL="<live neon url>" node scripts/insert-rakibni-products.mjs \
//       --algeria 1980 --animals 1990 --vehicles 1985 [--inactive] --yes
//
// The three numbers are the boxes PHYSICALLY ON THE SHELF per world (not the
// print order). Sets and pairs hold no stock of their own (0): selling one
// takes the boxes from the world counters (src/lib/product-composition.ts).
// --inactive inserts them switched off (turn on later in /products-admin).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { neon } from "@neondatabase/serverless";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf("--" + k); return i === -1 ? null : args[i + 1]; };
const url = process.env.DATABASE_URL || "";
if (!/neon\.tech/.test(url)) { console.error("Refusing: DATABASE_URL is not a Neon address."); process.exit(1); }

const stock = { "rakibni-algeria": opt("algeria"), "rakibni-animals": opt("animals"), "rakibni-vehicles": opt("vehicles") };
for (const [slug, v] of Object.entries(stock)) {
  if (v === null || !/^\d+$/.test(v)) { console.error(`Missing or bad --${slug.replace("rakibni-", "")} <boxes on the shelf>`); process.exit(1); }
}
const active = !args.includes("--inactive");
const dir = dirname(fileURLToPath(import.meta.url));
const products = JSON.parse(readFileSync(resolve(dir, "rakibni-products.json"), "utf8")).products;

console.log("About to insert (existing slugs are left alone):");
for (const p of products) console.log(`  ${p.slug.padEnd(30)} ${String(p.price).padStart(5)} DA  stock ${stock[p.slug] ?? 0}  ${active ? "active" : "INACTIVE"}`);
if (!args.includes("--yes")) { console.log("\nDry run. Add --yes to write."); process.exit(0); }

const sql = neon(url);
for (const p of products) {
  const id = "c" + randomBytes(12).toString("hex");
  const s = Number(stock[p.slug] ?? 0);
  const r = await sql.query(
    `INSERT INTO "Product" (id, slug, name, "nameEn", price, "compareAt", images, stock, active, "createdAt", "updatedAt")
     VALUES ($1,$2,$3,$4,$5,$6,'{}',$7,$8,now(),now())
     ON CONFLICT (slug) DO NOTHING RETURNING slug`,
    [id, p.slug, p.name, p.nameEn, p.price, p.compareAt, s, active]
  );
  console.log(r.length ? `  added   ${p.slug}` : `  exists  ${p.slug} (left as it is)`);
}
const rows = await sql.query(`SELECT slug, price, "compareAt", stock, active FROM "Product" WHERE slug LIKE 'rakibni-%' ORDER BY slug`);
console.table(rows);

// After the carrier schema change: are the rows still there, and do the new
// columns really exist and read as empty on every old order?
import "dotenv/config";
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }) });

async function main() {
  const orders = await db.order.count();
  const tracking = await db.parcelTracking.count();
  const payouts = await db.courierPayout.count();
  const stamped = await db.order.count({ where: { carrier: { not: null } } });
  const hubs = await db.order.count({ where: { officeHubId: { not: null } } });
  const visitors = await db.splitVisitor.count();
  const newest = await db.order.findFirst({
    orderBy: { createdAt: "desc" },
    select: { orderNumber: true, carrier: true, officeHubId: true, splitTest: true, wilayaCode: true },
  });
  console.log("Order            ", orders);
  console.log("ParcelTracking   ", tracking);
  console.log("CourierPayout    ", payouts);
  console.log("SplitVisitor     ", visitors, "(new table)");
  console.log("orders stamped   ", stamped, "(must be 0 - nothing has been written yet)");
  console.log("orders with hub  ", hubs, "(must be 0)");
  console.log("newest order     ", JSON.stringify(newest));
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });

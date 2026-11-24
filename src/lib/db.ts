import { PrismaClient } from "@/generated/prisma/client";
import { PrismaNeonHttp } from "@prisma/adapter-neon";
import { PrismaPg } from "@prisma/adapter-pg";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

// A throwaway Postgres on this computer, for testing anything that WRITES
// (placing an order, moving stock) without touching the live shop. It speaks
// the ordinary Postgres protocol rather than Neon's HTTP one, so it needs the
// plain pg adapter. Taken only when LOCAL_TEST_DB=1 is set and the database
// address is this machine; Netlify never sets it.
//
// Production runs on Neon HTTP, which has NO transactions. The pg adapter
// would happily run them, letting code pass here and then fail live — so
// this copy refuses them exactly the way production does.
class LocalPgLikeNeonHttp extends PrismaPg {
  async connect() {
    const adapter = await super.connect();
    adapter.startTransaction = () =>
      Promise.reject(new Error("Transactions are not supported in HTTP mode"));
    return adapter;
  }
}

function createClient() {
  if (process.env.LOCAL_TEST_DB === "1") {
    const url = process.env.DATABASE_URL || "";
    if (!/^postgres(ql)?:\/\/[^/]*@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
      throw new Error("LOCAL_TEST_DB=1 needs a localhost DATABASE_URL — refusing to guess");
    }
    // max 1: the local test server takes one connection at a time.
    return new PrismaClient({ adapter: new LocalPgLikeNeonHttp({ connectionString: url, max: 1 }) });
  }
  const adapter = new PrismaNeonHttp(process.env.DATABASE_URL!, { arrayMode: false, fullResults: true });
  return new PrismaClient({ adapter });
}

export const db = globalForPrisma.prisma || createClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;

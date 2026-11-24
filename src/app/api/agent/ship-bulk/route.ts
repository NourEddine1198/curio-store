import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { agentFromRequest, ownsOrder } from "@/lib/agent-guard";
import { carrierForOrder, getCarrier } from "@/lib/carrier";
import { courierNameAr, toCourierAr, fellBackNoteAr } from "@/lib/courier-name";
import type { CarrierId, CreateResult, OrderWithItems } from "@/lib/carrier";

// POST /api/agent/ship-bulk { orderNumbers: number[] }
// Sends several CONFIRMED orders to their courier in one go (before the
// pickup). Agent-authenticated.
//
// ── WHY THIS IS NOT A SIMPLE LOOP ──
// ZR caps bulk parcel creates at 10 a minute per account, so our client
// sleeps 6.5 seconds between them. One call per order meant 20 orders took
// 130 seconds against a 10-second serverless timeout: the agent's page died
// halfway, some parcels existed and some did not, and nothing said which.
//
// So: check every order first, group what is left by the courier that will
// take it, and hand each courier its whole group at once where it can take
// one (ZR can; Ecotrack is looped, which is what it wants anyway).

// ZR's bulk throttle can hold a request 6.5s before the call even starts.
// On the default budget the function dies with the parcel already created
// and the order looking untried, which invites a re-send and a second box.
export const maxDuration = 60;
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const MAX_BATCH = 60;

type Row = { orderNumber: number; ok: boolean; trackingCode?: string; error?: string };

export async function POST(request: NextRequest) {
  const agent = agentFromRequest(request);
  if (!agent) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let nums: number[] = [];
  try {
    const body = await request.json();
    nums = Array.isArray(body?.orderNumbers)
      ? body.orderNumbers.map((n: unknown) => parseInt(String(n), 10)).filter((n: number) => !isNaN(n))
      : [];
  } catch { /* fall through */ }
  if (!nums.length) return NextResponse.json({ error: "ما اخترتيش حتى طلب" }, { status: 400 });
  if (nums.length > MAX_BATCH) {
    return NextResponse.json({ error: `برشة! ابعثي ${MAX_BATCH} كحد أقصى في المرة` }, { status: 400 });
  }
  // Each order number once. A repeat in the list would otherwise be built
  // into the same bulk call twice — two real boxes against one payment.
  nums = Array.from(new Set(nums));

  const agentRow = await db.agent.findUnique({ where: { id: agent.id }, select: { name: true } });
  const agentName = agentRow?.name || "agent";

  const results: Row[] = [];
  // Which courier takes each order, decided once, up front.
  const groups = new Map<CarrierId, OrderWithItems[]>();
  // Which of them were meant for ZR and could not go. The grouping below
  // keeps only the courier it settled on, so this is the one place the
  // fallback is still known.
  const fellBack = new Map<string, string>();

  // ── pass 1: every reason an order cannot go, before anything is sent ──
  for (const num of nums) {
    try {
      const order = await db.order.findUnique({
        where: { orderNumber: num },
        include: { items: { include: { product: { select: { name: true } } } } },
      });
      if (!order) { results.push({ orderNumber: num, ok: false, error: "غير موجود" }); continue; }
      if (!ownsOrder(agent.id, order)) { results.push({ orderNumber: num, ok: false, error: "ماشي تاعك" }); continue; }
      if (!["CONFIRMED", "PROCESSING"].includes(order.status)) {
        results.push({ orderNumber: num, ok: false, error: "ماشي مأكد" });
        continue;
      }
      // Already has a parcel. Without this a re-send puts a second box in the
      // field against one payment and orphans the first tracking code.
      if (order.trackingCode) { results.push({ orderNumber: num, ok: false, error: "عندو كود تتبع من قبل" }); continue; }

      const choice = await carrierForOrder(order);
      if (choice.fellBack) fellBack.set(order.id, choice.reason ?? "");
      const list = groups.get(choice.carrier.id);
      if (list) list.push(order as OrderWithItems);
      else groups.set(choice.carrier.id, [order as OrderWithItems]);
    } catch (e) {
      console.error(`ship-bulk #${num} lookup error:`, e);
      results.push({ orderNumber: num, ok: false, error: "مشكل تقني" });
    }
  }

  // ── pass 2: send, one group per courier ──
  for (const [carrierId, orders] of Array.from(groups)) {
    const carrier = getCarrier(carrierId);

    let created: Record<number, CreateResult>;
    if (carrier.createParcels) {
      created = await carrier.createParcels(orders);
    } else {
      created = {};
      for (const o of orders) {
        try {
          created[o.orderNumber] = await carrier.createParcel(o);
        } catch (e) {
          console.error(`ship-bulk #${o.orderNumber} create error:`, e);
          created[o.orderNumber] = { success: false, error: "مشكل تقني" };
        }
      }
    }

    // ── pass 3: record what happened, one order at a time ──
    for (const o of orders) {
      const r = created[o.orderNumber] ?? {
        success: false,
        error: "ما وصلناش جواب على هذا الطلب — شوفي في لوحة الموصّل قبل ما تعاودي",
      };
      try {
        if (!r.success) {
          // A refusal has to leave a mark, or "the courier said no" is
          // indistinguishable from "nobody ever tried".
          await db.orderEvent.create({
            data: {
              orderId: o.id, kind: "system", actor: agentName,
              note: `فشل الإرسال ${toCourierAr(carrierId)} — ${r.error || "سبب غير معروف"}`,
            },
          });
          results.push({ orderNumber: o.orderNumber, ok: false, error: r.error || "فشل" });
          continue;
        }

        if (!r.trackingCode) {
          // "Created, but here is no tracking number" is not a success we can
          // use. Marking it SHIPPED with a null code hides it from the sync,
          // from finance and from the follow-up board for good.
          await db.orderEvent.create({
            data: {
              orderId: o.id, kind: "system", actor: agentName,
              note: `${courierNameAr(carrierId)} قبل الكولي بلا ما يعطينا كود تتبع — شوفيه في لوحتهم`,
            },
          });
          results.push({
            orderNumber: o.orderNumber, ok: false,
            error: "تبعث بلا كود تتبع — شوفيه في لوحة الموصّل",
          });
          continue;
        }

        const data: Record<string, unknown> = {
          status: "SHIPPED", shippedAt: new Date(), carrier: carrierId,
          trackingCode: r.trackingCode,
        };
        data.webhookPayload = r.rawResponse as never;
        await db.order.update({ where: { orderNumber: o.orderNumber }, data });
        await db.orderEvent.create({
          data: {
            orderId: o.id, kind: "status", status: "SHIPPED", actor: agentName,
            note:
              (r.trackingCode
                ? `${courierNameAr(carrierId)} — ${r.trackingCode}`
                : courierNameAr(carrierId)) +
              (fellBack.has(o.id) ? fellBackNoteAr(fellBack.get(o.id)) : ""),
          },
        });
        results.push({ orderNumber: o.orderNumber, ok: true, trackingCode: r.trackingCode });
      } catch (e) {
        // The parcel may well exist at the courier even though we failed to
        // write it down. Say so instead of reporting a clean failure.
        console.error(`ship-bulk #${o.orderNumber} record error:`, e);
        results.push({
          orderNumber: o.orderNumber, ok: false,
          error: "تبعث للموصّل لكن ما قدرناش نسجّلوه — شوفيه في لوحة الموصّل",
        });
      }
    }
  }

  // Back in the order she picked them, not the order we sent them.
  const byNum = new Map(results.map((r) => [r.orderNumber, r]));
  const ordered = nums.map((n) => byNum.get(n)).filter(Boolean) as Row[];

  const sent = ordered.filter((r) => r.ok).length;
  return NextResponse.json({ success: true, sent, failed: ordered.length - sent, results: ordered });
}

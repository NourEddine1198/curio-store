# The carrier door

Built 17 Nov 2026. **Nothing in the store uses this yet — it is inert on purpose.**

## What it is

Today eleven screens and jobs import `lib/ecotrack.ts` directly. This folder puts a
door in front of that, with two couriers behind it, so the country can move from
Ecotrack to ZR Express **one batch of wilayas at a time** and move back in one click.

```
src/lib/carrier/
  types.ts              the contract every carrier must satisfy
  index.ts              the only thing callers import
  routing.ts            which carrier for which order
  ecotrack-adapter.ts   Ecotrack, unchanged, behind the contract
  zrexpress-adapter.ts  ZR Express, mapped into our shapes
  zr-client.ts          ZR's HTTP, headers, rate limits, phone format
  zr-territories.ts     our wilaya/commune names → ZR's UUIDs
```

Ecotrack's shapes (`ParcelDetail`, `ParcelComment`, …) are the shared language, because
the Suivi board and the tracking sync already speak it. ZR maps **into** them. That is
the whole trick: the carrier changes, the rest of the building does not notice.

## The two ways in

```ts
import { carrierForNewParcel, carrierHolding } from "@/lib/carrier";

// shipping something for the FIRST time — routed by wilaya
const c = await carrierForNewParcel(order.wilayaCode);
const res = await c.createParcel(order);
// then store BOTH:  trackingCode: res.trackingCode,  carrier: c.id

// anything about a parcel that ALREADY EXISTS — always its creator
await carrierHolding(order).fetchParcelDetails([order.trackingCode]);
```

Getting these the wrong way round means asking ZR about an Ecotrack tracking code.
The parcel then looks dead, and nobody finds out until a customer calls.

## Why it is not wired up yet

Wiring the call sites means writing `order.carrier` when a parcel is created.
That column is in `schema.prisma` but **not in the production database**, and the
house rule here is: *DB push BEFORE store code.* Pushing touches production, so
that is Nounouti's call, not mine.

### Order of operations when you do wire it

1. `npx prisma db push` (adds the nullable `carrier` column — additive, no data loss)
2. `npx prisma generate`
3. Re-point the call sites below
4. Deploy
5. Only then create the settings rows

Doing 3 before 1 breaks every order.

### Call sites to re-point

| File | Swap to |
|---|---|
| `api/orders/[n]/ship` | `carrierForNewParcel` + stamp `carrier` |
| `api/agent/orders/[n]/ship` | `carrierForNewParcel` + stamp `carrier` |
| `api/agent/ship-bulk` | `carrierForNewParcel` + stamp `carrier` |
| `api/agent/orders/[n]/parcel` | `carrierHolding` |
| `api/agent/orders/[n]/parcel-edit` | `carrierHolding` |
| `api/agent/orders/[n]/parcel-return` | `carrierHolding` |
| `api/finance/hand-delivery` | `carrierHolding` |
| `lib/tracking-sync.ts` | `carrierHolding`, grouped by carrier |

`api/sync/delivery` and `api/dashboard` stay on Ecotrack for now — they read the whole
Ecotrack account for money reconciliation and there is no equivalent call on ZR yet.

## Turning ZR on

Two rows in `SiteSetting`, both absent by default, which is why everything goes to
Ecotrack today:

| key | value | meaning |
|---|---|---|
| `carrier.zrEnabled` | `1` / `0` | master switch |
| `carrier.zrWilayas` | `31,25,19` or `*` | which wilayas go to ZR |

Cached 60s in process; call `invalidateCarrierRouting()` after writing either.

Illizi (33), Tindouf (37), Bordj Badji Mokhtar (50) and Djanet (56) are hardcoded to
**never** go to ZR — they are not on ZR's rate table at all, and a careless `*` must
not strand a customer there.

## The office picker (decided 23 Nov)

The checkout asks for a **commune** and we choose the office. On Ecotrack that was
roughly one office per commune so it never mattered. ZR puts three offices inside
Oran commune alone, and Oran is now the only pickup commune in that wilaya — so a
customer near Canastel was being sent to Maraval without being asked.

Nounouti's call: **the customer picks the office.** Four things follow.

1. **`src/data/zr-offices.json`** — built. 83 pickup points across 52 wilayas, each
   with its Arabic name (`مكتب مارافال`), commune, address, hours, phone and GPS.
2. **A second new column: `officeHubId String?`** on Order, alongside `carrier`.
   Goes in the SAME `db push`. Without it we are back to matching names at ship time.
3. **`/api/delivery` must serve the office list per carrier.** A wilaya still on
   Ecotrack has to keep showing Ecotrack's communes — if it hands a customer a ZR
   office id, Ecotrack cannot use it. The endpoint reads the routing settings and
   serves whichever list is live for that wilaya.
4. **The ZR adapter then uses `order.officeHubId` directly** instead of
   `resolveDesk(wilaya, commune)`. Name matching for stop desk disappears entirely,
   which also removes a whole class of failure.

Coverage, for the record: Ecotrack shows 105 pickup communes today, a commune-based
ZR checkout would show 81, the office picker shows all 83. Six wilayas have no ZR
pickup point at all — 33, 37, 50 and 56 are not served, 54 and 57 are home-only.

## What is still missing before a real parcel can be created

1. **`src/data/zr-territories.json` is empty.** Until it is built from
   `POST /territories/search` and `POST /hubs/search`, every ZR parcel fails with a
   readable "not mapped" error. That is deliberate — loud, not silent.
2. **The "Prêt à expédier" state id.** A new ZR parcel lands in *Commande reçue* and
   the hub will not collect it. We confirm orders ourselves, so ours should be ready
   immediately — either pass `stateId` on create or call `POST /parcels/bulk-state`.
3. **`askParcelReturn` throws `CarrierUnsupported` on ZR.** They model returns as a
   state change or a refund parcel; which one we want is a business decision.
4. **The office list.** ZR's pickup network is not Ecotrack's — in Alger only 3 of our
   15 pickup communes survive. The checkout list must be rebuilt from ZR's hubs before
   any stop-desk order is routed there.

## Things learned the hard way, already handled here

- `POST /parcels` returns **no tracking number**; `POST /parcels/bulk` does. We create
  everything through bulk, even one parcel.
- Bulk is capped at **10 calls/minute for the whole account** — `throttleBulk()` spaces
  them ~6.5s.
- Phones must be `+213…`. `toInternationalDZ()` refuses anything it cannot parse rather
  than guessing, because a parcel with a bad number is worse than one we did not send.
- The API key **expires** (365 days max). A 401 says so in plain words.
- ZR's `situation` uses the same French phrases as Ecotrack ("Ne répond pas 1"), so it
  is mapped into `comments` and the Suivi board's Darija alerts keep working.

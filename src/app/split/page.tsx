"use client";

// Owner screen — the ركّبني split tests (page A vs page B), and since 8 Dec
// 2026 the one-price page, read against them.
// Admin-key login (shared with the other owner screens). Read-only.
// Numbers come from /api/split/results; the verdict rules were agreed before
// the test started (launch playbook, lesson 2c) and live in that route.

import { useCallback, useEffect, useState } from "react";

const ADMIN_KEY_STORAGE = "curio-admin-key";

type Side = {
  variant: string;
  visitors: number; visits: number;
  orders: number; junk: number; cancelled: number; waiting: number;
  confirmed: number; delivered: number; returned: number;
  confirmedMix: { singles: number; duos: number; sets: number };
  boxesConfirmed: number; revenueConfirmed: number; profitEstimate: number;
  profitPer100: number | null; boxesPer100: number | null; ordersPer100: number | null;
};
type Steps = Record<StepKey, number>;
type FunnelSide = {
  variant: string; visitors: number; steps: Steps;
  firstPlan: Record<string, number>; sections: Record<string, number>;
  feeIfPressed: number | null; feeIfLeft: number | null;
  errors: { text: string; count: number }[]; ordersInShop: number;
};
type Funnel = {
  since: string | null; sinceFrom: "auto" | "param" | "none";
  sections?: string[]; // the page's sections top to bottom (page v2 has the offers third)
  sides: FunnelSide[];
  ads: { ad: string | null; campaign: string | null; variant: string; visitors: number; steps: Steps }[];
};
type Results = {
  test: string; startedAt: string | null; days: number;
  costs: Record<string, number>;
  rules: { minDays: number; minConfirmedPerPage: number; winGap: number };
  sides: Side[];
  verdict: { ready: boolean; winner: string | null; gapPct: number | null; message: string };
  funnel?: Funnel;
};

// The funnel, top to bottom. Every row counts the same visitors, so the drop
// from one row to the next is where people left.
type StepKey = "stayed" | "order" | "plan" | "form" | "wilaya" | "press" | "placed";
// "side" = not a gate: the full set is already selected when the page opens,
// so a visitor can order without ever tapping an offer. The row after it is
// compared with the row before it.
const STEPS: { key: StepKey; label: string; short: string; side?: boolean }[] = [
  { key: "stayed", label: "Stayed 3+ seconds", short: "Stayed" },
  { key: "order", label: "Reached the offers", short: "Offers" },
  { key: "plan", label: "Tapped an offer (optional: the set is pre-selected)", short: "Tapped", side: true },
  { key: "form", label: "Started the form", short: "Form" },
  { key: "wilaya", label: "Chose a wilaya (delivery fee appears)", short: "Wilaya" },
  { key: "press", label: "Pressed «أكّد الطلب»", short: "Pressed" },
  { key: "placed", label: "Order placed (thank-you screen)", short: "Placed" },
];
const SECTIONS: { key: string; label: string }[] = [
  { key: "top", label: "Top (prices visible)" },
  { key: "how", label: "How it works" },
  { key: "worlds", label: "The worlds" },
  { key: "why", label: "Why ركّبني" },
  { key: "gift", label: "Gift sheets" },
  { key: "order", label: "Offers + form" },
  { key: "faq", label: "Questions" },
  { key: "box", label: "Bottom (the box)" },
];
const PLAN_LABEL: Record<string, string> = { one: "1 world", two: "2 worlds", set: "Full set" };

const da = (v: number | null) => (v == null ? "—" : v.toLocaleString("en") + " DA");
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 + "%" : "—");

const TESTS: { key: string; label: string }[] = [
  { key: "rakibni-one", label: "One price 1,900 (from 8 Dec)" },
  { key: "rakibni-back", label: "Saw an old price, came back (counted apart)" },
  { key: "rakibni-price", label: "Price test: 2,200 vs 1,600 (ended 8 Dec)" },
  { key: "rakibni-carry", label: "Seen before the price test (counted apart)" },
  { key: "rakibni-launch", label: "First test: A vs ladder (ended 30 Nov)" },
  { key: "rakibni-warm", label: "Past buyers (warm door, outside the tests)" },
];

const OFFER_A = "1 world 2,200 · full collection 4,400 (3rd world free)";
const OFFER_B2 = "1 world 1,600 · full collection 3,200 (3rd world free)";
const OFFER_ONE = "1 world 1,900 · full collection 3,800 (3rd world free)";
const OFFER: Record<string, Record<string, string>> = {
  "rakibni-one": { A: OFFER_ONE },
  "rakibni-back": { A: OFFER_ONE + " — saw 2,200 before", B: OFFER_ONE + " — saw 1,600 before" },
  "rakibni-price": { A: OFFER_A, B: OFFER_B2 },
  "rakibni-carry": { A: OFFER_A, B: OFFER_B2 },
  "rakibni-launch": { A: OFFER_A, B: "Ladder: 1 world 2,200 · 2 worlds 3,900 · full set 4,900" },
  "rakibni-warm": { A: OFFER_ONE + " (4,400 before 8 Dec)" },
};

// The column heading. Only the real A/B tests have "pages"; the others are
// one page, split by what the visitor saw before.
const SIDE: Record<string, Record<string, string>> = {
  "rakibni-one": { A: "Everyone (one price)" },
  "rakibni-back": { A: "Saw page A (2,200) before", B: "Saw page B (1,600) before" },
  "rakibni-warm": { A: "Past buyers" },
};

const n = (v: number | null | undefined) => (v == null ? "—" : v.toLocaleString("en"));

export default function SplitResults() {
  const [adminKey, setAdminKey] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [loginError, setLoginError] = useState(false);
  const [test, setTest] = useState(TESTS[0].key);
  const [data, setData] = useState<Results | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const s = window.sessionStorage.getItem(ADMIN_KEY_STORAGE);
    if (s) setAdminKey(s);
  }, []);

  const load = useCallback(async (key: string, which: string) => {
    setLoading(true); setError("");
    try {
      const res = await fetch("/api/split/results?test=" + encodeURIComponent(which), {
        headers: { "x-admin-key": key }, cache: "no-store",
      });
      if (res.status === 401) { setLoginError(true); window.sessionStorage.removeItem(ADMIN_KEY_STORAGE); setAdminKey(""); return; }
      const j = await res.json();
      if (!res.ok) { setError(j.error || "Something went wrong"); return; }
      setData(j);
    } catch { setError("Could not load the results"); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { if (adminKey) load(adminKey, test); }, [adminKey, test, load]);

  function login() {
    const k = keyInput.trim(); if (!k) return;
    setLoginError(false); window.sessionStorage.setItem(ADMIN_KEY_STORAGE, k); setAdminKey(k);
  }

  if (!adminKey) {
    return (
      <div className="sp-login">
        <div className="sp-card">
          <h1>Curio — ركّبني split test</h1>
          <input type="password" placeholder="Admin key" value={keyInput}
            onChange={(e) => setKeyInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && login()} />
          {loginError && <div className="sp-err">Wrong key</div>}
          <button onClick={login}>Open</button>
        </div>
        <style jsx global>{styles}</style>
      </div>
    );
  }

  const started = data?.startedAt ? new Date(data.startedAt).toLocaleDateString("en-GB") : "—";

  return (
    <div className="sp-page"><div className="sp-wrap">
      <header className="sp-head">
        <div>
          <h1>ركّبني — which offer page earns more?</h1>
          <span className="sp-sub">First visitor: {started} · {data ? data.days : 0} days running</span>
        </div>
        <button className="sp-ghost" onClick={() => load(adminKey, test)}>↻ Refresh</button>
      </header>

      <div className="sp-tabs">
        {TESTS.map((t) => (
          <button key={t.key} className={t.key === test ? "on" : ""} onClick={() => setTest(t.key)}>{t.label}</button>
        ))}
      </div>

      {error && <div className="sp-err sp-banner">{error}</div>}
      {loading && !data && <div className="sp-info">Loading…</div>}

      {data && (
        <>
          {data.verdict.message && (
            <div className={"sp-verdict" + (data.verdict.ready ? " ready" : "")}>{data.verdict.message}</div>
          )}

          <div className="sp-grid">
            {data.sides.map((s) => (
              <section className="sp-side" key={s.variant}>
                <h2>{SIDE[data.test]?.[s.variant] || "Page " + s.variant}</h2>
                <p className="sp-offer">{OFFER[data.test]?.[s.variant]}</p>
                <div className="sp-big">
                  <span>Profit per 100 visitors (estimate, before ads)</span>
                  <b>{n(s.profitPer100)} DA</b>
                </div>
                <table>
                  <tbody>
                    <tr><td>Visitors (people)</td><td>{n(s.visitors)}</td></tr>
                    <tr><td>Page loads</td><td>{n(s.visits)}</td></tr>
                    <tr><td>Orders placed</td><td>{n(s.orders)} <small>({n(s.ordersPer100)} per 100)</small></td></tr>
                    <tr><td>…still waiting for the call</td><td>{n(s.waiting)}</td></tr>
                    <tr><td>…confirmed</td><td><b>{n(s.confirmed)}</b></td></tr>
                    <tr><td>…cancelled / expired</td><td>{n(s.cancelled)}</td></tr>
                    <tr><td>…delivered / returned</td><td>{n(s.delivered)} / {n(s.returned)}</td></tr>
                    <tr><td>Junk (wrong number, duplicate)</td><td>{n(s.junk)}</td></tr>
                    <tr><td>Confirmed: full sets · 2 worlds · 1 world</td><td>{s.confirmedMix.sets} · {s.confirmedMix.duos} · {s.confirmedMix.singles}</td></tr>
                    <tr><td>Boxes confirmed</td><td>{n(s.boxesConfirmed)} <small>({n(s.boxesPer100)} per 100)</small></td></tr>
                    <tr><td>Product revenue, confirmed</td><td>{n(s.revenueConfirmed)} DA</td></tr>
                    <tr><td>Estimated profit, confirmed</td><td>{n(s.profitEstimate)} DA</td></tr>
                  </tbody>
                </table>
              </section>
            ))}
          </div>

          <p className="sp-note">
            How it is judged (agreed before the test): at least {data.rules.minDays} days AND about{" "}
            {data.rules.minConfirmedPerPage} confirmed orders on each page; a page earning {Math.round(data.rules.winGap * 100)}%+
            more per 100 visitors wins; a closer result is a tie, and a tie goes to A. Profit uses the playbook&apos;s
            costs: box {data.costs.box} DA · gift sheets {data.costs.giftSheets} DA per set · confirmation {data.costs.confirmation} DA ·
            packing {data.costs.packing} DA · {Math.round(data.costs.returnRate * 100)}% returns at {data.costs.returnFee} DA.
            Delivery is left out (the customer pays it) and so are ads (the same ad feeds both pages).
          </p>

          {data.funnel && <FunnelView f={data.funnel} />}
        </>
      )}
      <style jsx global>{styles}</style>
    </div></div>
  );
}

// ── Where people stop: the order page's drop-off, per version and per ad ──
function FunnelView({ f }: { f: Funnel }) {
  if (!f.since) {
    return (
      <section className="sp-funnel">
        <h2>Where people stop</h2>
        <p className="sp-note">No visitor has reported a step yet. The funnel starts with the first visit after the step tracking went live.</p>
      </section>
    );
  }
  const since = new Date(f.since).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
  return (
    <section className="sp-funnel">
      <h2>Where people stop</h2>
      <p className="sp-sub">
        Visitors first seen since <b>{since}</b>
        {f.sinceFrom === "auto" ? ", when step tracking went live" : " (set with ?since=)"}. &ldquo;Kept&rdquo; is the
        share of the row above who got this far: where it drops is where people left.
      </p>

      <div className="sp-scroll">
        <table className="sp-ft">
          <thead>
            <tr><th>Step</th>{f.sides.map((s) => <th key={s.variant}>Page {s.variant}</th>)}</tr>
          </thead>
          <tbody>
            <tr><td>Visitors</td>{f.sides.map((s) => <td key={s.variant}><b>{n(s.visitors)}</b></td>)}</tr>
            {STEPS.map((st, i) => (
              <tr key={st.key} className={st.side ? "sp-sideRow" : ""}>
                <td>{st.label}</td>
                {f.sides.map((s) => {
                  let j = i - 1;
                  while (j >= 0 && STEPS[j].side) j--;
                  const prev = j < 0 ? s.visitors : s.steps[STEPS[j].key];
                  return (
                    <td key={s.variant}>
                      <b>{n(s.steps[st.key])}</b> <span className="sp-pc">{pct(s.steps[st.key], s.visitors)}</span>
                      <small> · {pct(s.steps[st.key], prev)} kept</small>
                    </td>
                  );
                })}
              </tr>
            ))}
            <tr className="sp-check">
              <td>Check: orders the shop received since then</td>
              {f.sides.map((s) => <td key={s.variant}>{n(s.ordersInShop)}</td>)}
            </tr>
          </tbody>
        </table>
      </div>

      <div className="sp-grid sp-grid-sm">
        <section className="sp-side">
          <h3>How far down they scrolled</h3>
          <table><tbody>
            {(f.sections || SECTIONS.map((sec) => sec.key)).map((key) => (
              <tr key={key}>
                <td>{SECTIONS.find((sec) => sec.key === key)?.label || key}</td>
                {f.sides.map((s) => <td key={s.variant}>{s.variant}: {pct(s.sections[key] || 0, s.visitors)}</td>)}
              </tr>
            ))}
          </tbody></table>
        </section>
        <section className="sp-side">
          <h3>Their first tap, and the delivery fee</h3>
          <table><tbody>
            {Object.keys(PLAN_LABEL).map((p) => (
              <tr key={p}>
                <td>First tap: {PLAN_LABEL[p]}</td>
                {f.sides.map((s) => <td key={s.variant}>{s.variant}: {n(s.firstPlan[p] || 0)}</td>)}
              </tr>
            ))}
            <tr>
              <td>Average fee on screen, those who pressed</td>
              {f.sides.map((s) => <td key={s.variant}>{s.variant}: {da(s.feeIfPressed)}</td>)}
            </tr>
            <tr>
              <td>…those who saw a fee and left</td>
              {f.sides.map((s) => <td key={s.variant}>{s.variant}: {da(s.feeIfLeft)}</td>)}
            </tr>
          </tbody></table>
          {f.sides.some((s) => s.errors.length > 0) && (
            <>
              <h3>Pressed, never ordered: the last message they saw</h3>
              {f.sides.map((s) => s.errors.length > 0 && (
                <ul className="sp-errs" key={s.variant}>
                  {s.errors.map((e) => <li key={e.text}><b>{s.variant}</b> × {e.count} — <span dir="rtl">{e.text}</span></li>)}
                </ul>
              ))}
            </>
          )}
        </section>
      </div>

      <h3 className="sp-h3">Per ad (utm_content = the Meta ad id)</h3>
      <div className="sp-scroll">
        <table className="sp-ft sp-ads">
          <thead>
            <tr><th>Ad</th><th>Page</th><th>Visitors</th>{STEPS.slice(1).map((st) => <th key={st.key}>{st.short}</th>)}</tr>
          </thead>
          <tbody>
            {f.ads.map((a) => (
              <tr key={(a.ad || "") + a.variant}>
                <td>{a.ad || <i>no ad tag</i>}{a.campaign && <small><br />{a.campaign}</small>}</td>
                <td>{a.variant}</td>
                <td><b>{n(a.visitors)}</b></td>
                {STEPS.slice(1).map((st) => (
                  <td key={st.key}>{n(a.steps[st.key])} <small>{pct(a.steps[st.key], a.visitors)}</small></td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const styles = `
  /* The store's layout is right-to-left and dark; this owner screen is in English. */
  .sp-page{min-height:100vh;background:#fbf6ec;direction:ltr;text-align:left}
  .sp-wrap{max-width:980px;margin:0 auto;padding:20px 16px 70px;font-family:system-ui,"Segoe UI",Tahoma,sans-serif;color:#161310}
  .sp-login{min-height:100vh;display:grid;place-items:center;background:#fbf6ec;font-family:system-ui,sans-serif;direction:ltr}
  .sp-card{background:#fff;border:2px solid #161310;border-radius:18px;box-shadow:6px 6px 0 #161310;padding:28px;width:min(92vw,360px);text-align:center}
  .sp-card h1{font-size:1.2rem;margin:0 0 14px}
  .sp-card input{width:100%;border:2px solid #161310;border-radius:10px;padding:12px;font-size:1rem;margin-bottom:12px}
  .sp-card button{cursor:pointer;font-weight:800;background:#00a6e6;color:#fff;border:2px solid #161310;border-radius:10px;padding:12px 18px;font-size:1rem;box-shadow:3px 3px 0 #161310;width:100%}
  .sp-err{color:#ec2c24;font-weight:700}
  .sp-banner{background:#fdeeee;border:2px solid #ec2c24;border-radius:10px;padding:10px 14px;margin:10px 0}
  .sp-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;border-bottom:2px solid #161310;padding-bottom:12px;margin-bottom:14px}
  .sp-head h1{font-size:1.35rem;margin:0}
  .sp-sub{color:#675b4c;font-size:.82rem}
  .sp-ghost{cursor:pointer;font-weight:800;background:#fff;border:2px solid #161310;border-radius:9px;padding:8px 12px;font-size:.85rem}
  .sp-tabs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
  .sp-tabs button{cursor:pointer;border:2px solid #161310;border-radius:999px;background:#fff;padding:7px 14px;font-weight:700;font-size:.85rem}
  .sp-tabs button.on{background:#161310;color:#fff}
  .sp-info{color:#675b4c;padding:24px 0;text-align:center}
  .sp-verdict{border:2px solid #161310;border-radius:14px;background:#fff6d6;padding:14px 16px;font-weight:800;margin-bottom:16px;box-shadow:4px 4px 0 #161310}
  .sp-verdict.ready{background:#eaf7e6}
  .sp-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px}
  .sp-side{border:2px solid #161310;border-radius:16px;background:#fffdf7;box-shadow:4px 4px 0 #161310;padding:16px}
  .sp-side h2{margin:0;font-size:1.3rem}
  .sp-offer{color:#675b4c;font-size:.85rem;margin:4px 0 12px}
  .sp-big{border:2px solid #161310;border-radius:12px;background:#eaf4fb;padding:12px 14px;margin-bottom:12px}
  .sp-big span{display:block;font-size:.8rem;color:#675b4c;font-weight:700}
  .sp-big b{font-size:2rem;line-height:1.1}
  .sp-side table{width:100%;border-collapse:collapse;font-size:.9rem}
  .sp-side td{padding:7px 4px;border-bottom:1px solid #e7dcc6}
  .sp-side td:last-child{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  .sp-side small{color:#675b4c}
  .sp-note{color:#675b4c;font-size:.82rem;margin-top:16px;line-height:1.55}
  .sp-funnel{margin-top:30px;border-top:2px solid #161310;padding-top:16px}
  .sp-funnel h2{font-size:1.3rem;margin:0 0 4px}
  .sp-funnel h3{font-size:1rem;margin:0 0 8px}
  .sp-funnel .sp-sub{display:block;margin-bottom:12px;line-height:1.5}
  .sp-h3{margin:18px 0 8px !important}
  .sp-scroll{overflow-x:auto;border:2px solid #161310;border-radius:14px;background:#fffdf7;box-shadow:4px 4px 0 #161310;margin-bottom:16px}
  .sp-ft{width:100%;border-collapse:collapse;font-size:.88rem}
  .sp-ft th{text-align:left;background:#161310;color:#fff;padding:8px 10px;white-space:nowrap}
  .sp-ft td{padding:7px 10px;border-bottom:1px solid #e7dcc6;font-variant-numeric:tabular-nums;vertical-align:top}
  .sp-ft td small{color:#675b4c}
  .sp-ft .sp-pc{font-weight:800;color:#0077a8}
  .sp-ft .sp-check td,.sp-ft .sp-sideRow td{color:#675b4c;font-style:italic}
  .sp-ads td{white-space:nowrap}
  .sp-grid-sm{margin-bottom:16px}
  .sp-grid-sm .sp-side td:last-child{white-space:nowrap}
  .sp-errs{margin:0 0 10px;padding-left:18px;font-size:.85rem}
  .sp-errs li{margin:3px 0}
`;

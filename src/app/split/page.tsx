"use client";

// Owner screen — the ركّبني launch split test, page A vs page B.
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
type Results = {
  test: string; startedAt: string | null; days: number;
  costs: Record<string, number>;
  rules: { minDays: number; minConfirmedPerPage: number; winGap: number };
  sides: Side[];
  verdict: { ready: boolean; winner: string | null; gapPct: number | null; message: string };
};

const TESTS: { key: string; label: string }[] = [
  { key: "rakibni-launch", label: "Launch test (A vs B)" },
  { key: "rakibni-warm", label: "Past buyers (warm door, outside the test)" },
];

const OFFER: Record<string, string> = {
  A: "1 world 2,200 · full collection 4,400 (3rd world free)",
  B: "Ladder: 1 world 2,200 · 2 worlds 3,900 · full set 4,900",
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
          {data.sides.length === 2 && (
            <div className={"sp-verdict" + (data.verdict.ready ? " ready" : "")}>{data.verdict.message}</div>
          )}

          <div className="sp-grid">
            {data.sides.map((s) => (
              <section className="sp-side" key={s.variant}>
                <h2>Page {s.variant}</h2>
                <p className="sp-offer">{OFFER[s.variant]}</p>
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
        </>
      )}
      <style jsx global>{styles}</style>
    </div></div>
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
`;

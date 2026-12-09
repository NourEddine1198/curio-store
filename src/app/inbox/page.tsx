"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { webmOpusToOgg } from "@/lib/ogg-opus";
import { MAX_UPLOAD_BYTES, sniffOutgoing } from "@/lib/wa-outgoing";

// ─── The WhatsApp Inbox ─────────────────────────────────────
// Every customer message to Curio's WhatsApp number lands here (the Meta
// webhook saves it), next to the delivery updates we sent them and their
// orders. Reply in the browser while WhatsApp's 24-hour window is open.
// Same admin key as the Command Center.
//
// Mobile first: list → thread → back. On a wide screen both sit side by side.
// Refreshes itself every minute while the tab is in front, and pauses after
// 10 minutes with nobody touching it: every refresh wakes the database, and
// Neon bills for awake time (an inbox left open on a desk all day adds up).

const ADMIN_KEY_STORAGE = "curio-admin-key";
const POLL_MS = 60_000;
const IDLE_MS = 10 * 60_000;

interface ConvRow {
  phone: string;
  local: string;
  name: string | null;
  lastMessageAt: string;
  lastPreview: string | null;
  lastDirection: string | null;
  unread: number;
  windowOpen: boolean;
}
interface Msg {
  id: string;
  direction: "in" | "out";
  type: string;
  body: string | null;
  mediaId?: string | null;
  mimeType?: string | null;
  status: string;
  error: string | null;
  templateName?: string | null;
  sentBy: string | null;
  createdAt: string;
  /** when a send started (a delivery update may sit queued for hours first) */
  claimedAt?: string | null;
}
interface OrderRow {
  orderNumber: number;
  status: string;
  createdAt: string;
  wilayaName: string;
  deliveryType: string;
  trackingCode: string | null;
  carrier: string | null;
  total: number;
  products: string;
}
interface Thread {
  phone: string;
  local: string;
  name: string | null;
  windowEndsAt: string | null;
  messages: Msg[];
  orders: OrderRow[];
}
interface Status {
  mode: "off" | "test" | "on";
  kinds: string[];
  /** kinds that carry the ZR office's number (WHATSAPP_OFFICE_PHONE_KINDS); empty = off */
  officeKinds?: string[];
  config: { whatsappKeys: boolean; appSecret: boolean; verifyToken: boolean; testPhone: boolean; telegram: boolean };
  week: Record<string, number>;
  lastFailed: { template: string | null; error: string | null; at: string; orderNumber: number | null }[];
  lastInboundAt: string | null;
}

const KIND_LABEL: Record<string, string> = {
  delivery_picked_up: "Delivery update: picked up",
  delivery_out_for_delivery: "Delivery update: out for delivery",
  delivery_ready_for_pickup: "Delivery update: ready at the office",
  delivery_problem: "Delivery update: problem",
  delivery_completed: "Delivery update: delivered",
  delivery_out_for_delivery_office: "Delivery update: out for delivery (office number)",
  delivery_ready_for_pickup_office: "Delivery update: ready at the office (office number)",
  delivery_problem_office: "Delivery update: problem (office number)",
};

// Algiers is UTC+1 all year.
function algiers(d: string | Date): Date {
  return new Date(new Date(d).getTime() + 3600_000);
}
function fmtTime(d: string): string {
  const a = algiers(d);
  const now = algiers(new Date());
  const hm = `${String(a.getUTCHours()).padStart(2, "0")}:${String(a.getUTCMinutes()).padStart(2, "0")}`;
  const sameDay = a.toISOString().slice(0, 10) === now.toISOString().slice(0, 10);
  if (sameDay) return hm;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${a.getUTCDate()} ${months[a.getUTCMonth()]} ${hm}`;
}
function hoursLeft(until: string): string {
  const ms = new Date(until).getTime() - Date.now();
  if (ms <= 0) return "closed";
  const h = Math.floor(ms / 3600_000);
  const m = Math.floor((ms % 3600_000) / 60_000);
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

export default function InboxPage() {
  const [adminKey, setAdminKey] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [loginError, setLoginError] = useState(false);

  const [convs, setConvs] = useState<ConvRow[] | null>(null);
  const [unreadThreads, setUnreadThreads] = useState(0);
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const [status, setStatus] = useState<Status | null>(null);
  const [showStatus, setShowStatus] = useState(false);
  const [error, setError] = useState("");

  const [openPhone, setOpenPhone] = useState<string | null>(null);
  const [thread, setThread] = useState<Thread | null>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");

  const [paused, setPaused] = useState(false);
  // The chat on screen RIGHT NOW. A slow answer for a chat you already left
  // must never be shown (you would read one customer and write to another).
  const openPhoneRef = useRef<string | null>(null);
  const pickThread = useCallback((p: string | null) => {
    openPhoneRef.current = p;
    setOpenPhone(p);
  }, []);
  const lastActivityRef = useRef(Date.now());
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const lastCountRef = useRef(0);

  const api = useCallback(
    async (path: string, init?: RequestInit) => {
      const res = await fetch(path, {
        ...init,
        headers: { ...(init?.headers || {}), "x-admin-key": adminKey },
        cache: "no-store",
      });
      if (res.status === 401) {
        window.sessionStorage.removeItem(ADMIN_KEY_STORAGE);
        setAdminKey("");
        setLoginError(true);
        throw new Error("unauthorized");
      }
      return res;
    },
    [adminKey]
  );

  const loadList = useCallback(async () => {
    try {
      const res = await api(`/api/inbox/conversations${filter === "unread" ? "?filter=unread" : ""}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      setConvs(j.conversations);
      setUnreadThreads(j.unreadThreads);
      setError("");
    } catch (e) {
      if ((e as Error).message !== "unauthorized") setError("Could not load the inbox. " + (e as Error).message);
    }
  }, [api, filter]);

  const loadStatus = useCallback(async () => {
    try {
      const res = await api("/api/inbox/status");
      if (res.ok) setStatus(await res.json());
    } catch {
      /* the strip just stays empty */
    }
  }, [api]);

  const loadThread = useCallback(
    async (phone: string, quiet = false) => {
      if (!quiet) setThreadLoading(true);
      try {
        const res = await api(`/api/inbox/conversations/${phone}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j: Thread & { unread: number } = await res.json();
        if (openPhoneRef.current !== phone) return; // you moved to another chat meanwhile
        setThread(j);
        if (j.unread > 0) {
          // Only what this page actually shows counts as read.
          const newest = j.messages.length ? j.messages[j.messages.length - 1].createdAt : null;
          const r = await api(`/api/inbox/conversations/${phone}/read`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ seenUpTo: newest }),
          });
          const left = r.ok ? ((await r.json().catch(() => ({}))) as { unread?: number }).unread ?? 0 : j.unread;
          setConvs((cs) => cs?.map((c) => (c.phone === phone ? { ...c, unread: left } : c)) ?? cs);
        }
      } catch (e) {
        if ((e as Error).message !== "unauthorized" && openPhoneRef.current === phone) {
          setError("Could not open the conversation. " + (e as Error).message);
        }
      } finally {
        if (!quiet) setThreadLoading(false);
      }
    },
    [api]
  );

  // login
  useEffect(() => {
    const saved = window.sessionStorage.getItem(ADMIN_KEY_STORAGE);
    if (saved) setAdminKey(saved);
  }, []);
  useEffect(() => {
    if (!adminKey) return;
    loadList();
    loadStatus();
  }, [adminKey, loadList, loadStatus]);

  // open a thread
  useEffect(() => {
    setThread(null);
    setDraft("");
    setSendError("");
    lastCountRef.current = 0;
    if (adminKey && openPhone) loadThread(openPhone);
  }, [openPhone, adminKey, loadThread]);

  // keep the newest message in view when new ones arrive
  useEffect(() => {
    const n = thread?.messages.length ?? 0;
    if (n !== lastCountRef.current) {
      lastCountRef.current = n;
      bottomRef.current?.scrollIntoView({ block: "end" });
    }
  }, [thread]);

  // refresh while the tab is in front and someone is using it
  useEffect(() => {
    if (!adminKey) return;
    const refresh = () => {
      loadList();
      if (openPhone) loadThread(openPhone, true);
    };
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastActivityRef.current > IDLE_MS) {
        setPaused(true);
        return;
      }
      refresh();
    };
    // Any click, key or coming back to the tab = someone is here: resume.
    const activity = () => {
      if (document.visibilityState !== "visible") return;
      const wasIdle = Date.now() - lastActivityRef.current > IDLE_MS;
      lastActivityRef.current = Date.now();
      if (wasIdle) {
        setPaused(false);
        refresh();
      }
    };
    const id = window.setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", activity);
    window.addEventListener("pointerdown", activity);
    window.addEventListener("keydown", activity);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", activity);
      window.removeEventListener("pointerdown", activity);
      window.removeEventListener("keydown", activity);
    };
  }, [adminKey, openPhone, loadList, loadThread]);

  function tryLogin() {
    if (!keyInput.trim()) return;
    window.sessionStorage.setItem(ADMIN_KEY_STORAGE, keyInput.trim());
    setLoginError(false);
    setAdminKey(keyInput.trim());
  }
  function logout() {
    window.sessionStorage.removeItem(ADMIN_KEY_STORAGE);
    setAdminKey("");
    setConvs(null);
    setThread(null);
    pickThread(null);
  }

  async function send() {
    const phone = openPhone;
    if (!phone || !draft.trim() || sending) return;
    // If you switch chats while it sends, its outcome stays in ITS thread
    // (the bubble says sent / failed / unclear) and nothing lands in the new chat.
    const here = () => openPhoneRef.current === phone;
    setSending(true);
    setSendError("");
    try {
      const res = await api(`/api/inbox/conversations/${phone}/reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: draft.trim() }),
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.ok) {
        if (here()) setDraft("");
        loadList();
      } else if (!here()) {
        /* reported in its own thread */
      } else if (j.error === "window_closed") {
        setSendError(j.message);
      } else if (j.uncertain || (res.status >= 500 && j.ok === undefined && !j.error)) {
        // WhatsApp (or the server) did not answer in time: it MAY have gone
        // out. The draft is kept, but sending it again could send it twice.
        setSendError(
          "Unclear if it was sent: WhatsApp did not answer in time. It may already be on the customer's phone, so sending again could send it twice."
        );
      } else {
        setSendError(`Not sent: ${j.error || `HTTP ${res.status}`}`);
      }
      await loadThread(phone, true);
    } catch (e) {
      // The request itself broke on the way: we can't know if it went out.
      if ((e as Error).message !== "unauthorized" && here()) {
        setSendError("Unclear if it was sent (" + (e as Error).message + "). Reload the conversation before trying again.");
      }
    } finally {
      setSending(false);
    }
  }

  // ─── LOGIN ───
  if (!adminKey) {
    return (
      <div className="ib" dir="ltr">
        <Style />
        <div className="ib-login">
          <div className="ib-card ib-login-card">
            <div className="ib-logo">Curio</div>
            <h1>WhatsApp Inbox</h1>
            <p className="ib-muted">Enter your admin key (same as the Command Center).</p>
            <input
              className="ib-input"
              type="password"
              placeholder="Admin key"
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && tryLogin()}
              autoFocus
            />
            {loginError && <div className="ib-err">Wrong key, try again.</div>}
            <button className="ib-btn ib-primary ib-wfull" onClick={tryLogin}>
              Open the inbox
            </button>
          </div>
        </div>
      </div>
    );
  }

  // The reply box only shows once the open chat's OWN thread is on screen.
  const threadShown = !!thread && thread.phone === openPhone;
  const windowOpen = threadShown && !!thread?.windowEndsAt && new Date(thread.windowEndsAt).getTime() > Date.now();
  const modeLabel = status ? (status.mode === "on" ? "Updates ON" : status.mode === "test" ? "Updates TEST" : "Updates OFF") : "…";

  return (
    <div className="ib" dir="ltr">
      <Style />
      <header className="ib-bar">
        <div className="ib-bar-l">
          <span className="ib-brand">Curio</span>
          <span className="ib-bar-sub">WhatsApp Inbox</span>
          {unreadThreads > 0 && <span className="ib-pill ib-pill-hot">{unreadThreads} unread</span>}
          {paused && <span className="ib-pill ib-paused">auto-refresh paused: click anywhere</span>}
        </div>
        <div className="ib-bar-r">
          <button className={`ib-chip ib-mode-${status?.mode ?? "off"}`} onClick={() => setShowStatus((s) => !s)}>
            {modeLabel}
          </button>
          <button className="ib-btn ib-sm ib-dark" onClick={() => { loadList(); loadStatus(); if (openPhone) loadThread(openPhone, true); }}>
            Refresh
          </button>
          <button className="ib-btn ib-sm ib-dark" onClick={logout}>Log out</button>
        </div>
      </header>

      {showStatus && status && <StatusPanel s={status} api={api} onSent={() => { loadList(); loadStatus(); }} />}
      {error && <div className="ib-err ib-mx">{error}</div>}

      <div className={`ib-main ${openPhone ? "ib-has-thread" : ""}`}>
        {/* ── the list ── */}
        <aside className="ib-list">
          <div className="ib-tabs">
            <button className={`ib-tab ${filter === "all" ? "on" : ""}`} onClick={() => setFilter("all")}>All</button>
            <button className={`ib-tab ${filter === "unread" ? "on" : ""}`} onClick={() => setFilter("unread")}>
              Unread{unreadThreads ? ` (${unreadThreads})` : ""}
            </button>
          </div>
          {!convs && <div className="ib-empty ib-muted">Loading…</div>}
          {convs && convs.length === 0 && (
            <div className="ib-empty ib-muted">
              {filter === "unread" ? "Nothing unread." : "No messages yet. When a customer writes to the WhatsApp number, the chat appears here."}
            </div>
          )}
          {convs?.map((c) => (
            <button
              key={c.phone}
              className={`ib-row ${openPhone === c.phone ? "on" : ""} ${c.unread ? "unread" : ""}`}
              onClick={() => pickThread(c.phone)}
            >
              <div className="ib-row-top">
                <span className="ib-row-name" dir="auto">{c.name || c.local}</span>
                <span className="ib-row-time">{fmtTime(c.lastMessageAt)}</span>
              </div>
              <div className="ib-row-bot">
                <span className="ib-row-prev" dir="auto">
                  {c.lastDirection === "out" && <span className="ib-muted">You: </span>}
                  {c.lastPreview || ""}
                </span>
                {c.unread > 0 && <span className="ib-badge">{c.unread}</span>}
              </div>
              <div className="ib-row-meta">
                {c.name && <span>{c.local}</span>}
                {c.windowOpen && <span className="ib-open">can reply</span>}
              </div>
            </button>
          ))}
        </aside>

        {/* ── the thread ── */}
        <section className="ib-thread">
          {!openPhone && <div className="ib-empty ib-muted ib-pick">Pick a conversation on the left.</div>}
          {openPhone && (
            <>
              <div className="ib-th-head">
                <button className="ib-btn ib-sm ib-back" onClick={() => pickThread(null)}>Back</button>
                <div className="ib-th-who">
                  <b dir="auto">{thread?.name || thread?.local || "…"}</b>
                  <span className="ib-muted">
                    {thread?.local}
                    {thread && (
                      <>
                        {" · "}
                        <a href={`tel:${thread.local}`}>call</a>
                      </>
                    )}
                  </span>
                </div>
                <span className={`ib-pill ${windowOpen ? "ib-pill-ok" : ""}`}>
                  {windowOpen ? `Reply window: ${hoursLeft(thread!.windowEndsAt!)}` : "Window closed"}
                </span>
              </div>

              {thread && thread.orders.length > 0 && (
                <div className="ib-orders">
                  {thread.orders.map((o) => (
                    <div key={o.orderNumber} className="ib-order">
                      <b>#{o.orderNumber}</b>
                      <span className={`ib-st ib-st-${o.status}`}>{o.status.replace(/_/g, " ").toLowerCase()}</span>
                      <span dir="auto">{o.products}</span>
                      <span className="ib-muted">
                        {o.total.toLocaleString("en")} DA · <span dir="auto">{o.wilayaName}</span> · {o.deliveryType === "OFFICE" ? "office" : "home"}
                        {o.trackingCode ? ` · ${o.trackingCode}` : ""}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {thread && thread.orders.length === 0 && (
                <div className="ib-orders ib-muted">No order found for this number.</div>
              )}

              <div className="ib-msgs">
                {threadLoading && !thread && <div className="ib-empty ib-muted">Loading…</div>}
                {thread?.messages.map((m) => (
                  <Bubble key={m.id} m={m} adminKey={adminKey} />
                ))}
                <div ref={bottomRef} />
              </div>

              <div className="ib-compose">
                {sendError && <div className="ib-err">{sendError}</div>}
                {!threadShown ? null : windowOpen ? (
                  <>
                  <MediaTools
                    key={openPhone}
                    phone={openPhone}
                    api={api}
                    busy={sending}
                    setBusy={setSending}
                    setError={setSendError}
                    onSent={() => {
                      loadThread(openPhone, true);
                      loadList();
                    }}
                  />
                  <div className="ib-compose-row">
                    <textarea
                      className="ib-input ib-textarea"
                      dir="auto"
                      rows={2}
                      placeholder="Write a reply…"
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) send();
                      }}
                    />
                    <button className="ib-btn ib-primary" disabled={sending || !draft.trim()} onClick={send}>
                      {sending ? "Sending…" : "Send"}
                    </button>
                  </div>
                  </>
                ) : (
                  <div className="ib-closed">
                    The 24-hour window is closed. WhatsApp only lets us write to this customer again after they message us.
                    Call them instead{thread ? <> (<a href={`tel:${thread.local}`}>{thread.local}</a>)</> : null}.
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

const SAMPLE_LABEL: Record<string, string> = {
  picked_up: "picked up",
  out_for_delivery: "out for delivery",
  ready_for_pickup: "ready at the office",
  problem: "problem",
  delivered: "delivered",
};

function StatusPanel({ s, api, onSent }: { s: Status; api: (path: string, init?: RequestInit) => Promise<Response>; onSent: () => void }) {
  const [busy, setBusy] = useState(false);
  const [busyOffice, setBusyOffice] = useState(false);
  const [result, setResult] = useState<{ error?: string; results?: { kind: string; ok: boolean; error?: string }[] } | null>(null);
  const flag = (ok: boolean, label: string) => (
    <span className={ok ? "ib-good" : "ib-bad"}>{ok ? "✓" : "✗"} {label}</span>
  );
  async function sendSamples(office = false) {
    if (busy) return;
    const ask = office
      ? "Send the 3 office-number updates to the TEST phone? (Meta must have approved them, or they fail.)"
      : "Send one of each of the 5 delivery updates to the TEST phone?";
    if (!window.confirm(ask)) return;
    setBusy(true);
    setBusyOffice(office);
    setResult(null);
    try {
      const res = await api(office ? "/api/inbox/samples?office=1" : "/api/inbox/samples", { method: "POST" });
      const j = await res.json().catch(() => ({}));
      setResult(res.ok ? { results: j.results } : { error: j.error || `HTTP ${res.status}` });
      onSent();
    } catch (e) {
      if ((e as Error).message !== "unauthorized") setResult({ error: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ib-card ib-status">
      <div className="ib-status-row">
        <b>Delivery updates:</b>
        <span>
          {s.mode === "on" ? "ON: customers get them" : s.mode === "test" ? "TEST: only the test phone gets them" : "OFF: nothing is sent"}
        </span>
        <span className="ib-muted">({s.kinds.length === 5 ? "all 5 messages" : s.kinds.join(", ")})</span>
      </div>
      <div className="ib-status-row">
        <b>ZR office number:</b>
        <span>{s.officeKinds?.length ? `ON for ${s.officeKinds.join(", ")} (offices with a checked number)` : "OFF: the messages say «هو اللي راح يعيطلك» as before"}</span>
      </div>
      <div className="ib-status-row">
        {flag(s.config.whatsappKeys, "WhatsApp keys")}
        {flag(s.config.appSecret, "App secret (doorbell lock)")}
        {flag(s.config.verifyToken, "Verify token")}
        {flag(s.config.testPhone, "Test phone")}
        {flag(s.config.telegram, "Telegram alerts")}
      </div>
      <div className="ib-status-row">
        <b>Last 7 days:</b>
        <span>{s.week.sent ?? 0} sent</span>
        <span className={s.week.failed ? "ib-bad" : ""}>{s.week.failed ?? 0} failed</span>
        {(s.week.unknown ?? 0) > 0 && <span className="ib-s-unknown">{s.week.unknown} unclear</span>}
        <span>{s.week.skipped ?? 0} skipped</span>
        <span>{s.week.queued ?? 0} waiting</span>
        <span className="ib-muted">Last customer message: {s.lastInboundAt ? fmtTime(s.lastInboundAt) : "never"}</span>
      </div>
      {s.lastFailed.length > 0 && (
        <div className="ib-fails">
          {s.lastFailed.map((f, i) => (
            <div key={i} className="ib-muted">
              {fmtTime(f.at)} · {f.orderNumber ? `#${f.orderNumber} · ` : ""}{f.template ?? "reply"} · {f.error}
            </div>
          ))}
        </div>
      )}
      <div className="ib-samples">
        <button className="ib-btn ib-sm" disabled={busy || !s.config.whatsappKeys || !s.config.testPhone} onClick={() => sendSamples()}>
          {busy && !busyOffice ? "Sending…" : "Send all 5 sample updates to the test phone"}
        </button>
        <button className="ib-btn ib-sm" disabled={busy || !s.config.whatsappKeys || !s.config.testPhone} onClick={() => sendSamples(true)}>
          {busy && busyOffice ? "Sending…" : "Send the 3 office-number samples"}
        </button>
        <span className="ib-muted">Checks every message&apos;s words, driver line and map pin before customers get them. Test phone only.</span>
        {result?.error && <div className="ib-err">{result.error}</div>}
        {result?.results && (
          <ul>
            {result.results.map((r) => (
              <li key={r.kind} className={r.ok ? "ib-good" : "ib-bad"}>
                {r.ok ? "✓ accepted:" : "✗"} {SAMPLE_LABEL[r.kind] ?? r.kind}
                {r.ok ? "" : `: ${r.error}`}
              </li>
            ))}
          </ul>
        )}
        {result?.results?.some((r) => r.ok) && (
          <span className="ib-muted">
            Accepted means WhatsApp took it, not that it arrived. If one never reaches the test phone, open that chat here:
            a later failure shows in red with WhatsApp&apos;s reason.
          </span>
        )}
      </div>
    </div>
  );
}

// ─── Voice notes and files ──────────────────────────────────
// "Voice note" records the microphone and sends a real WhatsApp voice note
// (the one with the mic icon and the wave). WhatsApp only takes Ogg/Opus with
// ONE channel for that; Chrome records WebM/Opus, so the recording is
// repacked into Ogg right here (same sound, nothing re-encoded) and mixed
// down to one channel on the way in. A phone browser that can only record
// MP4 (iPhone Safari) still sends, as an ordinary audio file.
// "File" sends a PDF, a JPG/PNG photo or an MP3/M4A/OGG file.
// Sending follows the text-reply rules: nothing is retried by itself, and an
// unclear send asks before going again.

const MAX_VOICE_MS = 3 * 60_000;
// WhatsApp shows the voice-note play button only up to 512 KB: at 16 kbps
// (what WhatsApp itself uses for speech) 3 minutes is ~360 KB.
const VOICE_BITRATE = 16_000;
const FILE_TYPES = ".pdf,.jpg,.jpeg,.png,.mp3,.m4a,.aac,.ogg,application/pdf,image/jpeg,image/png,audio/mpeg,audio/mp4,audio/aac,audio/ogg";

interface Recording {
  stream: MediaStream;
  ctx: AudioContext | null;
  mr: MediaRecorder;
  chunks: Blob[];
  timer: number;
  started: number;
  cancelled: boolean;
}
interface Attachment {
  file: File;
  kind: "voice" | "file";
  waType: "audio" | "image" | "document";
  /** goes as a mic-icon voice note */
  voice: boolean;
  url: string;
}

/** Microphone off, audio engine closed. Safe to call twice. */
function stopMic(r: Pick<Recording, "stream" | "ctx" | "timer">) {
  window.clearInterval(r.timer);
  r.stream.getTracks().forEach((t) => t.stop());
  if (r.ctx && r.ctx.state !== "closed") r.ctx.close().catch(() => {});
}

function MediaTools({
  phone,
  api,
  busy,
  setBusy,
  setError,
  onSent,
}: {
  phone: string;
  api: (path: string, init?: RequestInit) => Promise<Response>;
  busy: boolean;
  setBusy: (b: boolean) => void;
  setError: (s: string) => void;
  onSent: () => void;
}) {
  const [phase, setPhase] = useState<"idle" | "starting" | "rec" | "prep">("idle");
  const [att, setAtt] = useState<Attachment | null>(null);
  const [caption, setCaption] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const [unclear, setUnclear] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const recRef = useRef<Recording | null>(null);
  // false once you leave this chat: from then on nothing here touches the
  // screen (a late result must not land in the chat you moved to).
  const aliveRef = useRef(true);
  // Bumped by Cancel / leaving: a microphone that finishes starting after that is switched straight off.
  const startRef = useRef(0);
  const say = (s: string) => {
    if (aliveRef.current) setError(s);
  };

  // Leaving the conversation (or the page) turns the microphone off, even mid-start.
  // (Set back to true on mount: React may mount, unmount and remount in development.)
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      startRef.current += 1;
      const r = recRef.current;
      if (!r) return;
      r.cancelled = true;
      if (r.mr.state !== "inactive") r.mr.stop();
      stopMic(r);
    };
  }, []);
  useEffect(() => () => { if (att) URL.revokeObjectURL(att.url); }, [att]);

  function clear() {
    setAtt(null);
    setCaption("");
    setUnclear(false);
  }

  async function attach(file: File, kind: "voice" | "file") {
    if (file.size === 0) return say("That file is empty.");
    if (file.size > MAX_UPLOAD_BYTES) {
      return say(`Too big: ${(file.size / 1048576).toFixed(1)} MB. From here WhatsApp files can be up to 3.5 MB.`);
    }
    // Same first-bytes check the server makes, so a wrong file is refused now, not after uploading.
    const what = sniffOutgoing(new Uint8Array(await file.slice(0, 64).arrayBuffer()), kind, file.size);
    if (!aliveRef.current) return;
    if (!what) {
      return say(
        kind === "voice"
          ? "This recording can't be sent. Try again, or record on a computer with Chrome."
          : "Only PDF files, JPG/PNG photos, MP3/M4A/AAC audio and one-channel OGG voice files can be sent."
      );
    }
    say("");
    setCaption("");
    setUnclear(false);
    setAtt({ file, kind, waType: what.waType, voice: what.voice, url: URL.createObjectURL(file) });
  }

  async function startRec() {
    if (phase !== "idle" || busy) return;
    say("");
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      return say("This browser can't record sound. Use Chrome.");
    }
    const token = ++startRef.current;
    const gone = () => !aliveRef.current || token !== startRef.current;
    setPhase("starting");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      if (gone()) return;
      setPhase("idle");
      return say("The microphone is blocked or missing. Click the icon left of the web address, allow the microphone, then try again.");
    }
    if (gone()) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    // Some microphones give two channels; WhatsApp takes a voice note only with one.
    // Mix down through the browser's audio engine.
    let ctx: AudioContext | null = null;
    let source = stream;
    try {
      ctx = new AudioContext();
      const dest = ctx.createMediaStreamDestination();
      dest.channelCount = 1;
      dest.channelCountMode = "explicit";
      ctx.createMediaStreamSource(stream).connect(dest);
      await ctx.resume();
      source = dest.stream;
    } catch {
      ctx?.close().catch(() => {});
      ctx = null;
    }
    const release = () => stopMic({ stream, ctx, timer: 0 });
    if (gone()) return release();
    const type = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported(t));
    let mr: MediaRecorder;
    try {
      mr = new MediaRecorder(source, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: VOICE_BITRATE });
    } catch {
      release();
      setPhase("idle");
      return say("Could not start recording on this browser.");
    }
    const r: Recording = { stream, ctx, mr, chunks: [], timer: 0, started: Date.now(), cancelled: false };
    recRef.current = r;
    mr.ondataavailable = (e) => {
      if (e.data.size) r.chunks.push(e.data);
    };
    mr.onstop = () => void finishRec(r);
    mr.start();
    r.timer = window.setInterval(() => {
      const ms = Date.now() - r.started;
      setElapsed(ms);
      if (ms >= MAX_VOICE_MS && mr.state === "recording") mr.stop();
    }, 250);
    setElapsed(0);
    setPhase("rec");
  }

  function stopRec(cancel: boolean) {
    const r = recRef.current;
    if (!r || r.mr.state === "inactive") return;
    r.cancelled = cancel;
    r.mr.stop();
  }

  function cancelStart() {
    startRef.current += 1; // the pending start switches the microphone off when it arrives
    setPhase("idle");
  }

  async function finishRec(r: Recording) {
    stopMic(r);
    if (recRef.current === r) recRef.current = null;
    if (!aliveRef.current) return;
    if (r.cancelled) return setPhase("idle");
    if (Date.now() - r.started < 800) {
      setPhase("idle");
      return say("Too short: hold on a little longer.");
    }
    setPhase("prep");
    try {
      const type = r.mr.mimeType || r.chunks[0]?.type || "";
      const blob = new Blob(r.chunks, { type });
      const file = /webm/i.test(type)
        ? new File([webmOpusToOgg(new Uint8Array(await blob.arrayBuffer())).slice()], "voice-note.ogg", { type: "audio/ogg" })
        : /ogg/i.test(type)
          ? new File([blob], "voice-note.ogg", { type: "audio/ogg" })
          : new File([blob], "voice-note.m4a", { type: "audio/mp4" });
      await attach(file, "voice");
    } catch {
      say("Could not prepare the recording. Try again, or record on a computer with Chrome.");
    } finally {
      setPhase("idle");
    }
  }

  async function sendIt() {
    if (!att || busy) return;
    if (unclear && !window.confirm("The last try may already be on the customer's phone. Send it again anyway?")) return;
    setBusy(true);
    say("");
    const fd = new FormData();
    fd.append("file", att.file, att.file.name);
    fd.append("kind", att.kind);
    if (att.waType !== "audio" && caption.trim()) fd.append("caption", caption.trim());
    try {
      const res = await api(`/api/inbox/conversations/${phone}/media`, { method: "POST", body: fd });
      const j = await res.json().catch(() => ({}));
      // (If you left this chat meanwhile, say() stays quiet: the outcome
      // shows on the message's own bubble in this chat.)
      if (res.ok && j.ok) {
        clear();
      } else if (j.error === "window_closed") {
        say(j.message);
      } else if (j.uncertain || (res.status >= 500 && j.ok === undefined && !j.error)) {
        // It MAY have gone out: keep it, but a second click asks first.
        setUnclear(true);
        say("Unclear if it was sent: WhatsApp did not answer in time. It may already be on the customer's phone.");
      } else {
        say(`Not sent: ${j.message || j.error || `HTTP ${res.status}`}`);
      }
      onSent();
    } catch (e) {
      // The request broke on the way: we can't know if it went out.
      if ((e as Error).message !== "unauthorized") {
        setUnclear(true);
        say(`Unclear if it was sent (${(e as Error).message}). Reload the conversation before trying again.`);
      }
    } finally {
      setBusy(false);
    }
  }

  const secs = Math.floor(elapsed / 1000);
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  const what = att ? (att.voice ? "Voice note" : att.waType === "image" ? "Photo" : att.waType === "audio" ? "Audio" : "File") : "";

  return (
    <div className="ib-media">
      {phase === "rec" ? (
        <div className="ib-rec" role="status">
          <span className="ib-rec-dot" aria-hidden="true" />
          Recording {clock} <span className="ib-muted">(up to 3:00)</span>
          <button className="ib-btn ib-sm ib-primary" onClick={() => stopRec(false)}>Stop</button>
          <button className="ib-btn ib-sm" onClick={() => stopRec(true)}>Cancel</button>
        </div>
      ) : phase === "starting" ? (
        <div className="ib-rec ib-muted">
          Turning the microphone on…
          <button className="ib-btn ib-sm" onClick={cancelStart}>Cancel</button>
        </div>
      ) : phase === "prep" ? (
        <div className="ib-muted">Preparing the voice note…</div>
      ) : att ? (
        <div className="ib-att">
          <div className="ib-att-info">
            <b>{what}</b>
            {att.kind === "file" && <span dir="auto"> {att.file.name}</span>}
            <span className="ib-muted"> · {Math.max(1, Math.round(att.file.size / 1024))} KB</span>
          </div>
          {att.waType === "image" && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={att.url} alt="photo to send" className="ib-att-img" />
          )}
          {att.waType === "audio" && <audio controls src={att.url} className="ib-audio" />}
          {att.kind === "voice" && !att.voice && (
            <div className="ib-muted">This browser can&apos;t make a WhatsApp voice note, so it goes as an audio file.</div>
          )}
          {att.waType !== "audio" && (
            <input
              className="ib-input"
              dir="auto"
              maxLength={1024}
              placeholder="Caption (optional)"
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
            />
          )}
          <div className="ib-att-btns">
            <button className="ib-btn ib-sm ib-primary" disabled={busy} onClick={sendIt}>
              {busy ? "Sending…" : unclear ? "Send again?" : `Send ${what.toLowerCase()}`}
            </button>
            <button className="ib-btn ib-sm" disabled={busy} onClick={clear}>Discard</button>
          </div>
        </div>
      ) : (
        <div className="ib-media-btns">
          <button className="ib-btn ib-sm ib-icon" disabled={busy} onClick={startRec}>
            <MicIcon /> Voice note
          </button>
          <button className="ib-btn ib-sm ib-icon" disabled={busy} onClick={() => fileRef.current?.click()}>
            <ClipIcon /> File
          </button>
          <span className="ib-muted ib-media-hint">PDF, photo or audio, up to 3.5 MB</span>
        </div>
      )}
      <input
        ref={fileRef}
        type="file"
        hidden
        accept={FILE_TYPES}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void attach(f, "file");
        }}
      />
    </div>
  );
}

function MicIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
    </svg>
  );
}
function ClipIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 11.5l-8.5 8.5a5 5 0 0 1-7-7l9-9a3.3 3.3 0 0 1 4.7 4.7l-9 9a1.7 1.7 0 0 1-2.4-2.4l8.2-8.2" />
    </svg>
  );
}

/** An outgoing message's state in plain words. A send stuck for over 2 minutes is as unclear as a timeout. */
function sendState(m: Msg): { cls: string; label: string } {
  const started = new Date(m.claimedAt ?? m.createdAt).getTime();
  if (m.status === "unknown" || (m.status === "sending" && Date.now() - started > 120_000)) {
    return { cls: "unknown", label: "unclear if sent (do not resend blindly)" };
  }
  return { cls: m.status, label: m.status };
}

function Bubble({ m, adminKey }: { m: Msg; adminKey: string }) {
  const out = m.direction === "out";
  const isTemplate = m.type === "template";
  const st = sendState(m);
  return (
    <div className={`ib-bub-wrap ${out ? "out" : "in"}`}>
      <div className={`ib-bub ${out ? "out" : "in"} ${isTemplate ? "tpl" : ""} ${st.cls === "failed" ? "failed" : ""} ${out && st.cls === "unknown" ? "unclear" : ""}`}>
        {isTemplate && <div className="ib-bub-tag">{KIND_LABEL[m.templateName || ""] || m.templateName}</div>}
        {m.mediaId && <Media id={m.mediaId} type={m.type} mime={m.mimeType ?? null} adminKey={adminKey} />}
        {m.body && <div className="ib-bub-text" dir="auto">{m.body}</div>}
        {!m.body && !m.mediaId && <div className="ib-muted">[{m.type}]</div>}
        <div className="ib-bub-meta">
          {fmtTime(m.createdAt)}
          {out && m.sentBy && m.sentBy !== "system" ? ` · ${m.sentBy}` : ""}
          {out && <span className={`ib-s ib-s-${st.cls}`}> · {st.label}</span>}
        </div>
        {m.error && m.status !== "sent" && <div className="ib-bub-err">{m.error}</div>}
      </div>
    </div>
  );
}

// Media needs the admin key in a header, so it is fetched, turned into a
// local blob URL, and shown. Photos load by themselves; the rest on a click.
function Media({ id, type, mime, adminKey }: { id: string; type: string; mime: string | null; adminKey: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    setState("loading");
    try {
      const res = await fetch(`/api/inbox/media/${id}`, { headers: { "x-admin-key": adminKey } });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error || `HTTP ${res.status}`);
      }
      // A customer's file only ever opens as a picture, sound, video or PDF:
      // anything else becomes a plain download, never a page on our address.
      const raw = await res.blob();
      const t = (raw.type || "").split(";")[0].toLowerCase();
      const safe = /^(image\/(jpeg|png|webp)|audio\/[\w.+-]+|video\/(mp4|3gpp)|application\/pdf)$/.test(t) ? t : "application/octet-stream";
      setUrl(URL.createObjectURL(new Blob([raw], { type: safe })));
      setState("idle");
    } catch (e) {
      setErr((e as Error).message);
      setState("error");
    }
  }, [id, adminKey]);

  useEffect(() => {
    if (type === "image" || type === "sticker") load();
  }, [type, load]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

  if (state === "error") return <div className="ib-bub-err">Media not available ({err}). WhatsApp keeps it about 30 days.</div>;
  if (!url) {
    const label = type === "audio" ? "Play voice note" : type === "video" ? "Load video" : type === "document" ? "Open file" : "Load";
    return (
      <button className="ib-btn ib-sm" disabled={state === "loading"} onClick={load}>
        {state === "loading" ? "Loading…" : label}
      </button>
    );
  }
  if (type === "image" || type === "sticker") {
    return (
      <a href={url} target="_blank" rel="noreferrer">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt="photo" className="ib-img" />
      </a>
    );
  }
  if (type === "audio") return <audio controls autoPlay src={url} className="ib-audio" />;
  if (type === "video") return <video controls src={url} className="ib-img" />;
  return (
    <a className="ib-btn ib-sm" href={url} download={`whatsapp-file${mime?.includes("pdf") ? ".pdf" : ""}`}>
      Download file
    </a>
  );
}

function Style() {
  return (
    <style dangerouslySetInnerHTML={{ __html: `
      .ib{min-height:100vh;background:#FBF6EC;color:#141414;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:14px;display:flex;flex-direction:column;}
      .ib *{box-sizing:border-box;}
      .ib h1{font-size:22px;margin:8px 0;}
      .ib a{color:#141414;font-weight:700;}
      .ib-bar{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 16px;background:#141414;color:#FBF6EC;flex-wrap:wrap;}
      .ib-bar-l,.ib-bar-r{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
      .ib-brand{font-weight:800;color:#F9C22E;font-size:16px;}
      .ib-bar-sub{opacity:.85;}
      .ib-card{background:#fff;border:2px solid #141414;border-radius:12px;box-shadow:4px 4px 0 #141414;padding:14px;}
      .ib-btn{border:2px solid #141414;background:#fff;border-radius:9px;padding:7px 13px;font-weight:700;cursor:pointer;font-size:13px;color:#141414;text-decoration:none;display:inline-block;}
      .ib-btn:hover{background:#f4eee0;} .ib-btn:disabled{opacity:.5;cursor:default;}
      .ib-dark{background:#141414;color:#FBF6EC;border-color:#FBF6EC;} .ib-dark:hover{background:#2a2a2a;}
      .ib-primary{background:#F9C22E;} .ib-primary:hover{background:#f0b81f;}
      .ib-sm{padding:4px 9px;font-size:12px;} .ib-wfull{width:100%;}
      .ib-input{width:100%;border:2px solid #141414;border-radius:9px;padding:8px 10px;font-size:14px;background:#fff;font-family:inherit;}
      .ib-login{display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;width:100%;}
      .ib-login-card{max-width:380px;width:100%;text-align:center;display:flex;flex-direction:column;gap:10px;}
      .ib-logo{font-weight:800;font-size:24px;background:#F9C22E;border-radius:10px;display:inline-block;padding:2px 14px;margin:0 auto;}
      .ib-muted{color:#6b6b6b;}
      .ib-err{background:#fdecea;border:2px solid #E5443A;color:#a32d2d;border-radius:9px;padding:8px 12px;margin:8px 0;font-weight:600;}
      .ib-mx{margin:10px 16px 0;}
      .ib-good{color:#2E9E5B;font-weight:700;} .ib-bad{color:#E5443A;font-weight:700;}
      .ib-pill{border:2px solid currentColor;border-radius:99px;padding:2px 9px;font-size:12px;font-weight:700;white-space:nowrap;}
      .ib-pill-hot{background:#E5443A;color:#fff;border-color:#E5443A;}
      .ib-pill-ok{color:#2E9E5B;}
      .ib-paused{color:#FBF6EC;opacity:.75;font-weight:600;}
      .ib-chip{border:2px solid #FBF6EC;border-radius:99px;padding:3px 10px;font-size:12px;font-weight:800;cursor:pointer;background:transparent;color:#FBF6EC;}
      .ib-mode-on{background:#2E9E5B;border-color:#2E9E5B;} .ib-mode-test{background:#F9C22E;color:#141414;border-color:#F9C22E;}
      .ib-status{margin:12px 16px 0;display:flex;flex-direction:column;gap:6px;font-size:13px;}
      .ib-status-row{display:flex;gap:12px;flex-wrap:wrap;align-items:baseline;}
      .ib-fails{border-top:1px solid #eee7d7;padding-top:6px;font-size:12px;}
      .ib-main{flex:1;display:grid;grid-template-columns:340px minmax(0,1fr);gap:14px;padding:14px 16px;min-height:0;}
      .ib-list{background:#fff;border:2px solid #141414;border-radius:12px;overflow-y:auto;max-height:calc(100vh - 90px);}
      .ib-tabs{display:flex;gap:6px;padding:8px;border-bottom:2px solid #141414;position:sticky;top:0;background:#fff;z-index:1;}
      .ib-tab{border:2px solid #141414;border-radius:99px;padding:3px 12px;background:#fff;font-weight:700;cursor:pointer;font-size:12.5px;}
      .ib-tab.on{background:#141414;color:#F9C22E;}
      .ib-row{display:block;width:100%;text-align:left;border:0;border-bottom:1px solid #eee7d7;background:#fff;padding:10px 12px;cursor:pointer;font:inherit;color:inherit;}
      .ib-row:hover{background:#fbf6ec;} .ib-row.on{background:#fff4d1;}
      .ib-row.unread .ib-row-name,.ib-row.unread .ib-row-prev{font-weight:800;color:#141414;}
      .ib-row-top,.ib-row-bot{display:flex;justify-content:space-between;gap:8px;align-items:center;}
      .ib-row-name{font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
      .ib-row-time{font-size:11.5px;color:#6b6b6b;white-space:nowrap;}
      .ib-row-prev{color:#555;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;margin-top:2px;}
      .ib-row-meta{display:flex;gap:8px;font-size:11px;color:#6b6b6b;margin-top:3px;}
      .ib-open{color:#2E9E5B;font-weight:700;}
      .ib-badge{background:#E5443A;color:#fff;border-radius:99px;min-width:20px;height:20px;font-size:11px;font-weight:800;display:inline-flex;align-items:center;justify-content:center;padding:0 6px;}
      .ib-empty{text-align:center;padding:30px 16px;}
      .ib-thread{background:#fff;border:2px solid #141414;border-radius:12px;display:flex;flex-direction:column;max-height:calc(100vh - 90px);min-height:420px;}
      .ib-pick{margin:auto;}
      .ib-th-head{display:flex;align-items:center;gap:10px;padding:10px 12px;border-bottom:2px solid #141414;flex-wrap:wrap;}
      .ib-th-who{display:flex;flex-direction:column;flex:1;min-width:0;}
      .ib-back{display:none;}
      .ib-orders{padding:8px 12px;border-bottom:1px solid #eee7d7;background:#fffaf0;display:flex;flex-direction:column;gap:4px;font-size:12.5px;max-height:130px;overflow-y:auto;}
      .ib-order{display:flex;gap:8px;flex-wrap:wrap;align-items:baseline;}
      .ib-st{border-radius:6px;padding:0 6px;font-size:11px;font-weight:800;background:#eee7d7;}
      .ib-st-DELIVERED{background:#d8f1e2;color:#1d6b3e;} .ib-st-DELIVERY_FAILED,.ib-st-RETURNED,.ib-st-IN_RETURN{background:#fdecea;color:#a32d2d;}
      .ib-msgs{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:6px;background:#fbf6ec;}
      .ib-bub-wrap{display:flex;} .ib-bub-wrap.out{justify-content:flex-end;}
      .ib-bub{max-width:78%;border:2px solid #141414;border-radius:12px;padding:7px 10px;background:#fff;}
      .ib-bub.out{background:#fff4d1;} .ib-bub.tpl{background:#eef5ff;border-style:dashed;}
      .ib-bub.failed{border-color:#E5443A;}
      .ib-bub.unclear{border-color:#d99a00;border-style:dashed;}
      .ib-s-unknown{color:#b07d00;font-weight:800;}
      .ib-samples{border-top:1px solid #eee7d7;padding-top:8px;display:flex;gap:10px;flex-wrap:wrap;align-items:center;}
      .ib-samples ul{margin:4px 0 0;padding-left:18px;font-size:12px;width:100%;}
      .ib-bub-tag{font-size:11px;font-weight:800;color:#3b5b8c;margin-bottom:3px;}
      .ib-bub-text{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.45;}
      .ib-bub-meta{font-size:10.5px;color:#6b6b6b;margin-top:3px;text-align:right;}
      .ib-bub-err{font-size:11.5px;color:#a32d2d;margin-top:3px;overflow-wrap:anywhere;}
      .ib-s-failed{color:#E5443A;font-weight:800;} .ib-s-sent{color:#2E9E5B;} .ib-s-queued{color:#b07d00;}
      .ib-img{max-width:240px;max-height:300px;border-radius:8px;display:block;border:1px solid #eee7d7;}
      .ib-audio{max-width:240px;}
      .ib-compose{border-top:2px solid #141414;padding:10px 12px;}
      .ib-compose-row{display:flex;gap:8px;align-items:flex-end;}
      .ib-textarea{resize:vertical;min-height:44px;}
      .ib-closed{font-size:13px;color:#6b6b6b;}
      .ib-media{margin-bottom:8px;}
      .ib-media-btns{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
      .ib-media-hint{font-size:11.5px;}
      .ib-icon{display:inline-flex;align-items:center;gap:5px;}
      .ib-icon svg{width:15px;height:15px;}
      .ib-rec{display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-weight:700;}
      .ib-rec-dot{width:11px;height:11px;border-radius:99px;background:#E5443A;animation:ib-blink 1s infinite;}
      @keyframes ib-blink{50%{opacity:.25;}}
      @media (prefers-reduced-motion: reduce){.ib-rec-dot{animation:none;}}
      .ib-att{display:flex;flex-direction:column;gap:7px;align-items:flex-start;border:2px dashed #141414;border-radius:10px;padding:8px 10px;background:#fffaf0;}
      .ib-att .ib-input{max-width:420px;}
      .ib-att-info{overflow-wrap:anywhere;}
      .ib-att-img{max-width:140px;max-height:140px;border-radius:8px;border:1px solid #eee7d7;display:block;}
      .ib-att-btns{display:flex;gap:8px;}
      @media (max-width: 760px){
        .ib-main{grid-template-columns:minmax(0,1fr);padding:10px;}
        .ib-main.ib-has-thread .ib-list{display:none;}
        .ib-main:not(.ib-has-thread) .ib-thread{display:none;}
        .ib-back{display:inline-block;}
        .ib-list,.ib-thread{max-height:none;}
        .ib-thread{min-height:calc(100vh - 80px);}
        .ib-bub{max-width:88%;}
      }
    `}} />
  );
}

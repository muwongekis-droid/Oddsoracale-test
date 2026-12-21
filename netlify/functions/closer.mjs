// OddsOracle closing-price capture (scheduled). Wakes every 15 minutes and does NOTHING unless a match kicks off in the next ~17 minutes.
// For each such match it asks the odds function for the board, keeps a few key prices, and saves them in R2 (close/p-YYYY-MM-DD.json).
// The page uploads the match list to close/pending.json. Read-only on betPawa. Needs the same R2 variables as archive.mjs.
import crypto from "node:crypto";
import { signV4 } from "./archive.mjs";

export const config = { schedule: "*/15 * * * *" };

const OOK = process.env.OO_KEY || "c6ca96329d6369503e578bd9";
const WANT = ["1X2 | Full Time", "Double Chance | Full Time", "Draw No Bet | Full Time", "Both Teams To Score | Full Time", "Over/Under | Full Time"];
const sha = (d) => crypto.createHash("sha256").update(d).digest("hex");
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

function cfg() {
  const e = process.env;
  const c = { ep: (e.R2_ENDPOINT || "").replace(/\/+$/, ""), bucket: e.R2_BUCKET || "", id: e.R2_KEY_ID || "", sec: e.R2_SECRET || "" };
  return { c, ok: !!(c.ep && c.bucket && c.id && c.sec) };
}
async function r2(c, method, key, body) {
  const u = new URL(c.ep);
  const uri = "/" + enc(c.bucket) + "/" + key.split("/").map(enc).join("/");
  const payload = body ? Buffer.from(body) : Buffer.alloc(0);
  const ph = sha(payload);
  const amz = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const headers = { host: u.host, "x-amz-content-sha256": ph, "x-amz-date": amz };
  const s = signV4({ method, canonicalUri: uri, canonicalQuery: "", headers, payloadHash: ph, amzDate: amz, region: "auto", service: "s3", accessKey: c.id, secret: c.sec });
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    return await fetch(c.ep + uri, { method, headers: { "x-amz-content-sha256": ph, "x-amz-date": amz, authorization: s.authorization }, body: method === "PUT" ? payload : undefined, signal: ctl.signal });
  } finally { clearTimeout(t); }
}
async function readJson(c, key) {
  const r = await r2(c, "GET", key);
  if (!r.ok) return null;
  try { return JSON.parse(await r.text()); } catch { return null; }
}

// the board text is: 5 header lines, then market name, then label/odds pairs
function pick(text) {
  const L = String(text || "").split("\n").map((x) => x.trim()).filter(Boolean).slice(5);
  const isOdds = (s) => /^\d+\.\d{2}$/.test(s || "");
  const out = {};
  let cur = null;
  for (let i = 0; i < L.length; ) {
    const a = L[i], b = L[i + 1];
    if (cur && !isOdds(a) && isOdds(b)) { if (!(a in cur)) cur[a] = Number(b); i += 2; continue; }
    cur = WANT.includes(a) && !(a in out) ? (out[a] = {}) : {};
    i += 1;
  }
  return out;
}

export default async () => {
  const { c, ok } = cfg();
  if (!ok) return new Response("R2 variables missing", { status: 200 });
  const now = Date.now();
  const pend = await readJson(c, "close/pending.json");
  const due = ((pend && pend.items) || []).filter((x) => x && x.ts > now - 60000 && x.ts <= now + 17 * 60000);
  if (!due.length) return new Response("nothing due", { status: 200 }); // the usual case: no network call at all
  const base = process.env.URL || process.env.DEPLOY_PRIME_URL || "";
  if (!base) return new Response("no site url", { status: 200 });
  const days = {};
  const dayOf = (ts) => new Date(ts).toISOString().slice(0, 10);
  for (const x of due) { const d = dayOf(x.ts); if (!days[d]) days[d] = (await readJson(c, "close/p-" + d + ".json")) || {}; }
  const todo = due.filter((x) => !days[dayOf(x.ts)][x.h + "|" + x.a + "|" + x.ts]);
  const t0 = Date.now();
  let done = 0;
  for (let i = 0; i < todo.length && Date.now() - t0 < 22000; i += 5) {
    await Promise.all(todo.slice(i, i + 5).map(async (x) => {
      try {
        const ctl = new AbortController();
        const tm = setTimeout(() => ctl.abort(), 15000);
        const r = await fetch(base + "/.netlify/functions/odds?home=" + encodeURIComponent(x.h) + "&away=" + encodeURIComponent(x.a), { headers: { "x-oo": OOK }, signal: ctl.signal });
        clearTimeout(tm);
        if (!r.ok) return;
        const j = await r.json();
        const p = pick(j && j.board);
        if (!Object.keys(p).length) return;
        days[dayOf(x.ts)][x.h + "|" + x.a + "|" + x.ts] = { t: Date.now(), p };
        done++;
      } catch {}
    }));
  }
  for (const d of Object.keys(days)) await r2(c, "PUT", "close/p-" + d + ".json", JSON.stringify(days[d]));
  return new Response("captured " + done + " of " + todo.length, { status: 200 });
};

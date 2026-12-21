// OddsOracle archive: stores full per-day match records in Cloudflare R2 (S3 API, no dependencies).
//   /.netlify/functions/archive?op=ping                      write + read a tiny test object
//   /.netlify/functions/archive?op=put&key=days/2026-12-01/1700000000.json.gz   (POST body = file bytes)
//   /.netlify/functions/archive?op=head&key=...              size of one object
//   /.netlify/functions/archive?op=get&key=...               the object bytes
//   /.netlify/functions/archive?op=list&prefix=days/         every key + size
// Needs these Netlify variables: R2_ENDPOINT, R2_BUCKET, R2_KEY_ID, R2_SECRET.
import crypto from "node:crypto";

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const sha256hex = (d) => crypto.createHash("sha256").update(d).digest("hex");
const hmac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

// AWS Signature V4. headers: lower-case map that already holds host, x-amz-content-sha256, x-amz-date.
export function signV4({ method, canonicalUri, canonicalQuery, headers, payloadHash, amzDate, region, service, accessKey, secret }) {
  const names = Object.keys(headers).sort();
  const canonHeaders = names.map((n) => n + ":" + String(headers[n]).trim().replace(/\s+/g, " ") + "\n").join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [method, canonicalUri, canonicalQuery, canonHeaders, signedHeaders, payloadHash].join("\n");
  const day = amzDate.slice(0, 8);
  const scope = day + "/" + region + "/" + service + "/aws4_request";
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonicalRequest)].join("\n");
  const kDate = hmac("AWS4" + secret, day);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(toSign).digest("hex");
  return { signature, signedHeaders, authorization: "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope + ", SignedHeaders=" + signedHeaders + ", Signature=" + signature };
}

function cfg() {
  const e = process.env;
  const c = { ep: (e.R2_ENDPOINT || "").replace(/\/+$/, ""), bucket: e.R2_BUCKET || "", id: e.R2_KEY_ID || "", sec: e.R2_SECRET || "" };
  const missing = [["R2_ENDPOINT", c.ep], ["R2_BUCKET", c.bucket], ["R2_KEY_ID", c.id], ["R2_SECRET", c.sec]].filter((x) => !x[1]).map((x) => x[0]);
  return { c, missing };
}

async function r2(c, method, key, query, body) {
  const u = new URL(c.ep);
  const canonicalUri = "/" + enc(c.bucket) + (key ? "/" + key.split("/").map(enc).join("/") : "");
  const q = Object.keys(query || {}).sort().map((k) => enc(k) + "=" + enc(query[k])).join("&");
  const payload = body ? Buffer.from(body) : Buffer.alloc(0);
  const payloadHash = sha256hex(payload);
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const headers = { host: u.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  const s = signV4({ method, canonicalUri, canonicalQuery: q, headers, payloadHash, amzDate, region: "auto", service: "s3", accessKey: c.id, secret: c.sec });
  const h = { "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate, authorization: s.authorization };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 20000);
  try {
    return await fetch(c.ep + canonicalUri + (q ? "?" + q : ""), { method, headers: h, body: method === "PUT" ? payload : undefined, signal: ctl.signal });
  } finally { clearTimeout(t); }
}

const OKKEY = /^(v1\/)?(days|backups|ping|close)\/[A-Za-z0-9._\/-]{1,150}$/;
const OKPFX = /^[A-Za-z0-9._\/-]{0,100}$/;
const MAXBODY = 5.5 * 1024 * 1024;

// ---- request guard: only this site's own page may call this function ----
const __OOK = (typeof process !== "undefined" && process.env && process.env.OO_KEY) || "c6ca96329d6369503e578bd9";
const __nf = () => new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
function __guard(req) {
  if (req.headers.get("x-oo") !== __OOK) return __nf();
  const sf = req.headers.get("sec-fetch-site");
  if (sf && sf !== "same-origin") return __nf();
  return null;
}

async function handler(req) {
  const { c, missing } = cfg();
  if (missing.length) return json({ ok: false, error: "missing variables: " + missing.join(", ") }, 500);
  const url = new URL(req.url);
  const op = url.searchParams.get("op") || "";
  const key = url.searchParams.get("key") || "";
  try {
    if (op === "ping") {
      const t0 = Date.now();
      const msg = "oracle ping " + new Date().toISOString();
      const p = await r2(c, "PUT", (url.searchParams.get("p") === "v1" ? "v1/" : "") + "ping/test.txt", null, Buffer.from(msg));
      if (!p.ok) return json({ ok: false, step: "write", status: p.status, error: (await p.text()).slice(0, 300) }, 502);
      const g = await r2(c, "GET", (url.searchParams.get("p") === "v1" ? "v1/" : "") + "ping/test.txt", null, null);
      const back = g.ok ? await g.text() : "";
      return json({ ok: back === msg, step: "read", status: g.status, ms: Date.now() - t0 });
    }
    if (op === "put") {
      if (req.method !== "POST" && req.method !== "PUT") return json({ ok: false, error: "use POST" }, 405);
      if (!OKKEY.test(key) || key.indexOf("..") >= 0) return json({ ok: false, error: "bad key" }, 400);
      const buf = Buffer.from(await req.arrayBuffer());
      if (!buf.length) return json({ ok: false, error: "empty body" }, 400);
      if (buf.length > MAXBODY) return json({ ok: false, error: "too large" }, 413);
      const r = await r2(c, "PUT", key, null, buf);
      if (!r.ok) return json({ ok: false, status: r.status, error: (await r.text()).slice(0, 300) }, 502);
      return json({ ok: true, key, bytes: buf.length });
    }
    if (op === "head") {
      if (!OKKEY.test(key)) return json({ ok: false, error: "bad key" }, 400);
      const r = await r2(c, "HEAD", key, null, null);
      if (r.status === 404) return json({ ok: true, exists: false });
      if (!r.ok) return json({ ok: false, status: r.status }, 502);
      return json({ ok: true, exists: true, bytes: Number(r.headers.get("content-length") || 0) });
    }
    if (op === "get") {
      if (!OKKEY.test(key)) return json({ ok: false, error: "bad key" }, 400);
      const r = await r2(c, "GET", key, null, null);
      if (r.status === 404) return json({ ok: false, error: "not found" }, 404);
      if (!r.ok) return json({ ok: false, status: r.status }, 502);
      return new Response(Buffer.from(await r.arrayBuffer()), { status: 200, headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
    }
    if (op === "list") {
      const prefix = url.searchParams.get("prefix") || "";
      if (!OKPFX.test(prefix)) return json({ ok: false, error: "bad prefix" }, 400);
      const out = [];
      let token = "";
      for (let i = 0; i < 40; i++) {
        const q = { "list-type": "2", prefix };
        if (token) q["continuation-token"] = token;
        const r = await r2(c, "GET", "", q, null);
        if (!r.ok) return json({ ok: false, status: r.status, error: (await r.text()).slice(0, 300) }, 502);
        const x = await r.text();
        const re = /<Contents>([\s\S]*?)<\/Contents>/g;
        let m;
        while ((m = re.exec(x))) {
          const k = /<Key>([\s\S]*?)<\/Key>/.exec(m[1]);
          const sz = /<Size>(\d+)<\/Size>/.exec(m[1]);
          if (k) out.push({ key: k[1], bytes: sz ? +sz[1] : 0 });
        }
        const nt = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(x);
        if (/<IsTruncated>true<\/IsTruncated>/.test(x) && nt) token = nt[1].replace(/&amp;/g, "&"); else break;
      }
      return json({ ok: true, count: out.length, items: out });
    }
    return json({ ok: false, error: "unknown op" }, 400);
  } catch (e) {
    return json({ ok: false, error: String((e && e.message) || e).slice(0, 300) }, 500);
  }
}

export default async (req) => {
  const g = __guard(req);
  if (g) return g;
  return handler(req);
};

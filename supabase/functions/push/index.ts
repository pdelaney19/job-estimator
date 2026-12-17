// Job Estimator — push notifications (Supabase Edge Function "push")
//
// What it does
//   • key    — the app asks for the public key it needs to turn on push on a phone or computer
//   • event  — the database calls this when a customer or sub signs or declines, a payment comes in,
//              or a website request arrives; it sends a notification to every device your team turned push on for
//   • test   — "Send a test" in the app: a notification to the devices of the person who tapped it
//
// No secrets to set: the first time it runs it makes its own key pair (VAPID) and keeps it in a private
// table only this function can read. Supabase provides SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY automatically.
//
// Turn OFF "Enforce JWT verification" for this function (the database calls it without logging in).
// Sending uses the standard Web Push protocol (RFC 8291 encryption, RFC 8292 VAPID) with the built-in WebCrypto.

const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SERVICE_KEY") ?? "";
const APP_URL = "https://portal.delkoshomeservices.com/";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ---------- database (service key) ----------
const H = () => ({ apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" });
async function dbGet(path: string) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${path}`, { headers: H() });
  if (!r.ok) throw new Error("db read " + r.status + " " + (await r.text()).slice(0, 200));
  return await r.json();
}
async function dbInsert(table: string, row: unknown, prefer = "return=representation") {
  const r = await fetch(`${SUPA_URL}/rest/v1/${table}`, { method: "POST", headers: { ...H(), Prefer: prefer }, body: JSON.stringify(row) });
  if (!r.ok) throw new Error("db write " + r.status + " " + (await r.text()).slice(0, 200));
  return prefer.includes("representation") ? await r.json() : null;
}
async function dbDelete(path: string) {
  await fetch(`${SUPA_URL}/rest/v1/${path}`, { method: "DELETE", headers: { ...H(), Prefer: "return=minimal" } });
}

// ---------- bytes ----------
const enc = new TextEncoder();
function b64u(buf: ArrayBuffer | Uint8Array) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(s: string) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function cat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
async function hmac(key: Uint8Array, data: Uint8Array) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

// ---------- VAPID key pair (made once, kept in push_keys) ----------
let KEYS: { pub: string; jwk: JsonWebKey } | null = null;
async function vapid() {
  if (KEYS) return KEYS;
  let rows = await dbGet("push_keys?id=eq.1&select=public_key,private_jwk");
  if (!rows.length) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const pub = b64u(await crypto.subtle.exportKey("raw", kp.publicKey));
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    await dbInsert("push_keys", { id: 1, public_key: pub, private_jwk: jwk }, "resolution=ignore-duplicates,return=minimal");
    rows = await dbGet("push_keys?id=eq.1&select=public_key,private_jwk"); // whichever pair was saved first wins
  }
  KEYS = { pub: rows[0].public_key, jwk: rows[0].private_jwk };
  return KEYS;
}
async function vapidAuth(endpoint: string) {
  const { pub, jwk } = await vapid();
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: APP_URL.replace(/\/$/, "") })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${head}.${claims}`));
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${pub}`;
}

// ---------- encrypt one message for one device (RFC 8291, aes128gcm) ----------
async function encrypt(p256dh: string, authSecret: string, payload: Uint8Array) {
  const ua = unb64u(p256dh), auth = unb64u(authSecret);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const prkKey = await hmac(auth, shared);
  const ikm = (await hmac(prkKey, cat(enc.encode("WebPush: info\0"), ua, asPub, new Uint8Array([1])))).slice(0, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, cat(payload, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

type Sub = { endpoint: string; p256dh: string; auth: string };
async function sendOne(s: Sub, msg: Record<string, unknown>) {
  try {
    const body = await encrypt(s.p256dh, s.auth, enc.encode(JSON.stringify(msg)));
    const r = await fetch(s.endpoint, {
      method: "POST",
      headers: { Authorization: await vapidAuth(s.endpoint), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "high" },
      body,
    });
    if (r.status === 404 || r.status === 410) await dbDelete(`push_subs?endpoint=eq.${encodeURIComponent(s.endpoint)}`); // device turned it off
    return r.ok;
  } catch (_e) { return false; }
}
async function sendAll(filter: string, msg: Record<string, unknown>) {
  const subs: Sub[] = await dbGet(`push_subs?${filter}&select=endpoint,p256dh,auth`);
  const res = await Promise.all(subs.map((s) => sendOne(s, msg)));
  return { devices: subs.length, sent: res.filter(Boolean).length };
}

// ---------- what happened → the words on the notification ----------
const money = (n: unknown) => "$" + (+(n as number) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const clip = (s: unknown, n = 80) => String(s ?? "").trim().slice(0, n);
async function eventMessage(table: string, ref: string) {
  if (table === "sign_links") {
    if (!/^[A-Za-z0-9_-]{32,100}$/.test(ref)) return null;
    const [r] = await dbGet(`sign_links?token=eq.${encodeURIComponent(ref)}&select=owner_id,est_id,kind,doc,signed_at,signed_name,declined_at,decline_note`);
    if (!r) return null;
    const d = r.doc || {}, what = clip(d.title) || "the document", where = clip(d.project);
    if (r.signed_at) {
      const title = ({ estimate: "Estimate approved", co: "Change order approved", wa: "Work authorization signed", close: "Job signed off", wo: "Work order signed" } as Record<string, string>)[r.kind] || "Signed";
      return { owner: r.owner_id, key: `sign:${ref}:signed`, msg: { title, body: `${clip(r.signed_name) || "They"} signed ${what}${where ? " · " + where : ""}`, est: r.est_id } };
    }
    if (r.declined_at) {
      const who = r.kind === "wo" ? (clip(d.customer) || "The sub") : (clip(d.customer) || "The customer");
      return { owner: r.owner_id, key: `sign:${ref}:declined`, msg: { title: "Declined", body: `${who} declined ${what}${where ? " · " + where : ""}${r.decline_note ? ': "' + clip(r.decline_note, 100) + '"' : ""}`, est: r.est_id } };
    }
    return null;
  }
  if (table === "pay_links") {
    if (!/^[A-Za-z0-9_-]{32,100}$/.test(ref)) return null;
    const [r] = await dbGet(`pay_links?token=eq.${encodeURIComponent(ref)}&select=owner_id,est_id,status,amount,paid_amount,doc`);
    if (!r) return null;
    const d = r.doc || {}, who = clip(d.customer) || "A customer", inv = clip(d.inv_num);
    if (r.status === "paid") return { owner: r.owner_id, key: `pay:${ref}:paid`, msg: { title: "Payment received", body: `${who} paid ${money(r.paid_amount ?? r.amount)}${inv ? " for " + inv : ""}`, est: r.est_id } };
    if (r.status === "processing") return { owner: r.owner_id, key: `pay:${ref}:processing`, msg: { title: "Bank payment started", body: `${who} started a bank payment of ${money(r.amount)}${inv ? " for " + inv : ""}. It takes a few business days`, est: r.est_id } };
    if (r.status === "failed") return { owner: r.owner_id, key: `pay:${ref}:failed`, msg: { title: "Payment failed", body: `${who}'s online payment${inv ? " for " + inv : ""} didn't go through`, est: r.est_id } };
    return null;
  }
  if (table === "web_leads") {
    if (!/^\d{1,15}$/.test(ref)) return null;
    const [r] = await dbGet(`web_leads?id=eq.${ref}&select=owner_id,data`);
    if (!r) return null;
    const d = r.data || {};
    return { owner: r.owner_id, key: `lead:${ref}`, msg: { title: "New website request", body: [clip(d.name), clip(d.phone, 30), clip(d.service || d.work || d.message, 60)].filter(Boolean).join(" · ") || "Someone filled out your quote form", view: "leads" } };
  }
  return null;
}

// ---------- who's calling (for "Send a test") ----------
async function caller(req: Request) {
  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const r = await fetch(`${SUPA_URL}/auth/v1/user`, { headers: { apikey: SERVICE_KEY, Authorization: auth } });
  if (!r.ok) return null;
  const u = await r.json();
  return u && u.id ? String(u.id) : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  if (!SUPA_URL || !SERVICE_KEY) return json({ error: "not_configured" }, 500);
  let b: Record<string, unknown> = {};
  try { b = await req.json(); } catch (_e) { return json({ error: "bad_request" }, 400); }
  try {
    if (b.action === "key") return json({ key: (await vapid()).pub });

    if (b.action === "test") {
      const uid = await caller(req);
      if (!uid) return json({ error: "signin" }, 401);
      const r = await sendAll(`user_id=eq.${uid}`, { title: "Notifications are on", body: "You'll get a notice here when a customer or sub signs, or a payment comes in." });
      return json(r);
    }

    if (b.action === "event") {
      const table = String(b.table || ""), ref = String(b.token ?? b.id ?? "");
      if (!["sign_links", "pay_links", "web_leads"].includes(table)) return json({ error: "bad_request" }, 400);
      const ev = await eventMessage(table, ref);
      if (!ev) return json({ skipped: true });
      // each event is sent once, even if the database calls twice
      const got = await dbInsert("push_log", { key: ev.key }, "resolution=ignore-duplicates,return=representation");
      if (!got || !got.length) return json({ skipped: "already_sent" });
      return json(await sendAll(`owner_id=eq.${ev.owner}`, { ...ev.msg, tag: ev.key }));
    }
    return json({ error: "bad_request" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server" }, 500);
  }
});

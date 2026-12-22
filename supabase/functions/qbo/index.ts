// Job Estimator — live QuickBooks Online sync (Supabase Edge Function "qbo")
//
// What it does
//   • connect  — the owner/admin taps "Connect QuickBooks"; Intuit asks them to sign in and approve, then sends them back here
//   • sync     — sends customers, invoices and customer payments from the app to QuickBooks (each one only once;
//                invoices are updated if their amount or dates change). Remembers what it sent in qbo_map.
//   • status / disconnect
//
// Secrets (Supabase → Edge Functions → Secrets). Never put these in the app or on GitHub:
//   QBO_CLIENT_ID, QBO_CLIENT_SECRET   from your app at developer.intuit.com (Keys & credentials)
//   QBO_ENV                            "sandbox" while testing (default) or "production" for your real books
// In the Intuit app, add this Redirect URI exactly:  https://<project-ref>.supabase.co/functions/v1/qbo
// Turn OFF "Enforce JWT verification" for this function (Intuit sends people back here without a Supabase login;
// every other request is checked below against the person's login and role).

// trimmed: a key copied from a web page often brings a stray space or line break with it
const CLIENT_ID = (Deno.env.get("QBO_CLIENT_ID") ?? "").trim();
const CLIENT_SECRET = (Deno.env.get("QBO_CLIENT_SECRET") ?? "").trim();
const LIVE = (Deno.env.get("QBO_ENV") ?? "sandbox").trim() === "production";
const API = LIVE ? "https://quickbooks.api.intuit.com" : "https://sandbox-quickbooks.api.intuit.com";
const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SERVICE_KEY") ?? "";
const REDIRECT = `${SUPA_URL}/functions/v1/qbo`;
const MV = "minorversion=75";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ---------- database (service key; these tables are closed to everyone else) ----------
const H = () => ({ apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" });
async function dbGet(table: string, q: string) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${table}?${q}`, { headers: H() });
  if (!r.ok) throw new Error(`db ${table} ${r.status}`);
  return await r.json();
}
async function dbUpsert(table: string, row: Record<string, unknown>) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${table}`, { method: "POST", headers: { ...H(), Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(row) });
  if (!r.ok) throw new Error(`db save ${table} ${r.status} ${await r.text()}`);
}
async function dbPatch(table: string, q: string, patch: Record<string, unknown>) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${table}?${q}`, { method: "PATCH", headers: { ...H(), Prefer: "return=minimal" }, body: JSON.stringify(patch) });
  if (!r.ok) throw new Error(`db update ${table} ${r.status}`);
}
async function dbDelete(table: string, q: string) {
  await fetch(`${SUPA_URL}/rest/v1/${table}?${q}`, { method: "DELETE", headers: H() });
}

// ---------- who is calling: their Supabase login → company and role ----------
async function whoAmI(req: Request) {
  const auth = req.headers.get("authorization") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  if (!auth.startsWith("Bearer ") || !apikey) return null;
  const r = await fetch(`${SUPA_URL}/rest/v1/rpc/my_access`, { method: "POST", headers: { apikey, Authorization: auth, "Content-Type": "application/json" }, body: "{}" });
  if (!r.ok) return null;
  const a = await r.json();
  const u = await fetch(`${SUPA_URL}/auth/v1/user`, { headers: { apikey, Authorization: auth } });
  const user = u.ok ? await u.json() : null;
  if (!a || !a.owner || !user?.id) return null;
  return { owner: a.owner as string, role: a.role as string, user: user.id as string };
}
const canMoney = (w: { role: string } | null) => !!w && ["owner", "admin", "accounting"].includes(w.role);

// ---------- Intuit OAuth ----------
const basic = () => "Basic " + btoa(`${CLIENT_ID}:${CLIENT_SECRET}`);
async function tokenCall(params: Record<string, string>) {
  const r = await fetch("https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer", {
    method: "POST",
    headers: { Authorization: basic(), Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error_description || d.error || "Intuit sign-in failed");
  return d;
}
async function getConn(owner: string) {
  const rows = await dbGet("qbo_conn", `owner_id=eq.${owner}&select=*`);
  const c = rows[0];
  if (!c) return null;
  if (!c.access_exp || new Date(c.access_exp).getTime() < Date.now() + 60_000) {
    const t = await tokenCall({ grant_type: "refresh_token", refresh_token: c.refresh_token });
    c.access_token = t.access_token;
    c.refresh_token = t.refresh_token ?? c.refresh_token;
    c.access_exp = new Date(Date.now() + (t.expires_in ?? 3600) * 1000).toISOString();
    await dbPatch("qbo_conn", `owner_id=eq.${owner}`, { access_token: c.access_token, refresh_token: c.refresh_token, access_exp: c.access_exp });
  }
  return c;
}

// ---------- QuickBooks API ----------
async function qb(c: any, method: string, path: string, body?: unknown) {
  const sep = path.includes("?") ? "&" : "?";
  const r = await fetch(`${API}/v3/company/${c.realm_id}/${path}${sep}${MV}`, {
    method,
    headers: { Authorization: `Bearer ${c.access_token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json; charset=utf-8" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const f = d?.Fault?.Error?.[0];
    // what was sent (business data only — never tokens) so a rejected request can be diagnosed in the function logs
    console.error("QuickBooks rejected", method, path.split("?")[0], r.status, JSON.stringify(d?.Fault ?? d).slice(0, 800), body ? JSON.stringify(body).slice(0, 1500) : "");
    // the owner/admin sees what was sent (business data only) so a rejection can be fixed
    throw new Error(f ? `${f.Message}${f.Detail ? " — " + f.Detail : ""} (${method} ${path.split("?")[0]})${body ? " · sent " + JSON.stringify(body).slice(0, 700) : ""}` : `QuickBooks error ${r.status}`);
  }
  return d;
}
const qstr = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
async function query(c: any, sql: string) {
  const d = await qb(c, "GET", `query?query=${encodeURIComponent(sql)}`);
  return d.QueryResponse ?? {};
}
async function hashOf(o: unknown) {
  const b = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(JSON.stringify(o))));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// the one service item every synced invoice line uses
async function serviceItem(c: any, owner: string, maps: Map<string, any>) {
  const m = maps.get("item:service");
  if (m) return m.qbo_id;
  const name = "Construction services";
  let id = (await query(c, `select Id from Item where Name = '${name}'`)).Item?.[0]?.Id;
  if (!id) {
    const acct = (await query(c, "select Id from Account where AccountType = 'Income' maxresults 1")).Account?.[0]?.Id;
    if (!acct) throw new Error("No income account found in QuickBooks");
    id = (await qb(c, "POST", "item", { Name: name, Type: "Service", IncomeAccountRef: { value: acct } })).Item.Id;
  }
  await dbUpsert("qbo_map", { owner_id: owner, kind: "item", app_id: "service", qbo_id: id });
  return id;
}

async function sync(c: any, owner: string, body: any) {
  const res = { customers: 0, invoices: 0, updated: 0, payments: 0, skipped: 0, errors: [] as { what: string; msg: string }[], notes: [] as string[], pulled: [] as any[] };
  const rows = await dbGet("qbo_map", `owner_id=eq.${owner}&select=kind,app_id,qbo_id,hash`);
  const maps = new Map<string, any>(rows.map((r: any) => [`${r.kind}:${r.app_id}`, r]));
  const save = async (kind: string, app_id: string, qbo_id: string, hash: string | null) => {
    await dbUpsert("qbo_map", { owner_id: owner, kind, app_id, qbo_id, hash, updated_at: new Date().toISOString() });
    maps.set(`${kind}:${app_id}`, { qbo_id, hash });
  };
  const customers: any[] = (body.customers ?? []).slice(0, 2000);
  const invoices: any[] = (body.invoices ?? []).slice(0, 5000);
  const payments: any[] = (body.payments ?? []).slice(0, 10000);

  // customers: match an existing QuickBooks customer by name, or create one
  for (const cu of customers) {
    if (maps.has(`customer:${cu.key}`)) continue;
    try {
      const name = String(cu.name || "").trim().slice(0, 100);
      if (!name) continue;
      let id = (await query(c, `select Id from Customer where DisplayName = '${qstr(name)}'`)).Customer?.[0]?.Id;
      if (!id) {
        const o: any = { DisplayName: name };
        if (cu.email) o.PrimaryEmailAddr = { Address: String(cu.email).slice(0, 100) };
        if (cu.phone) o.PrimaryPhone = { FreeFormNumber: String(cu.phone).slice(0, 30) };
        if (cu.street || cu.city) o.BillAddr = { Line1: cu.street || "", City: cu.city || "", CountrySubDivisionCode: cu.state || "", PostalCode: cu.zip || "" };
        id = (await qb(c, "POST", "customer", o)).Customer.Id;
        res.customers++;
      }
      await save("customer", cu.key, id, null);
    } catch (e) { res.errors.push({ what: `Customer ${cu.name}`, msg: String((e as Error).message) }); }
  }

  // invoices: create once; update the amount/dates if they change in the app
  let item: string | null = null;
  for (const iv of invoices) {
    try {
      const cust = maps.get(`customer:${iv.custKey}`);
      if (!cust) { res.skipped++; continue; }
      const h = await hashOf([iv.num, iv.date, iv.due, iv.amount, iv.desc, cust.qbo_id, !!iv.sent]);
      const m = maps.get(`invoice:${iv.key}`);
      if (m && m.hash === h) continue;
      item = item ?? (await serviceItem(c, owner, maps));
      const line = [{ Amount: iv.amount, DetailType: "SalesItemLineDetail", Description: String(iv.desc || "").slice(0, 4000), SalesItemLineDetail: { ItemRef: { value: item }, Qty: 1, UnitPrice: iv.amount } }];
      const o: any = { CustomerRef: { value: cust.qbo_id }, TxnDate: iv.date, Line: line, PrivateNote: String(iv.memo || "").slice(0, 4000) };
      if (iv.due) o.DueDate = iv.due;
      if (iv.num) o.DocNumber = String(iv.num).slice(0, 21);
      // sent from the app → shows as sent in QuickBooks (QuickBooks doesn't email it again)
      if (iv.sent) { o.EmailStatus = "EmailSent"; if (iv.email) o.BillEmail = { Address: String(iv.email).slice(0, 100) }; }
      const put = async (body: any) => {
        try { return await qb(c, "POST", "invoice", body); }
        catch (e) { // some companies won't take the sent status from outside QuickBooks — keep the invoice, drop the status
          if (!body.EmailStatus || !/EmailStatus|BillEmail/i.test(String((e as Error).message))) throw e;
          const b = { ...body }; delete b.EmailStatus; delete b.BillEmail; res.notes.push(`${iv.num}: QuickBooks wouldn't take the "sent" status`);
          return await qb(c, "POST", "invoice", b);
        }
      };
      if (m) {
        const cur = (await qb(c, "GET", `invoice/${m.qbo_id}`)).Invoice;
        await put({ ...o, Id: m.qbo_id, SyncToken: cur.SyncToken, sparse: true });
        res.updated++;
        await save("invoice", iv.key, m.qbo_id, h);
      } else {
        const id = (await put(o)).Invoice.Id;
        res.invoices++;
        await save("invoice", iv.key, id, h);
      }
    } catch (e) { res.errors.push({ what: `Invoice ${iv.num}`, msg: String((e as Error).message) }); }
  }

  // customer payments: create once, applied to their invoice
  for (const p of payments) {
    if (maps.has(`payment:${p.key}`)) continue;
    try {
      const cust = maps.get(`customer:${p.custKey}`), inv = maps.get(`invoice:${p.invKey}`);
      if (!cust || !inv) { res.skipped++; continue; }
      const o: any = { CustomerRef: { value: cust.qbo_id }, TotalAmt: p.amount, TxnDate: p.date, Line: [{ Amount: p.amount, LinkedTxn: [{ TxnId: inv.qbo_id, TxnType: "Invoice" }] }] };
      if (p.ref) o.PaymentRefNum = String(p.ref).slice(0, 21);
      if (p.method) o.PrivateNote = String(p.method).slice(0, 4000);
      const id = (await qb(c, "POST", "payment", o)).Payment.Id;
      res.payments++;
      await save("payment", p.key, id, null);
    } catch (e) { res.errors.push({ what: `Payment ${p.date} ${p.amount}`, msg: String((e as Error).message) }); }
  }
  // payments recorded in QuickBooks itself (a deposited check, QuickBooks Payments…) on invoices that came from the app:
  // send them back so the app can record them. The app skips any it already has, so repeats are harmless.
  try {
    const invOf = new Map<string, string>(), ours = new Set<string>();
    for (const [k, v] of maps) { if (k.startsWith("invoice:")) invOf.set(String(v.qbo_id), k.slice(8)); if (k.startsWith("payment:")) ours.add(String(v.qbo_id)); }
    if (invOf.size) {
      const since = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
      const list = (await query(c, `select * from Payment where TxnDate >= '${since}' maxresults 1000`)).Payment ?? [];
      for (const p of list) {
        if (ours.has(String(p.Id))) continue;
        for (const ln of p.Line ?? []) for (const lt of ln.LinkedTxn ?? []) {
          const invKey = lt.TxnType === "Invoice" ? invOf.get(String(lt.TxnId)) : undefined;
          if (invKey && +ln.Amount > 0) res.pulled.push({ qbo: `${p.Id}:${lt.TxnId}`, invKey, amount: +ln.Amount, date: p.TxnDate, ref: p.PaymentRefNum || "", method: p.PaymentMethodRef?.name || "" });
        }
      }
    }
  } catch (e) { res.errors.push({ what: "Payments from QuickBooks", msg: String((e as Error).message).slice(0, 300) }); }
  await dbPatch("qbo_conn", `owner_id=eq.${owner}`, { last_sync: new Date().toISOString() });
  return res;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  try {
    // Intuit sends the person back here after they approve
    if (req.method === "GET" && url.searchParams.get("state")) {
      const state = url.searchParams.get("state")!;
      const rows = await dbGet("qbo_state", `state=eq.${encodeURIComponent(state)}&select=*`);
      const st = rows[0];
      if (!st) return new Response("This QuickBooks link has expired. Go back to the app and click Connect again.", { status: 400 });
      await dbDelete("qbo_state", `state=eq.${encodeURIComponent(state)}`);
      const back = (ok: boolean, why = "") => Response.redirect(`${st.back}${st.back.includes("?") ? "&" : "?"}qbo=${ok ? "connected" : "error"}${why ? "&why=" + encodeURIComponent(why) : ""}`, 302);
      if (Date.now() - new Date(st.created_at).getTime() > 15 * 60_000) return back(false, "expired");
      const code = url.searchParams.get("code"), realm = url.searchParams.get("realmId");
      if (!code || !realm) return back(false, url.searchParams.get("error") || "cancelled");
      const t = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: REDIRECT });
      const old = (await dbGet("qbo_conn", `owner_id=eq.${st.owner_id}&select=realm_id`))[0];
      if (old && old.realm_id !== realm) await dbDelete("qbo_map", `owner_id=eq.${st.owner_id}`); // different company file: start fresh
      const conn: any = { owner_id: st.owner_id, realm_id: realm, access_token: t.access_token, refresh_token: t.refresh_token, access_exp: new Date(Date.now() + (t.expires_in ?? 3600) * 1000).toISOString(), connected_at: new Date().toISOString(), connected_by: st.user_id };
      try { conn.company_name = (await qb(conn, "GET", `companyinfo/${realm}`)).CompanyInfo?.CompanyName ?? null; } catch { /* name is optional */ }
      await dbUpsert("qbo_conn", conn);
      return back(true);
    }
    if (req.method !== "POST") return json({ error: "POST only" }, 405);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");
    if (action === "ping") return json({ ok: true, keys: !!(CLIENT_ID && CLIENT_SECRET), env: LIVE ? "production" : "sandbox", db: !!SERVICE_KEY,
      // the Client ID is public (it is in the Intuit sign-in link); its shape shows a bad paste. Never report the secret.
      id: { len: CLIENT_ID.length, start: CLIENT_ID.slice(0, 4), end: CLIENT_ID.slice(-3), odd: /[^A-Za-z0-9]/.test(CLIENT_ID) }, secretLen: CLIENT_SECRET.length });

    const who = await whoAmI(req);
    if (!who) return json({ error: "signin" }, 401);
    if (!canMoney(who)) return json({ error: "role" }, 403);
    if (!CLIENT_ID || !CLIENT_SECRET || !SERVICE_KEY) return json({ error: "not_configured" }, 503);

    if (action === "status") {
      const c = (await dbGet("qbo_conn", `owner_id=eq.${who.owner}&select=realm_id,company_name,connected_at,last_sync`))[0];
      return json({ connected: !!c, company: c?.company_name ?? null, connected_at: c?.connected_at ?? null, last_sync: c?.last_sync ?? null, env: LIVE ? "production" : "sandbox" });
    }
    if (action === "connect") {
      if (!["owner", "admin"].includes(who.role)) return json({ error: "role" }, 403);
      const origin = req.headers.get("origin") ?? "";
      const back = String(body.back || "");
      if (!origin || !back.startsWith(origin + "/") || !/^(https:\/\/|http:\/\/localhost[:/])/.test(back)) return json({ error: "bad_return" }, 400);
      const b = new Uint8Array(24); crypto.getRandomValues(b);
      const state = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
      await dbUpsert("qbo_state", { state, owner_id: who.owner, user_id: who.user, back });
      const u = new URL("https://appcenter.intuit.com/connect/oauth2");
      u.search = new URLSearchParams({ client_id: CLIENT_ID, response_type: "code", scope: "com.intuit.quickbooks.accounting", redirect_uri: REDIRECT, state }).toString();
      return json({ url: u.toString() });
    }
    if (action === "disconnect") {
      if (!["owner", "admin"].includes(who.role)) return json({ error: "role" }, 403);
      const c = (await dbGet("qbo_conn", `owner_id=eq.${who.owner}&select=refresh_token`))[0];
      if (c?.refresh_token) {
        await fetch("https://developer.api.intuit.com/v2/oauth2/tokens/revoke", { method: "POST", headers: { Authorization: basic(), Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ token: c.refresh_token }) }).catch(() => {});
      }
      await dbDelete("qbo_conn", `owner_id=eq.${who.owner}`);
      return json({ ok: true });
    }
    if (action === "sync") {
      const c = await getConn(who.owner);
      if (!c) return json({ error: "not_connected" }, 409);
      return json(await sync(c, who.owner, body));
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server", message: String((e as Error).message || e).slice(0, 300) }, 500);
  }
});

// Job Estimator — online payments with Stripe (Supabase Edge Function "pay")
//
// What it does
//   • checkout — the customer taps "Pay" on a payment link; this creates a Stripe Checkout page for the amount on the link
//   • status   — after paying, the customer's page asks Stripe whether the payment went through and records it
//   • webhook  — Stripe tells this function about payments (including bank payments that take a few days)
//   • ping     — the app's Settings → Online payments → "Test connection"
//   • fee      — what Stripe kept from a paid link (only for someone logged into the same company); the app files it as a job expense
//
// Secrets (Supabase → Edge Functions → Secrets). Never put these in the app or on GitHub:
//   STRIPE_SECRET_KEY      your Stripe secret key (sk_test_… while testing, sk_live_… when you go live)
//   STRIPE_WEBHOOK_SECRET  the signing secret (whsec_…) Stripe shows when you add the webhook endpoint
// Supabase provides SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to every function automatically.
//
// Turn OFF "Enforce JWT verification" for this function (customers and Stripe call it without logging in).

const STRIPE_KEY = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
const WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SERVICE_KEY") ?? "";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ---------- database (service key: this function is the only thing allowed to mark a link paid) ----------
async function getLink(token: string) {
  if (!/^[A-Za-z0-9_-]{32,100}$/.test(token)) return null;
  const r = await fetch(`${SUPA_URL}/rest/v1/pay_links?token=eq.${encodeURIComponent(token)}&select=*`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
  });
  if (!r.ok) throw new Error("db read " + r.status);
  const rows = await r.json();
  return rows[0] ?? null;
}
async function updateLink(token: string, patch: Record<string, unknown>) {
  const r = await fetch(`${SUPA_URL}/rest/v1/pay_links?token=eq.${encodeURIComponent(token)}`, {
    method: "PATCH",
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify(patch),
  });
  if (!r.ok) throw new Error("db write " + r.status);
}

// ---------- Stripe ----------
function form(obj: Record<string, string | number | undefined>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== "") p.append(k, String(v));
  return p;
}
async function stripe(path: string, method = "GET", body?: URLSearchParams) {
  const r = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${STRIPE_KEY}`, ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body,
  });
  const d = await r.json();
  if (!r.ok) throw new Error((d && d.error && d.error.message) || "Stripe error " + r.status);
  return d;
}

// Record what Stripe says about a Checkout Session (only ever moves forward: open → processing → paid)
async function syncSession(s: any) {
  const token = (s.metadata && s.metadata.token) || s.client_reference_id;
  if (!token) return null;
  const link = await getLink(token);
  if (!link || link.status === "paid") return link?.status ?? null;
  let method = "Online payment";
  let pi = typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id;
  if (pi) {
    try {
      const p = await stripe(`payment_intents/${pi}?expand[]=latest_charge`);
      const t = p.latest_charge?.payment_method_details?.type;
      method = t === "card" ? "Card (online)" : t === "us_bank_account" ? "Bank / ACH (online)" : t ? `${t} (online)` : method;
    } catch { /* keep generic method */ }
  }
  // a card fee the customer paid isn't part of the invoice: record the invoice amount, note the fee with the method
  const feeCents = Math.max(0, Number(s.metadata?.fee_cents) || 0);
  if (feeCents > 0) method += ` + $${(feeCents / 100).toFixed(2)} card fee`;
  if (s.payment_status === "paid") {
    await updateLink(token, { status: "paid", paid_at: new Date().toISOString(), paid_amount: ((s.amount_total ?? 0) - feeCents) / 100, method, stripe_session: s.id, stripe_pi: pi ?? null });
    return "paid";
  }
  if (s.status === "complete" && s.payment_status === "unpaid") {
    await updateLink(token, { status: "processing", method, stripe_session: s.id, stripe_pi: pi ?? null });
    return "processing";
  }
  return link.status;
}

// ---------- webhook signature check (Stripe-Signature: t=…,v1=…) ----------
async function verifyStripe(raw: string, header: string) {
  const parts = Object.fromEntries(header.split(",").map((x) => x.split("=") as [string, string]).filter((x) => x.length === 2 && x[0] === "t"));
  const sigs = header.split(",").filter((x) => x.startsWith("v1=")).map((x) => x.slice(3));
  const t = parts["t"];
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${raw}`)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => s.length === hex.length && [...s].every((c, i) => c === hex[i]));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    // Stripe → webhook
    const sig = req.headers.get("stripe-signature");
    if (sig) {
      const raw = await req.text();
      if (!WEBHOOK_SECRET || !(await verifyStripe(raw, sig))) return json({ error: "bad signature" }, 400);
      const ev = JSON.parse(raw);
      const s = ev.data?.object;
      if (["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(ev.type)) await syncSession(s);
      if (ev.type === "checkout.session.async_payment_failed") {
        const token = s?.metadata?.token || s?.client_reference_id;
        const link = token && (await getLink(token));
        if (link && link.status !== "paid") await updateLink(token, { status: "failed" });
      }
      return json({ received: true });
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");
    if (action === "ping") {
      return json({ ok: true, stripe: !!STRIPE_KEY, mode: /^(sk|rk)_live_/.test(STRIPE_KEY) ? "live" : STRIPE_KEY ? "test" : "", webhook: !!WEBHOOK_SECRET, db: !!SERVICE_KEY });
    }
    if (!STRIPE_KEY || !SERVICE_KEY) return json({ error: "not_configured" }, 503);
    const token = String(body.token || "");
    const link = await getLink(token);
    if (!link || link.revoked) return json({ error: "missing" }, 404);

    if (action === "fee") {
      // only a logged-in person from the same company may see what Stripe kept
      const auth = req.headers.get("authorization") ?? "";
      let owner: string | null = null;
      if (auth && ANON_KEY) {
        const c = await fetch(`${SUPA_URL}/rest/v1/rpc/my_company`, { method: "POST", headers: { apikey: ANON_KEY, Authorization: auth, "Content-Type": "application/json" }, body: "{}" });
        if (c.ok) owner = await c.json().catch(() => null);
      }
      if (!owner || owner !== link.owner_id) return json({ error: "forbidden" }, 403);
      if (link.status !== "paid" || !link.stripe_pi) return json({ pending: true });
      const p = await stripe(`payment_intents/${link.stripe_pi}?expand[]=latest_charge.balance_transaction`);
      const ch = p.latest_charge, bt = ch && ch.balance_transaction;
      if (!bt || typeof bt !== "object") return json({ pending: true });
      return json({ fee: bt.fee / 100, gross: bt.amount / 100, net: bt.net / 100, available_on: bt.available_on ?? null, type: ch.payment_method_details?.type ?? "", surcharge: Math.max(0, Number(p.metadata?.fee_cents) || 0) / 100 });
    }

    if (action === "checkout") {
      if (link.status === "paid" || link.status === "processing") return json({ status: link.status });
      if (new Date(link.expires_at).getTime() < Date.now()) return json({ error: "expired" }, 410);
      // send the customer back to the same page they paid from (same site only)
      const origin = req.headers.get("origin") ?? "";
      const back = String(body.back || "");
      if (!origin || !back.startsWith(origin + "/") || !/^(https:\/\/|http:\/\/localhost[:/])/.test(back)) return json({ error: "bad_return" }, 400);
      const sep = back.includes("?") ? "&" : "?";
      const doc = link.doc || {};
      const email = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(doc.cust_email || "") ? doc.cust_email : undefined;
      // card fee: the % is stamped on the link when the contractor makes it (never taken from the customer's page)
      const pct = Math.max(0, Math.min(10, Number(doc.card_fee) || 0));
      const pick = String(body.method || "");
      const cents = Math.round(Number(link.amount) * 100);
      const feeCents = pct > 0 && pick === "card" ? Math.round((cents * pct) / 100) : 0;
      const methods: Record<string, string> = pct > 0 && pick === "card" ? { "allowed_payment_method_types[0]": "card" }
        : pct > 0 && pick === "bank" ? { "allowed_payment_method_types[0]": "us_bank_account" } : {};
      if (pct > 0 && pick !== "card" && pick !== "bank") return json({ error: "pick_method" }, 400);
      const feeLine: Record<string, string | number> = feeCents > 0 ? {
        "line_items[1][quantity]": 1,
        "line_items[1][price_data][currency]": "usd",
        "line_items[1][price_data][unit_amount]": feeCents,
        "line_items[1][price_data][product_data][name]": `Card processing fee (${pct}%)`,
      } : {};
      let s;
      try { s = await stripe("checkout/sessions", "POST", form({
        mode: "payment",
        ...methods,
        client_reference_id: token,
        "metadata[token]": token,
        "metadata[fee_cents]": String(feeCents),
        "payment_intent_data[metadata][token]": token,
        "payment_intent_data[metadata][fee_cents]": String(feeCents),
        "payment_intent_data[description]": `${doc.inv_num || "Invoice"} — ${doc.project || ""}`.slice(0, 200),
        customer_email: email,
        "line_items[0][quantity]": 1,
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][unit_amount]": Math.round(Number(link.amount) * 100),
        "line_items[0][price_data][product_data][name]": `${doc.inv_num || "Invoice"}${doc.company ? " — " + doc.company : ""}`.slice(0, 200),
        "line_items[0][price_data][product_data][description]": `${doc.desc || ""}${doc.project ? " · " + doc.project : ""}`.slice(0, 300) || undefined,
        ...feeLine,
        success_url: `${back}${sep}done=1`,
        cancel_url: back,
      })); } catch (e) {
        // e.g. bank payments (ACH) not turned on in the Stripe account
        if (pick && /payment method type|us_bank_account|not activated|not enabled|allowed_payment_method/i.test(String((e as Error).message))) return json({ error: "method_off", message: String((e as Error).message).slice(0, 200) }, 400);
        throw e;
      }
      await updateLink(token, { stripe_session: s.id });
      return json({ url: s.url });
    }

    if (action === "status") {
      if (link.status === "paid" || !link.stripe_session) return json({ status: link.status });
      const s = await stripe(`checkout/sessions/${link.stripe_session}`);
      return json({ status: (await syncSession(s)) ?? link.status });
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server", message: String((e as Error).message || e).slice(0, 200) }, 500);
  }
});

// Job Estimator — send email from your own Microsoft 365 / Outlook address (Supabase Edge Function "mail")
//
// What it does
//   • connect    — the person taps "Connect my email"; Microsoft asks them to sign in and approve "send mail as you",
//                  then sends them back here. Each person connects their own mailbox.
//   • status / disconnect
//   • send       — sends one email (to, cc, subject, message, optional PDF attachments) from that person's mailbox.
//                  It lands in their Sent Items like any email they write in Outlook.
//   • odFolders  — lists the folders inside a OneDrive folder (to pick where each property's PDFs go)
//   • odSave     — saves a PDF into a folder in the person's OneDrive (replaces a file of the same name)
//   • calAdd / calUpdate / calDel — puts an event from the app's calendar on the person's Outlook calendar
//                  (which then shows on their phone wherever that Outlook account is set up, e.g. iPhone Calendar)
//
// Secrets (Supabase → Edge Functions → Secrets). Never put these in the app or on GitHub:
//   MS_CLIENT_ID, MS_CLIENT_SECRET   from the app registration at entra.microsoft.com (App registrations)
//   MS_TENANT                        optional: your directory (tenant) ID to allow only your company's accounts;
//                                    default "common" (any work/school or personal Microsoft account)
// In the app registration, add this Web redirect URI exactly:  https://<project-ref>.supabase.co/functions/v1/mail
// API permissions (Microsoft Graph, delegated): offline_access, User.Read, Mail.Send, Files.ReadWrite, Calendars.ReadWrite
// Turn OFF "Verify JWT" for this function (Microsoft sends people back here without a Supabase login;
// every other request is checked below against the person's login).

const CLIENT_ID = (Deno.env.get("MS_CLIENT_ID") ?? "").trim();
const CLIENT_SECRET = (Deno.env.get("MS_CLIENT_SECRET") ?? "").trim();
const TENANT = (Deno.env.get("MS_TENANT") ?? "common").trim() || "common";
const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SERVICE_KEY") ?? "";
const REDIRECT = `${SUPA_URL}/functions/v1/mail`;
const SCOPE = "offline_access User.Read Mail.Send Files.ReadWrite Calendars.ReadWrite";
// people who connected before Outlook calendar / OneDrive saving existed keep working with what they approved
const OLD_SCOPES = ["offline_access User.Read Mail.Send Files.ReadWrite", "offline_access User.Read Mail.Send"];
const LOGIN = `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0`;
const GRAPH = "https://graph.microsoft.com/v1.0";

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

// ---------- who is calling: their Supabase login → company, role and user ----------
async function whoAmI(req: Request) {
  const auth = req.headers.get("authorization") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  if (!auth.startsWith("Bearer ") || !apikey) return null;
  const r = await fetch(`${SUPA_URL}/rest/v1/rpc/my_access`, { method: "POST", headers: { apikey, Authorization: auth, "Content-Type": "application/json" }, body: "{}" });
  if (!r.ok) return null;
  const a = await r.json();
  const u = await fetch(`${SUPA_URL}/auth/v1/user`, { headers: { apikey, Authorization: auth } });
  const user = u.ok ? await u.json() : null;
  if (!a || !a.owner || !a.role || a.role === "pending" || !user?.id) return null;
  return { owner: a.owner as string, role: a.role as string, user: user.id as string };
}

// ---------- Microsoft sign-in ----------
async function tokenCall(params: Record<string, string>, scope = SCOPE) {
  const r = await fetch(`${LOGIN}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope, ...params }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error_description?.split("\r\n")[0] || d.error || "Microsoft sign-in failed");
  return d;
}
async function getConn(user: string) {
  const c = (await dbGet("mail_conn", `user_id=eq.${user}&select=*`))[0];
  if (!c) return null;
  if (!c.access_token || !c.access_exp || new Date(c.access_exp).getTime() < Date.now() + 60_000) {
    let t;
    for (const sc of [SCOPE, ...OLD_SCOPES]) {
      try { t = await tokenCall({ grant_type: "refresh_token", refresh_token: c.refresh_token }, sc); break; }
      catch (e) { if (sc === OLD_SCOPES[OLD_SCOPES.length - 1]) throw e; }
    }
    c.access_token = t.access_token;
    c.refresh_token = t.refresh_token ?? c.refresh_token;
    c.access_exp = new Date(Date.now() + (t.expires_in ?? 3600) * 1000).toISOString();
    await dbPatch("mail_conn", `user_id=eq.${user}`, { access_token: c.access_token, refresh_token: c.refresh_token, access_exp: c.access_exp });
  }
  return c;
}

// ---------- Outlook calendar ----------
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function evGraph(b: any) {
  const date = String(b.date ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("bad date");
  const tz = /^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$/.test(String(b.tz ?? "")) ? String(b.tz) : "UTC";
  const plus = (d: string, days: number) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + days); return x.toISOString().slice(0, 10); };
  let start: string, end: string;
  if (b.allDay) {
    // endDate: last day of a multi-day item (a trade on site several days); defaults to the same day
    const last = /^\d{4}-\d{2}-\d{2}$/.test(String(b.endDate ?? "")) && String(b.endDate) >= date ? String(b.endDate) : date;
    start = `${date}T00:00:00`; end = `${plus(last, 1)}T00:00:00`;
  }
  else {
    const s = HHMM.test(String(b.start)) ? String(b.start) : "09:00";
    let e = HHMM.test(String(b.end)) ? String(b.end) : "";
    let ed = date;
    if (!e || e <= s) { const m = (+s.slice(0, 2)) * 60 + (+s.slice(3)) + 60; if (m >= 1440) ed = plus(date, 1); e = `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; }
    start = `${date}T${s}:00`; end = `${ed}T${e}:00`;
  }
  // a timed item over several days (a trade on site 8–4 for three days) repeats each day; weekdays only unless the job works weekends
  const last = /^\d{4}-\d{2}-\d{2}$/.test(String(b.endDate ?? "")) ? String(b.endDate) : date;
  const recurrence = !b.allDay && last > date
    ? { pattern: b.weekdays ? { type: "weekly", interval: 1, daysOfWeek: ["monday", "tuesday", "wednesday", "thursday", "friday"], firstDayOfWeek: "sunday" } : { type: "daily", interval: 1 },
        range: { type: "endDate", startDate: date, endDate: last } }
    : null;
  return {
    subject: String(b.title ?? "Event").slice(0, 250) || "Event",
    body: { contentType: "text", content: String(b.notes ?? "").slice(0, 8000) },
    start: { dateTime: start, timeZone: tz }, end: { dateTime: end, timeZone: tz },
    isAllDay: !!b.allDay, showAs: "busy", sensitivity: b.priv ? "private" : "normal",
    location: { displayName: String(b.loc ?? "").slice(0, 250) },
    ...(recurrence ? { recurrence } : {}),
  };
}
async function calendar(c: any, action: string, body: any) {
  const H = { Authorization: `Bearer ${c.access_token}`, "Content-Type": "application/json" };
  const id = String(body.id ?? "");
  if ((action === "calUpdate" || action === "calDel") && !/^[A-Za-z0-9_\-=+/]{10,400}$/.test(id)) return json({ error: "bad id" }, 400);
  const url = `${GRAPH}/me/events${id && action !== "calAdd" ? "/" + encodeURIComponent(id) : ""}`;
  let ev: any;
  if (action !== "calDel") { try { ev = evGraph(body); } catch { return json({ error: "Pick a date for the event." }, 400); } }
  if (action === "calUpdate" && !ev.recurrence) ev.recurrence = null; // was repeating, now a single day
  const r = await fetch(url, { method: action === "calAdd" ? "POST" : action === "calUpdate" ? "PATCH" : "DELETE", headers: H, body: ev ? JSON.stringify(ev) : undefined });
  if (r.status === 403 || r.status === 401) return json({ error: "reconnect" }, 409);
  if (r.status === 404) return action === "calDel" ? json({ ok: true }) : json({ error: "gone" }, 404);
  if (!r.ok) { const t = await r.text(); return json({ error: "Outlook said: " + (t.match(/"message":"([^"]+)/)?.[1] ?? r.status) }, 502); }
  if (action === "calDel") return json({ ok: true });
  const d = await r.json();
  return json({ ok: true, id: d.id, link: d.webLink ?? "" });
}

// ---------- the email ----------
const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
const escH = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// plain text → simple HTML: keeps line breaks, makes web links clickable
// a line like "Review and sign here: https://…" or "View and pay: https://…" becomes a big button
const BTN_LINE = /^(Review and sign[^:\n]{0,40}|Pay online[^:\n]{0,40}|View and pay[^:\n]{0,40}): *(https:\/\/\S+)$/gm;
const button = (label: string, url: string, color: string) =>
  `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:14px 0"><tr><td bgcolor="${color}" style="border-radius:8px;background:${color}">` +
  `<a href="${url}" target="_blank" style="display:inline-block;padding:13px 26px;font-family:Segoe UI,Arial,sans-serif;font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px">${label}</a>` +
  `</td></tr></table>`;
const toHtml = (t: string, accent?: unknown) => {
  const color = /^#[0-9a-f]{6}$/i.test(String(accent ?? "")) ? String(accent) : "#0f4c4a";
  const btns: string[] = [];
  const marked = t.replace(BTN_LINE, (_m, label: string, url: string) => {
    btns.push(button(escH(label.trim()), escH(url), color));
    return `\u0000${btns.length - 1}\u0000`;
  });
  const html = escH(marked).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)"']/g, (u) => `<a href="${u}">${u}</a>`).replace(/\r?\n/g, "<br>")
    .replace(/(?:<br>)?\u0000(\d+)\u0000(?:<br>)?/g, (_m, i) => btns[+i]);
  return `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#111">${html}</div>`;
};
// the sender's own signature (the app sends it already tidied): formatting, links and small pictures only
function signature(s: any): { html: string; inline: any[] } {
  const raw = String(s?.html ?? "");
  if (!raw || raw.length > 30_000) return { html: "", inline: [] };
  const inline: any[] = [];
  for (const i of (Array.isArray(s.images) ? s.images : []).slice(0, 4)) {
    const cid = String(i?.cid ?? ""), type = String(i?.type ?? ""), data = String(i?.data ?? "");
    if (!/^sig\d$/.test(cid) || !/^image\/(png|jpeg|gif)$/.test(type) || data.length > 200_000 || !/^[A-Za-z0-9+/=]+$/.test(data)) continue;
    inline.push({ "@odata.type": "#microsoft.graph.fileAttachment", name: `${cid}.${type === "image/jpeg" ? "jpg" : type.slice(6)}`, contentType: type, contentBytes: data, contentId: cid, isInline: true });
  }
  const html = raw.replace(/<(script|style|iframe|object|embed|form|svg)\b[\s\S]*?<\/\1\s*>/gi, "").replace(/<\/?(script|style|iframe|object|embed|form|svg|meta|link|base|input)\b[^>]*>/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "").replace(/javascript:/gi, "");
  return { html: `<div style="margin-top:22px;font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#111">${html}</div>`, inline };
}
const list = (v: unknown) => (Array.isArray(v) ? v : String(v ?? "").split(/[,;]/)).map((x) => String(x).trim()).filter(Boolean);

async function send(c: any, body: any) {
  const to = list(body.to), cc = list(body.cc);
  if (!to.length) return json({ error: "Add who it goes to." }, 400);
  if (to.length + cc.length > 10) return json({ error: "Send to 10 people or fewer at a time." }, 400);
  const bad = [...to, ...cc].find((a) => !EMAIL.test(a));
  if (bad) return json({ error: `“${bad}” isn't an email address.` }, 400);
  const subject = String(body.subject ?? "").trim().slice(0, 250);
  const text = String(body.text ?? "").slice(0, 50_000);
  if (!subject) return json({ error: "Add a subject." }, 400);
  const files = Array.isArray(body.attachments) ? body.attachments.slice(0, 5) : [];
  let size = 0;
  const attachments = [];
  for (const f of files) {
    const name = String(f?.name ?? "").replace(/[\\/:*?"<>|]+/g, "").trim().slice(0, 120) || "Document.pdf";
    const data = String(f?.data ?? "");
    if (!/^[A-Za-z0-9+/=]+$/.test(data)) return json({ error: "An attachment couldn't be read." }, 400);
    if (String(f?.type ?? "") !== "application/pdf") return json({ error: "Only PDF attachments can be sent." }, 400);
    size += data.length;
    attachments.push({ "@odata.type": "#microsoft.graph.fileAttachment", name, contentType: "application/pdf", contentBytes: data });
  }
  if (size > 3_900_000) return json({ error: "The attachment is too big to email (over about 3 MB). Send the link instead." }, 413);
  const sig = signature(body.sig);
  attachments.push(...sig.inline);
  const message: any = {
    subject,
    body: { contentType: "HTML", content: toHtml(text, body.accent) + sig.html },
    toRecipients: to.map((address) => ({ emailAddress: { address } })),
  };
  if (cc.length) message.ccRecipients = cc.map((address) => ({ emailAddress: { address } }));
  if (attachments.length) message.attachments = attachments;
  const r = await fetch(`${GRAPH}/me/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${c.access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ message, saveToSentItems: true }),
  });
  if (r.status === 202) return json({ ok: true, from: c.email });
  const d = await r.json().catch(() => ({}));
  const code = d?.error?.code ?? "";
  console.error("sendMail", r.status, code, d?.error?.message);
  if (r.status === 401 || code === "InvalidAuthenticationToken") return json({ error: "reconnect" }, 409);
  if (code === "ErrorAccessDenied" || r.status === 403) return json({ error: "Your mailbox didn't allow sending. Reconnect your email in Settings, or ask your Microsoft 365 admin." }, 403);
  if (r.status === 429) return json({ error: "Microsoft says you're sending too fast. Wait a minute and try again." }, 429);
  return json({ error: `Microsoft couldn't send it (${d?.error?.message || r.status}).` }, 502);
}

// ---------- OneDrive: property folders ----------
const seg = (s: unknown) => String(s ?? "").replace(/[\\:*?"<>|#%]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+|\.+$/g, "").slice(0, 120);
const odPath = (p: unknown) => String(p ?? "").split("/").map(seg).filter(Boolean);
const enc = (parts: string[]) => parts.map(encodeURIComponent).join("/");
const item = (parts: string[]) => parts.length ? `${GRAPH}/me/drive/root:/${enc(parts)}:` : `${GRAPH}/me/drive/root`;
async function odErr(r: Response, what: string) {
  const d = await r.json().catch(() => ({}));
  const code = d?.error?.code ?? "";
  console.error(what, r.status, code, d?.error?.message);
  if (r.status === 401 || r.status === 403 || code === "InvalidAuthenticationToken" || code === "accessDenied") return json({ error: "reconnect_files" }, 409);
  if (r.status === 404 || code === "itemNotFound") return json({ error: "no_folder" }, 404);
  if (r.status === 429) return json({ error: "Microsoft says slow down. Wait a minute and try again." }, 429);
  return json({ error: `OneDrive didn't accept it (${d?.error?.message || r.status}).` }, 502);
}
async function odFolders(c: any, body: any) {
  const parts = odPath(body.path);
  const out: string[] = [];
  let next = `${item(parts)}/children?$select=name,folder&$top=999`;
  for (let i = 0; next && i < 10; i++) {
    const r = await fetch(next, { headers: { Authorization: `Bearer ${c.access_token}` } });
    if (!r.ok) return await odErr(r, "odFolders");
    const d = await r.json();
    for (const x of d.value ?? []) if (x.folder) out.push(x.name);
    next = d["@odata.nextLink"] ?? "";
  }
  return json({ ok: true, path: parts.join("/"), folders: out.sort((a, b) => a.localeCompare(b)) });
}
async function odSave(c: any, body: any) {
  const parts = odPath(body.path);
  if (!parts.length) return json({ error: "no_folder" }, 400);
  const name = (seg(body.name).replace(/\.pdf$/i, "") || "Document") + ".pdf";
  const data = String(body.data ?? "");
  if (!data || !/^[A-Za-z0-9+/=]+$/.test(data)) return json({ error: "The PDF couldn't be read." }, 400);
  const bytes = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));
  if (bytes.length > 60_000_000) return json({ error: "The PDF is too big to save." }, 413);
  const auth = { Authorization: `Bearer ${c.access_token}` };
  if (body.create) { // make the property's folder if it isn't there yet
    const parent = parts.slice(0, -1);
    const r = await fetch(`${item(parent)}/children`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ name: parts[parts.length - 1], folder: {}, "@microsoft.graph.conflictBehavior": "fail" }) });
    if (!r.ok && r.status !== 409) return await odErr(r, "odMkdir");
  } else {
    const r = await fetch(`${item(parts)}?$select=id,folder`, { headers: auth });
    if (!r.ok) return await odErr(r, "odFolder");
  }
  const target = `${GRAPH}/me/drive/root:/${enc([...parts, name])}:`;
  let r: Response;
  if (bytes.length <= 3_500_000) {
    r = await fetch(`${target}/content?@microsoft.graph.conflictBehavior=replace`, { method: "PUT", headers: { ...auth, "Content-Type": "application/pdf" }, body: bytes });
  } else { // bigger files go up in pieces
    const s = await fetch(`${target}/createUploadSession`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "replace" } }) });
    if (!s.ok) return await odErr(s, "odSession");
    const up = (await s.json()).uploadUrl as string;
    const CH = 320 * 1024 * 10;
    r = new Response(null, { status: 500 });
    for (let at = 0; at < bytes.length; at += CH) {
      const end = Math.min(bytes.length, at + CH);
      r = await fetch(up, { method: "PUT", headers: { "Content-Range": `bytes ${at}-${end - 1}/${bytes.length}` }, body: bytes.slice(at, end) });
      if (!r.ok && r.status !== 202) break;
    }
  }
  if (!r.ok) return await odErr(r, "odSave");
  const d = await r.json().catch(() => ({}));
  return json({ ok: true, name: d.name ?? name, url: d.webUrl ?? null, path: parts.join("/") });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  try {
    // Microsoft sends the person back here after they approve (or cancel)
    if (req.method === "GET" && url.searchParams.get("state")) {
      const state = url.searchParams.get("state")!;
      const st = (await dbGet("mail_state", `state=eq.${encodeURIComponent(state)}&select=*`))[0];
      if (!st) return new Response("This sign-in link has expired. Go back to the app and click Connect again.", { status: 400 });
      await dbDelete("mail_state", `state=eq.${encodeURIComponent(state)}`);
      const back = (ok: boolean, why = "") => Response.redirect(`${st.back}${st.back.includes("?") ? "&" : "?"}mail=${ok ? "connected" : "error"}${why ? "&why=" + encodeURIComponent(why) : ""}`, 302);
      if (Date.now() - new Date(st.created_at).getTime() > 15 * 60_000) return back(false, "expired");
      const code = url.searchParams.get("code");
      if (!code) return back(false, url.searchParams.get("error_description")?.split("\r\n")[0] || url.searchParams.get("error") || "cancelled");
      let t;
      try { t = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: REDIRECT }); } catch (e) { return back(false, String((e as Error).message).slice(0, 200)); }
      if (!t.refresh_token) return back(false, "Microsoft didn't allow staying connected (offline_access).");
      const me = await fetch(`${GRAPH}/me?$select=displayName,mail,userPrincipalName`, { headers: { Authorization: `Bearer ${t.access_token}` } }).then((r) => r.ok ? r.json() : {}).catch(() => ({}));
      await dbUpsert("mail_conn", {
        user_id: st.user_id, owner_id: st.owner_id, email: me.mail || me.userPrincipalName || "", name: me.displayName || "",
        access_token: t.access_token, refresh_token: t.refresh_token,
        access_exp: new Date(Date.now() + (t.expires_in ?? 3600) * 1000).toISOString(), connected_at: new Date().toISOString(),
      });
      return back(true);
    }
    if (req.method !== "POST") return json({ error: "POST only" }, 405);
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");
    if (action === "ping") return json({ ok: true, keys: !!(CLIENT_ID && CLIENT_SECRET), db: !!SERVICE_KEY });

    const who = await whoAmI(req);
    if (!who) return json({ error: "signin" }, 401);
    if (!CLIENT_ID || !CLIENT_SECRET || !SERVICE_KEY) return json({ error: "not_configured" }, 503);

    if (action === "status") {
      const c = (await dbGet("mail_conn", `user_id=eq.${who.user}&select=email,name,connected_at`))[0];
      return json({ connected: !!c, email: c?.email ?? null, name: c?.name ?? null, connected_at: c?.connected_at ?? null });
    }
    if (action === "connect") {
      const origin = req.headers.get("origin") ?? "";
      const back = String(body.back || "");
      if (!origin || !back.startsWith(origin + "/") || !/^(https:\/\/|http:\/\/localhost[:/])/.test(back)) return json({ error: "bad_return" }, 400);
      const b = new Uint8Array(24); crypto.getRandomValues(b);
      const state = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
      await dbUpsert("mail_state", { state, owner_id: who.owner, user_id: who.user, back });
      const u = new URL(`${LOGIN}/authorize`);
      u.search = new URLSearchParams({ client_id: CLIENT_ID, response_type: "code", redirect_uri: REDIRECT, response_mode: "query", scope: SCOPE, state, prompt: "select_account" }).toString();
      return json({ url: u.toString() });
    }
    if (action === "disconnect") {
      await dbDelete("mail_conn", `user_id=eq.${who.user}`);
      return json({ ok: true });
    }
    if (action === "send") {
      let c;
      try { c = await getConn(who.user); } catch { return json({ error: "reconnect" }, 409); }
      if (!c) return json({ error: "not_connected" }, 409);
      return await send(c, body);
    }
    if (action === "odFolders" || action === "odSave") {
      let c;
      try { c = await getConn(who.user); } catch { return json({ error: "reconnect" }, 409); }
      if (!c) return json({ error: "not_connected" }, 409);
      return action === "odFolders" ? await odFolders(c, body) : await odSave(c, body);
    }
    if (action === "calAdd" || action === "calUpdate" || action === "calDel") {
      let c;
      try { c = await getConn(who.user); } catch { return json({ error: "reconnect" }, 409); }
      if (!c) return json({ error: "not_connected" }, 409);
      return await calendar(c, action, body);
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server", message: String((e as Error).message || e).slice(0, 300) }, 500);
  }
});

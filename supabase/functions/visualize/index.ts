// Job Estimator — website before/after visualizer (Supabase Edge Function "visualize")
//
// The public page viz.html (linked from your website) lets a homeowner upload a photo of a room, write their ideas, pick a style,
// and see an AI picture of the same room remodeled. To see it they leave their name and phone, so every visitor
// becomes a website request in Leads, with the before photo and each after picture attached.
//
//   config  — the page asks for the company name, phone and logo (and whether the visualizer is turned on)
//   render  — makes one "after" picture; the first one also creates the website request
//   request — the homeowner taps "Get a free quote": adds their address and notes to the same request
//
// Secrets (Supabase → Edge Functions → Secrets). Never put them in the app or on GitHub:
//   RENDER_API_KEY   the image provider's key (Replicate: replicate.com → Account → API tokens)
//   RENDER_MODEL     optional, default "google/nano-banana-pro" (any Replicate image-editing model works)
// Supabase provides SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY automatically.
//
// Turn OFF "Enforce JWT verification" (homeowners use it without logging in). Spending is limited by:
// the company's daily cap (Settings → Website quote form), 4 pictures per visitor, 6 per phone number a day.
// Also set a monthly spend limit at Replicate.

const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SERVICE_KEY") ?? "";
const PER_VISITOR = 4, PER_PHONE = 6;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ---------- database and storage (service key) ----------
const H = () => ({ apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" });
async function dbGet(path: string) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${path}`, { headers: H() });
  if (!r.ok) throw new Error("db read " + r.status + " " + (await r.text()).slice(0, 200));
  return await r.json();
}
async function dbCount(path: string) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${path}`, { method: "HEAD", headers: { ...H(), Prefer: "count=exact" } });
  const m = (r.headers.get("content-range") || "").match(/\/(\d+)$/);
  return m ? +m[1] : 0;
}
async function dbInsert(table: string, row: unknown) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${table}`, { method: "POST", headers: { ...H(), Prefer: "return=representation" }, body: JSON.stringify(row) });
  if (!r.ok) throw new Error("db write " + r.status + " " + (await r.text()).slice(0, 200));
  return (await r.json())[0];
}
async function dbPatch(path: string, patch: unknown) {
  const r = await fetch(`${SUPA_URL}/rest/v1/${path}`, { method: "PATCH", headers: { ...H(), Prefer: "return=minimal" }, body: JSON.stringify(patch) });
  if (!r.ok) throw new Error("db write " + r.status + " " + (await r.text()).slice(0, 200));
}
async function dbDelete(path: string) {
  await fetch(`${SUPA_URL}/rest/v1/${path}`, { method: "DELETE", headers: { ...H(), Prefer: "return=minimal" } });
}
async function putPhoto(path: string, bytes: Uint8Array) {
  const r = await fetch(`${SUPA_URL}/storage/v1/object/photos/${path}`, {
    method: "POST",
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "image/jpeg", "x-upsert": "true" },
    body: bytes,
  });
  if (!r.ok) throw new Error("photo upload " + r.status + " " + (await r.text()).slice(0, 200));
}
const fromDataUrl = (d: string) => {
  const b = atob(d.split(",")[1] || ""), out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
};
const toDataUrl = (buf: Uint8Array, type: string) => {
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(bin)}`;
};

// ---------- the image model (Replicate) ----------
// Default: Google Nano Banana Pro (strong at real remodels: new cabinets, layouts, materials). Change it with the
// RENDER_MODEL secret. Each model names its inputs differently, so we read the model's own input list from Replicate
// and fill in the photo, the shape of the picture, the size and the file type to match.
const DEFAULT_MODEL = "google/nano-banana-pro";
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
// deno-lint-ignore no-explicit-any
type Json = any;
const SCHEMAS: Record<string, { props: Json; comps: Json }> = {};
async function modelSchema(key: string, model: string) {
  if (SCHEMAS[model]) return SCHEMAS[model];
  try {
    const r = await fetch(`https://api.replicate.com/v1/models/${model}`, { headers: { Authorization: `Bearer ${key}` } });
    const m = await r.json();
    const comps = m?.latest_version?.openapi_schema?.components?.schemas ?? {};
    const props = comps?.Input?.properties ?? {};
    if (Object.keys(props).length) SCHEMAS[model] = { props, comps };
    return { props, comps };
  } catch (_e) { return { props: {}, comps: {} }; }
}
function buildInput(s: { props: Json; comps: Json }, prompt: string, image: string, model: string) {
  const { props, comps } = s;
  if (!Object.keys(props).length) // couldn't read the model's input list: use the names we know
    return model.startsWith("google/nano-banana")
      ? { prompt, image_input: [image], aspect_ratio: "match_input_image", resolution: "2K", output_format: "jpg" }
      : { prompt, input_image: image, aspect_ratio: "match_input_image", output_format: "jpg", safety_tolerance: 2 };
  const choices = (k: string): string[] => {
    const p = props[k]; if (!p) return [];
    if (Array.isArray(p.enum)) return p.enum.map(String);
    const ref = p.allOf?.[0]?.$ref ?? p.$ref; const name = typeof ref === "string" ? ref.split("/").pop() : "";
    return Array.isArray(comps?.[name]?.enum) ? comps[name].enum.map(String) : [];
  };
  const input: Record<string, unknown> = { prompt };
  const imgKey = ["image_input", "input_images", "images", "image_urls", "input_image", "image"].find((k) => k in props) ?? "input_image";
  input[imgKey] = props[imgKey]?.type === "array" ? [image] : image;
  const pick = (k: string, want: string[]) => { const c = choices(k); const v = want.find((w) => c.includes(w)); if (v) input[k] = v; };
  pick("aspect_ratio", ["match_input_image", "match_input"]);
  pick("resolution", ["2K", "2k", "2048"]);
  pick("output_format", ["jpg", "jpeg", "webp", "png"]);
  if ("safety_tolerance" in props) input.safety_tolerance = 2;
  if ("output_quality" in props) input.output_quality = 92;
  if ("num_outputs" in props) input.num_outputs = 1;
  if ("allow_fallback_model" in props) input.allow_fallback_model = true;
  return input;
}
async function replicate(key: string, model: string, image: string, prompt: string) {
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "wait=55" };
  const input = buildInput(await modelSchema(key, model), prompt, image, model);
  const start = await fetch(`https://api.replicate.com/v1/models/${model}/predictions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ input }),
  });
  let p = await start.json().catch(() => ({}));
  if (!start.ok) throw new Error(p?.detail || p?.title || `Image service error ${start.status}`);
  const until = Date.now() + 100_000;
  while (p && (p.status === "starting" || p.status === "processing") && Date.now() < until) {
    await sleep(2000);
    const r = await fetch(p.urls?.get ?? `https://api.replicate.com/v1/predictions/${p.id}`, { headers: { Authorization: `Bearer ${key}` } });
    p = await r.json().catch(() => ({}));
  }
  if (p?.status !== "succeeded") throw new Error(p?.error ? String(p.error) : "timeout");
  const out = Array.isArray(p.output) ? p.output[0] : p.output;
  if (!out || typeof out !== "string") throw new Error("no picture");
  const img = await fetch(out);
  if (!img.ok) throw new Error("download");
  return new Uint8Array(await img.arrayBuffer());
}

// ---------- what to ask the model for ----------
const ROOMS = ["Kitchen", "Bathroom", "Basement", "Living room", "Bedroom", "Dining room", "Laundry room", "Outside of the house"];
const STYLES: Record<string, string> = {
  "Modern": "clean lines, flat-panel cabinetry or built-ins, matte black or brushed fixtures, neutral palette with warm wood accents",
  "Farmhouse": "white shaker cabinetry, warm wood, black hardware, shiplap accents, apron-front or classic fixtures",
  "Transitional": "soft white and greige palette, shaker style, brushed nickel, quartz surfaces, timeless and calm",
  "Classic": "traditional raised-panel details, crown molding, warm tones, polished nickel and marble-look surfaces",
  "Coastal": "light and airy, white and soft blue, natural textures, light oak flooring",
  "Industrial": "dark metal accents, concrete-look surfaces, exposed elements, warm Edison lighting",
  "Bright & white": "all-white finishes, light wood floors, lots of natural light, simple brass accents",
  "Dark & moody": "deep green or navy cabinetry and walls, brass fixtures, warm lighting, rich wood",
};
// how big a change: a light refresh, a full remodel (the default) or a dream remodel
const SCOPES: Record<string, string> = {
  refresh: "a cosmetic refresh: new paint, lighting, hardware, faucets and fixtures, with updated decor",
  full: "a full renovation: all new flooring, cabinetry and built-ins, countertops, tile, fixtures, lighting, trim, doors and paint",
  dream: "a high-end dream renovation: premium custom finishes throughout, statement lighting, designer tile and stone, and smart layout improvements",
};
// The homeowner's own ideas lead the request, so the picture shows what they asked for, not just new paint colors.
function buildPrompt(room: string, style: string, idea: string, scope: string) {
  const outside = room === "Outside of the house";
  const what = outside ? "the outside of this house" : `this ${room.toLowerCase()}`;
  const sc = SCOPES[scope] ?? SCOPES.full;
  const parts = [
    idea
      ? `Edit this photo to show ${what} after a renovation. The homeowner asked for these changes, and each one must be clearly visible in the picture: ${idea}.`
      : `Edit this photo to show ${what} after ${sc}.`,
    idea ? `Beyond that, it is ${sc}.` : "",
    style ? `Design style: ${style.toLowerCase()} (${STYLES[style]}).` : "Pick finishes and colors that go with the homeowner's ideas and with the house.",
    outside
      ? "Changes can include new siding, stone or brick accents, trim, roof, front door, garage door, porch, columns, railings, lighting, walkway and landscaping. Keep the same house footprint, roofline, window and door openings, and the same camera angle."
      : scope === "refresh"
        ? "Keep the layout and the cabinets in place. Keep the windows, doors, ceiling height and camera angle."
        : "This is a real remodel, not only new paint colors: visibly replace the materials and fixtures, and add or change the features the homeowner asked for, such as an island, a walk-in shower, built-ins, a bar or an opened-up wall. Keep the windows, exterior doors, ceiling height and camera angle so it is clearly the same room.",
    room === "Basement" ? "If the basement is unfinished, show it fully finished: framed and drywalled walls, a finished ceiling, flooring and lighting." : "",
    "Photorealistic, like a professional photo of the finished work: bright natural light, sharp detail. Remove clutter. No people, no text, no watermarks.",
  ];
  return parts.filter(Boolean).join(" ");
}

// ---------- the company's settings (copied from the app to quote_forms) ----------
async function company(owner: string) {
  const rows = await dbGet(`quote_forms?owner_id=eq.${owner}&select=data`);
  const d = rows[0]?.data ?? null;
  return d;
}
const validOwner = (s: string) => /^[0-9a-f-]{36}$/i.test(s);
const validSid = (s: string) => /^[A-Za-z0-9_-]{16,64}$/.test(s);
const clip = (s: unknown, n: number) => String(s ?? "").trim().slice(0, n);
const digits = (s: string) => s.replace(/\D/g, "");
const dayAgo = () => new Date(Date.now() - 86400_000).toISOString();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  if (!SUPA_URL || !SERVICE_KEY) return json({ error: "not_configured" }, 500);
  let b: Record<string, unknown> = {};
  try { b = await req.json(); } catch (_e) { return json({ error: "bad_request" }, 400); }
  const owner = String(b.owner ?? "");
  if (!validOwner(owner)) return json({ error: "bad_link" }, 400);

  try {
    const co = await company(owner);
    const on = !!(co && co.viz);

    if (b.action === "config") {
      if (!co) return json({ status: "missing" });
      return json({ status: on ? "open" : "off", company: co.company || "", phone: co.phone || "", logo: co.logo || "", rooms: ROOMS, styles: Object.keys(STYLES) });
    }
    if (!on) return json({ error: "off" }, 403);

    if (b.action === "render") {
      const key = Deno.env.get("RENDER_API_KEY") ?? "";
      if (!key) return json({ error: "setup" }, 503);
      const sid = String(b.sid ?? ""), image = String(b.image ?? "");
      const room = ROOMS.includes(String(b.room)) ? String(b.room) : "", style = STYLES[String(b.style)] ? String(b.style) : "";
      const idea = clip(b.idea, 500).replace(/[\r\n]+/g, " "), scope = SCOPES[String(b.scope)] ? String(b.scope) : "full";
      const look = style || "Their own ideas";
      const name = clip(b.name, 120), phone = clip(b.phone, 30), email = clip(b.email, 160), zip = clip(b.zip, 10);
      if (!validSid(sid) || !room || (!style && !idea)) return json({ error: "bad_request" }, 400);
      if (!/^data:image\/(jpeg|png);base64,/.test(image) || image.length > 6_000_000) return json({ error: "photo" }, 400);
      if (!name || digits(phone).length < 10 || (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) return json({ error: "contact" }, 400);

      // spending limits
      const cap = Math.max(0, Math.min(500, Math.round(+co.vizCap || 40)));
      const since = dayAgo();
      if (await dbCount(`viz_log?owner_id=eq.${owner}&created_at=gt.${since}`) >= cap) return json({ error: "busy" }, 429);
      const mine: { n: number; lead_id: number | null }[] = await dbGet(`viz_log?owner_id=eq.${owner}&sid=eq.${sid}&select=n,lead_id&order=n.desc`);
      if (mine.length >= PER_VISITOR) return json({ error: "limit" }, 429);
      if (await dbCount(`viz_log?owner_id=eq.${owner}&phone=eq.${digits(phone)}&created_at=gt.${since}`) >= PER_PHONE) return json({ error: "limit" }, 429);

      const n = (mine[0]?.n ?? 0) + 1;
      const log = await dbInsert("viz_log", { owner_id: owner, sid, n, phone: digits(phone), lead_id: mine.find((m) => m.lead_id)?.lead_id ?? null });
      let after: Uint8Array;
      try {
        after = await replicate(key, Deno.env.get("RENDER_MODEL") || DEFAULT_MODEL, image, buildPrompt(room, style, idea, scope));
      } catch (e) {
        await dbDelete(`viz_log?id=eq.${log.id}`); // a failed picture doesn't count against anyone
        console.error(e);
        return json({ error: (e as Error).message === "timeout" ? "slow" : "render" }, 502);
      }

      // keep the pictures with the request (private: only the company's team can see them)
      const dir = `${owner}/web/${sid}`, at = new Date().toISOString();
      const photos: { path: string; caption: string; at: string }[] = [];
      if (n === 1) { await putPhoto(`${dir}/before.jpg`, fromDataUrl(image)); photos.push({ path: `${dir}/before.jpg`, caption: `Before: ${room}`, at }); }
      await putPhoto(`${dir}/after-${n}.jpg`, after);
      photos.push({ path: `${dir}/after-${n}.jpg`, caption: `After idea: ${look}${idea ? " · " + idea : ""}`, at });

      let leadId = log.lead_id as number | null;
      if (!leadId) {
        const lead = await dbInsert("web_leads", {
          owner_id: owner,
          data: {
            name, phone, email, zip, services: [room === "Outside of the house" ? "Exterior" : room], source: "visualizer",
            message: `Tried the before/after tool: ${room} · ${look}`,
            details: `Tried the before/after tool on the website: ${room}, ${style ? style + " style" : "their own ideas"}${idea ? ". Their idea: " + idea : ""}.`,
            styles: [look], photos, page: clip(b.page, 200), received: at,
          },
        });
        leadId = lead.id;
        await dbPatch(`viz_log?owner_id=eq.${owner}&sid=eq.${sid}`, { lead_id: leadId });
      } else {
        const [row] = await dbGet(`web_leads?id=eq.${leadId}&select=data`);
        const d = row?.data ?? {};
        const styles = Array.from(new Set([...(d.styles ?? []), look]));
        const ideas = idea ? [d.details, "Another idea: " + idea].filter(Boolean).join("\n") : d.details;
        await dbPatch(`web_leads?id=eq.${leadId}`, { data: { ...d, styles, details: ideas, photos: [...(d.photos ?? []), ...photos] }, updated_at: at });
      }
      return json({ after: toDataUrl(after, "image/jpeg"), left: PER_VISITOR - n });
    }

    if (b.action === "request") {
      const sid = String(b.sid ?? "");
      if (!validSid(sid)) return json({ error: "bad_request" }, 400);
      const [m] = await dbGet(`viz_log?owner_id=eq.${owner}&sid=eq.${sid}&lead_id=not.is.null&select=lead_id&limit=1`);
      if (!m) return json({ error: "bad_request" }, 400);
      const [row] = await dbGet(`web_leads?id=eq.${m.lead_id}&select=data`);
      const d = row?.data ?? {}, note = clip(b.details, 2000);
      await dbPatch(`web_leads?id=eq.${m.lead_id}`, {
        data: {
          ...d, wantsQuote: true, address: clip(b.address, 200) || d.address || "", city: clip(b.city, 80) || d.city || "",
          best: clip(b.best, 40) || d.best || "", details: [d.details, note ? "They added: " + note : ""].filter(Boolean).join("\n"),
          message: "Wants a free quote after trying the before/after tool",
        },
        updated_at: new Date().toISOString(),
      });
      return json({ ok: true });
    }
    return json({ error: "bad_request" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: "server" }, 500);
  }
});

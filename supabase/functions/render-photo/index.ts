// Job Estimator — photoreal room pictures (Supabase Edge Function "render-photo")
//
// The app's 3D room view sends a snapshot of what's on screen (a JPEG data URL) and a description of the finishes
// (paint, flooring, doors, furniture). An image model turns the snapshot into a photo-style picture with the same
// layout. Nothing about the customer is sent: no name, no address.
//
// Secrets (Supabase → Edge Functions → Secrets). Never put them in the app or on GitHub:
//   RENDER_API_KEY   the image provider's API key (Replicate by default: replicate.com → Account → API tokens)
//   RENDER_MODEL     optional, default "black-forest-labs/flux-kontext-pro" (any Replicate image-edit model that takes
//                    prompt + input_image works; check its price on replicate.com first)
// Until RENDER_API_KEY is set, this function answers { setup: true } and the app says it isn't set up yet.
// Leave "Enforce JWT verification" ON; the caller must also be an approved member of a company.
// Set a monthly spend limit at the provider. Deploy and test on the test Supabase project first.

const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// who is calling: their Supabase login → company and role (same check as ai-estimate and qbo)
async function whoAmI(req: Request) {
  const auth = req.headers.get("authorization") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  if (!auth.startsWith("Bearer ") || !apikey) return null;
  const r = await fetch(`${SUPA_URL}/rest/v1/rpc/my_access`, { method: "POST", headers: { apikey, Authorization: auth, "Content-Type": "application/json" }, body: "{}" });
  if (!r.ok) return null;
  const a = await r.json();
  if (!a || !a.owner || !a.role || a.role === "pending" || a.role === "declined") return null;
  return { owner: a.owner as string, role: a.role as string };
}

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

// Replicate: start a prediction, wait for it (up to ~90 s), return the picture's URL
async function replicate(key: string, model: string, image: string, prompt: string) {
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "wait=55" };
  const start = await fetch(`https://api.replicate.com/v1/models/${model}/predictions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ input: { prompt, input_image: image, aspect_ratio: "match_input_image", output_format: "jpg", safety_tolerance: 2 } }),
  });
  let p = await start.json().catch(() => ({}));
  if (!start.ok) throw new Error(p?.detail || p?.title || `Image service error ${start.status}`);
  const until = Date.now() + 90_000;
  while (p && (p.status === "starting" || p.status === "processing") && Date.now() < until) {
    await sleep(2000);
    const r = await fetch(p.urls?.get ?? `https://api.replicate.com/v1/predictions/${p.id}`, { headers: { Authorization: `Bearer ${key}` } });
    p = await r.json().catch(() => ({}));
  }
  if (p?.status !== "succeeded") throw new Error(p?.error ? String(p.error) : "The picture took too long. Try again.");
  const out = Array.isArray(p.output) ? p.output[0] : p.output;
  if (!out || typeof out !== "string") throw new Error("The image service didn't send a picture back.");
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const who = await whoAmI(req);
  if (!who) return json({ error: "Sign in with an approved login to make pictures." }, 401);

  const key = Deno.env.get("RENDER_API_KEY") ?? "";
  if (!key) return json({ setup: true, error: "Photoreal pictures aren't set up yet (RENDER_API_KEY is missing)." }, 501);
  const model = Deno.env.get("RENDER_MODEL") || "black-forest-labs/flux-kontext-pro";

  let body: { image?: string; prompt?: string } = {};
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const image = String(body.image ?? ""), prompt = String(body.prompt ?? "").slice(0, 2000);
  if (!/^data:image\/(jpeg|png);base64,/.test(image)) return json({ error: "Send the snapshot as a JPEG or PNG data URL." }, 400);
  if (image.length > 6_000_000) return json({ error: "The snapshot is too large." }, 413);
  if (prompt.length < 10) return json({ error: "Missing the picture description." }, 400);

  try {
    const url = await replicate(key, model, image, prompt);
    // the provider's link expires; send the picture itself back so the app can keep it
    const img = await fetch(url);
    if (!img.ok) throw new Error("Couldn't download the finished picture.");
    const buf = new Uint8Array(await img.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    const type = img.headers.get("content-type") || "image/jpeg";
    return json({ image: `data:${type};base64,${btoa(bin)}`, model });
  } catch (e) {
    return json({ error: (e as Error).message || "Image service error" }, 502);
  }
});

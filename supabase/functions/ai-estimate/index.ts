// Job Estimator — AI estimate builder (Supabase Edge Function "ai-estimate")
//
// The app sends what the user typed (rooms, measurements, scope) plus its price-list catalog (code | description | unit).
// Claude turns that into a draft: rooms with sizes and line items picked from the catalog. The app shows the draft for
// review before anything is added to an estimate. It is a starting point, never a final price.
//
// Secret (Supabase → Edge Functions → Secrets). Never put it in the app or on GitHub:
//   ANTHROPIC_API_KEY   from console.anthropic.com → API keys
// Leave "Enforce JWT verification" ON for this function; the caller must also be an approved member of a company.

import Anthropic from "npm:@anthropic-ai/sdk";

const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// who is calling: their Supabase login → company and role (same check as the qbo function)
async function whoAmI(req: Request) {
  const auth = req.headers.get("authorization") ?? "";
  const apikey = req.headers.get("apikey") ?? "";
  if (!auth.startsWith("Bearer ") || !apikey) return null;
  const r = await fetch(`${SUPA_URL}/rest/v1/rpc/my_access`, { method: "POST", headers: { apikey, Authorization: auth, "Content-Type": "application/json" }, body: "{}" });
  if (!r.ok) return null;
  const a = await r.json();
  if (!a || !a.owner || !a.role || a.role === "pending") return null;
  return { owner: a.owner as string, role: a.role as string };
}

const SYSTEM = `You help residential contractors and restoration companies start estimates in the field. The user types (or dictates) a rough description of a job: rooms, measurements and the work to do. You turn it into a draft estimate built ONLY from the price-list catalog below.

How to build the draft:
- Make one area per room or space the user mentions. type "int" for interior rooms (give length_ft, width_ft, height_ft when stated or clearly implied; ceiling height defaults to 8 if not said), "roof" for roofs (roof_squares if given), "gen" for job-wide items such as permits, dumpsters, general labor or equipment that isn't tied to one room.
- Pick line items by their exact catalog code. Never invent a code. If nothing in the catalog fits a piece of work, leave it out and mention it in "questions".
- action: "+" install/replace new, "-" remove only, "&" remove and replace, "R" detach and reset. Only use "-", "&" or "R" when the catalog line lists that action as allowed.
- qty: set it when the user gave a count or a measurement for that item (e.g. 2 doors, 40 LF of baseboard, 3 days of air movers × 4 = 12 DA). Leave qty null when the item is measured from the room size (floor SF, wall SF, ceiling SF, perimeter LF) and the room has dimensions — the app calculates those itself.
- Include the usual companion items a careful estimator would add for the work described (for example tear-out with replacement, prep and paint after drywall, haul-off for demolition), but don't pad the estimate with unrelated work.
- note: a few words only when it helps (location, what the user said). Otherwise an empty string.
- questions: short follow-ups for anything ambiguous or missing (a dimension, a material choice, scope you left out). Empty if none.
- title: a short job name, like "Basement water loss" or "Hall bath remodel".

Always answer by calling the build_estimate tool exactly once.`;

const TOOL = {
  name: "build_estimate",
  description: "Return the draft estimate: areas with sizes and catalog line items, plus follow-up questions.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      title: { type: "string" },
      rooms: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            type: { type: "string", enum: ["int", "roof", "gen"] },
            length_ft: { type: ["number", "null"] },
            width_ft: { type: ["number", "null"] },
            height_ft: { type: ["number", "null"] },
            roof_squares: { type: ["number", "null"] },
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  code: { type: "string" },
                  action: { type: "string", enum: ["+", "-", "&", "R"] },
                  qty: { type: ["number", "null"] },
                  note: { type: "string" },
                },
                required: ["code", "action", "qty", "note"],
                additionalProperties: false,
              },
            },
          },
          required: ["name", "type", "length_ft", "width_ft", "height_ft", "roof_squares", "items"],
          additionalProperties: false,
        },
      },
      questions: { type: "array", items: { type: "string" } },
    },
    required: ["title", "rooms", "questions"],
    additionalProperties: false,
  },
} as const;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  if (!Deno.env.get("ANTHROPIC_API_KEY")) return json({ error: "The AI key isn't set up yet. Add ANTHROPIC_API_KEY in Supabase → Edge Functions → Secrets." }, 503);
  const who = await whoAmI(req);
  if (!who) return json({ error: "Sign in with an approved account to use the AI builder." }, 401);

  let body: { text?: string; catalog?: string; zip?: string };
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const text = String(body.text ?? "").trim().slice(0, 6000);
  const catalog = String(body.catalog ?? "").slice(0, 200000);
  if (text.length < 8) return json({ error: "Describe the job first — rooms, sizes and the work to do." }, 400);
  if (!catalog) return json({ error: "Missing price list" }, 400);

  const client = new Anthropic();
  try {
    const response = await client.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      output_config: { effort: "medium" },
      system: [
        { type: "text", text: SYSTEM },
        // the catalog is the same for every request from this company, so cache it
        { type: "text", text: `PRICE-LIST CATALOG (code | description | unit | allowed actions):\n${catalog}`, cache_control: { type: "ephemeral" } },
      ],
      tools: [TOOL],
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: `Job description from the field:\n\n${text}` }],
    });
    if (response.stop_reason === "refusal") return json({ error: "The AI couldn't draft this one. Try describing the job differently." }, 422);
    if (response.stop_reason === "max_tokens") return json({ error: "That job is too big to draft in one go. Try a few rooms at a time." }, 422);
    const call = response.content.find((b) => b.type === "tool_use" && b.name === "build_estimate");
    if (!call || call.type !== "tool_use") return json({ error: "The AI didn't return a draft. Try again with a bit more detail." }, 502);
    return json({ draft: call.input, usage: response.usage });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) return json({ error: "The AI is busy right now. Try again in a minute." }, 429);
    if (err instanceof Anthropic.AuthenticationError) return json({ error: "The AI key in Supabase isn't valid. Check ANTHROPIC_API_KEY." }, 503);
    if (err instanceof Anthropic.APIError) return json({ error: `AI error ${err.status ?? ""}: ${err.message}` }, 502);
    return json({ error: "Couldn't reach the AI. Check your connection and try again." }, 502);
  }
});

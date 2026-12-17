// Job Estimator — AI estimate builder (Supabase Edge Function "ai-estimate")
//
// Also: mode "plan" reads a floor plan drawing and returns each room with its printed size and where it sits on the drawing.
// Also: mode "import" reads an estimate made somewhere else (a PDF, or a photo of a paper one) and returns its customer and lines.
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


// ---- Import: read an estimate someone already made (a PDF, or a photo of a paper one) and copy it into the app ----
const SYSTEM_IMPORT = `You read construction and home-service estimates, quotes, proposals and bids (PDFs, scans or photos) and copy them into structured data so a contractor can bring them into their estimating app.

Copy what the document says. Never invent or estimate prices, quantities or work that isn't on it.
- customer: the customer / client / "bill to" / "prepared for" person or company and the job address. Not the company that wrote the estimate. Empty strings for anything not shown.
- areas: keep the document's own grouping (rooms, sections, phases, trades). If it has no grouping, use one area named "Scope of work".
- items: one per priced line, in order. description: the line's text (merge wrapped lines; keep it readable, no line numbers). qty and unit as printed (unit like EA, SF, LF, HR, LS); if no quantity is shown use qty 1 and unit "LS". unit_price: the price per unit; if only a line total is shown, use qty 1, unit "LS" and unit_price = the line total. total: the line total as printed, or null if not shown.
- Unpriced lines that describe scope (notes, inclusions, exclusions) go in the item's note of the line they belong to, or in "notes" if they apply to the whole job. Section subtotals are not items.
- tax_amount and total: as printed on the document, or null. Discounts go in as an item with a negative unit_price.
- questions: anything you couldn't read or that looks inconsistent (for example line totals that don't add up to the total). Empty if none.
- title: a short job name, like "Hall bath remodel", from the document.

If the file is not an estimate or quote at all, return no areas and say so in questions.
Always answer by calling the import_estimate tool exactly once.`;

const IMPORT_TOOL = {
  name: "import_estimate",
  description: "Return the estimate copied from the document.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      title: { type: "string" },
      written_by: { type: "string" },
      estimate_number: { type: "string" },
      date: { type: "string" },
      customer: {
        type: "object",
        properties: {
          name: { type: "string" }, phone: { type: "string" }, email: { type: "string" },
          address: { type: "string" }, city: { type: "string" }, state: { type: "string" }, zip: { type: "string" },
        },
        required: ["name", "phone", "email", "address", "city", "state", "zip"],
        additionalProperties: false,
      },
      areas: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  description: { type: "string" },
                  qty: { type: "number" },
                  unit: { type: "string" },
                  unit_price: { type: "number" },
                  total: { type: ["number", "null"] },
                  note: { type: "string" },
                },
                required: ["description", "qty", "unit", "unit_price", "total", "note"],
                additionalProperties: false,
              },
            },
          },
          required: ["name", "items"],
          additionalProperties: false,
        },
      },
      tax_amount: { type: ["number", "null"] },
      total: { type: ["number", "null"] },
      notes: { type: "string" },
      questions: { type: "array", items: { type: "string" } },
    },
    required: ["title", "written_by", "estimate_number", "date", "customer", "areas", "tax_amount", "total", "notes", "questions"],
    additionalProperties: false,
  },
} as const;

const IMPORT_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp", "image/gif"];

async function importEstimate(file: string, mime: string) {
  if (!IMPORT_TYPES.includes(mime)) return json({ error: "Use a PDF or a photo (JPG or PNG) of the estimate." }, 400);
  if (!file || file.length < 100) return json({ error: "The file is empty." }, 400);
  if (file.length > 14_000_000) return json({ error: "That file is too big (over about 10 MB). Try a smaller PDF or a photo." }, 413);
  const source = { type: "base64" as const, media_type: mime as "application/pdf", data: file };
  const part = mime === "application/pdf"
    ? { type: "document" as const, source }
    : { type: "image" as const, source: { ...source, media_type: mime as "image/jpeg" | "image/png" | "image/webp" | "image/gif" } };
  const client = new Anthropic();
  try {
    const stream = client.messages.stream({
      model: "claude-opus-5-5",
      max_tokens: 32000,
      output_config: { effort: "medium" },
      system: SYSTEM_IMPORT,
      tools: [IMPORT_TOOL],
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: [part, { type: "text", text: "Copy this estimate." }] }],
    });
    const response = await stream.finalMessage();
    if (response.stop_reason === "refusal") return json({ error: "The AI couldn't read this one." }, 422);
    if (response.stop_reason === "max_tokens") return json({ error: "That estimate is too long to bring in at once. Try splitting the PDF." }, 422);
    const call = response.content.find((b) => b.type === "tool_use" && b.name === "import_estimate");
    if (!call || call.type !== "tool_use") return json({ error: "The AI didn't return the estimate. Try again." }, 502);
    return json({ estimate: call.input, usage: response.usage });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) return json({ error: "The AI is busy right now. Try again in a minute." }, 429);
    if (err instanceof Anthropic.AuthenticationError) return json({ error: "The AI key in Supabase isn't valid. Check ANTHROPIC_API_KEY." }, 503);
    if (err instanceof Anthropic.APIError) return json({ error: `AI error ${err.status ?? ""}: ${err.message}` }, 502);
    return json({ error: "Couldn't reach the AI. Check your connection and try again." }, 502);
  }
}
// ---- Plan: read a floor plan drawing and return its rooms with their printed sizes ----
const SYSTEM_PLAN = `You read residential floor plans (architect drawings, real-estate floor plans, Houzz/Magicplan/CubiCasa exports, scans or photos) so a contractor can estimate from them.

Return every room or space shown: bedrooms, baths, kitchen, living, dining, halls, closets, laundry, garage, porches, decks and so on.
- name: the room's label as printed ("Primary Bedroom", "Bath 2", "W.I.C." → "Walk-in closet"). If unlabeled, describe it ("Hall", "Closet").
- across_ft and down_ft: the room's size in feet as the drawing shows it. across_ft is the dimension that runs left-to-right on the image; down_ft runs top-to-bottom. Read printed sizes like 12'4" x 10'0" (convert inches: 12'4" = 12.333). Printed sizes are usually width x length; decide which one runs across by the room's shape on the drawing. If a size isn't printed for a room, estimate it from the drawing's printed dimensions and set printed false; if you can't, use 0.
- printed: true only when the size was printed on the plan for that room.
- box: where the room is on the image, as fractions of the image's width and height from the top-left corner: [left, top, right, bottom], each 0 to 1. Trace the room's walls as closely as you can.
- level: the floor it's on if the plan shows more than one ("Main", "Upper", "Basement"), otherwise "".
- ceiling_ft: the ceiling height if printed, otherwise null.
- shape: "rect" for rectangular rooms, "other" for L-shaped or angled ones (the size then covers the room's overall outline).
- Don't list the whole house, the lot, stairs symbols, or furniture.

questions: anything unclear (unreadable sizes, rooms you weren't sure about). Empty if none.
If the image isn't a floor plan, return no rooms and say so in questions.
Always answer by calling the floor_plan tool exactly once.`;

const PLAN_TOOL = {
  name: "floor_plan",
  description: "Return the rooms read from the floor plan.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      rooms: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            across_ft: { type: "number" },
            down_ft: { type: "number" },
            printed: { type: "boolean" },
            box: { type: "array", items: { type: "number" } },
            level: { type: "string" },
            ceiling_ft: { type: ["number", "null"] },
            shape: { type: "string", enum: ["rect", "other"] },
          },
          required: ["name", "across_ft", "down_ft", "printed", "box", "level", "ceiling_ft", "shape"],
          additionalProperties: false,
        },
      },
      questions: { type: "array", items: { type: "string" } },
    },
    required: ["rooms", "questions"],
    additionalProperties: false,
  },
} as const;

async function readPlan(file: string, mime: string) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(mime)) return json({ error: "Send the plan as an image." }, 400);
  if (!file || file.length < 100) return json({ error: "The plan image is empty." }, 400);
  if (file.length > 14_000_000) return json({ error: "That plan image is too big." }, 413);
  const client = new Anthropic();
  try {
    const stream = client.messages.stream({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      output_config: { effort: "high" },
      system: SYSTEM_PLAN,
      tools: [PLAN_TOOL],
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: mime as "image/jpeg" | "image/png" | "image/webp", data: file } },
        { type: "text", text: "Read the rooms on this floor plan." },
      ] }],
    });
    const response = await stream.finalMessage();
    if (response.stop_reason === "refusal") return json({ error: "The AI couldn't read this plan." }, 422);
    const call = response.content.find((b) => b.type === "tool_use" && b.name === "floor_plan");
    if (!call || call.type !== "tool_use") return json({ error: "The AI didn't return the rooms. Try again." }, 502);
    return json({ plan: call.input, usage: response.usage });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) return json({ error: "The AI is busy right now. Try again in a minute." }, 429);
    if (err instanceof Anthropic.AuthenticationError) return json({ error: "The AI key in Supabase isn't valid. Check ANTHROPIC_API_KEY." }, 503);
    if (err instanceof Anthropic.APIError) return json({ error: `AI error ${err.status ?? ""}: ${err.message}` }, 502);
    return json({ error: "Couldn't reach the AI. Check your connection and try again." }, 502);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  if (!Deno.env.get("ANTHROPIC_API_KEY")) return json({ error: "The AI key isn't set up yet. Add ANTHROPIC_API_KEY in Supabase → Edge Functions → Secrets." }, 503);
  const who = await whoAmI(req);
  if (!who) return json({ error: "Sign in with an approved account to use the AI builder." }, 401);

  let body: { text?: string; catalog?: string; zip?: string; mode?: string; file?: string; mime?: string };
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  if (body.mode === "plan") return readPlan(String(body.file ?? ""), String(body.mime ?? ""));
  if (body.mode === "import") return importEstimate(String(body.file ?? ""), String(body.mime ?? ""));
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

# 3D room view and photoreal renders: plan

**Status:** first version built behind the `render3d` add-on (off until a company turns it on). The photoreal step is wired to the Supabase Edge Function `render-photo`; it answers "not set up yet" until an image-API key is added as a Supabase secret.

## What it does

From a job's **Floor plan** tab, **3D view** opens the drawn plan as a 3D room:

- Rooms (rectangles and traced shapes) become floors and walls at each room's ceiling height. Loose walls are built too.
- Doors and windows on the plan cut real openings: doors 6′8″ tall with a door slab; windows with a 3′ sill and 7′ head, glass and frame.
- Finishes: wall paint, flooring, door color, window frame color and trim color, for the whole job or for one room.
- Add simple furniture and cabinets (sofa, armchair, bed, table, rug, base cabinets, vanity, bookshelf). Drag to move, rotate, recolor, remove.
- Views: orbit (dollhouse, no ceiling), walk in (standing in a room, ceiling on) and top.
- **Make photoreal**: takes a snapshot of the current view and sends it, with a description of the finishes, to an image model that returns a photo-style picture with the same layout.

The 3D design is saved on the estimate in `e.plan.r3d` (finishes, per-room overrides, furniture). The 2D plan in `e.plan.items` is not changed. Plan edits are not part of the signed-estimate fingerprint, so changing colors never asks for a new signature.

## Two routes for the photoreal image

### Route A: our 3D view + an image model through an API (chosen)

The app renders the 3D room (three.js, the same library and version the Kitchen Designer uses). For a photo, it sends a snapshot to our own Edge Function, which calls an image model with a key kept in Supabase secrets.

Which model:

- **Image-edit models** (for example FLUX.1 Kontext Pro): take the snapshot plus "make this photorealistic, keep the layout, walls painted X, floor Y". They keep colors and placement well, which is what a customer cares about ("is that my gray?"). **Default in the stub.**
- **Depth/edge-guided models** (ControlNet-style depth or canny, for example FLUX depth/canny): keep geometry very tightly but throw away the colors in the snapshot, so finishes come only from the prompt. A fallback if the edit model drifts on layout.

| | |
|---|---|
| Cost per image | About **$0.04** for FLUX.1 Kontext Pro on Replicate or from Black Forest Labs directly; about $0.08 for the Max version. Pay per image, no monthly fee. Check the model page before launch; prices change. |
| Quality | Good to very good for a sales picture: real-looking light, shadows and materials. Not exact: small items can shift, and it may add decor. Fine for "here's the idea", not a construction document. |
| Speed | About 5–20 seconds per image. |
| Effort | Done in this first version except the key: the 3D view, the material picker, the snapshot and the Edge Function. Remaining: add the key, test, and decide where finished pictures are kept (job photos). |
| Control | Ours: our data model, our UI, swap the model any time by changing one secret (`RENDER_MODEL`). The key never reaches the browser. |
| Privacy | Only the snapshot and a finishes description go out. No customer name or address. |

### Route B: a third-party rendering service

Hand the plan to an outside service (an AI interior-render subscription, a floor-plan render service, or a human rendering studio).

| | |
|---|---|
| Cost per image | AI subscription tools: about $10–$200 a month, often working out to $0.25–$5 per image. Floor-plan render services: about $25 and up per plan. Human studios: about $150–$2,000 per image. |
| Quality | Human studios are the best (true photoreal, exact). AI tools are similar to Route A. |
| Speed | AI tools: seconds. Human studios: days. |
| Effort | Most of these have no public API, so it means exporting the plan, uploading it to their site, and downloading the result, outside the app. The few with APIs would need their own data format and a contract. |
| Control | Theirs: their pricing, their limits, and customer jobs sitting in another company's system. |

### Recommendation

**Route A.** It costs cents per picture instead of dollars, stays inside the job, and keeps the key in Supabase. Use Route B (a human studio) only for a high-value job where an exact picture is worth $150+.

## Setting up the photoreal step (when ready)

1. Make an account with the image provider (Replicate by default) and create an API key. Set a monthly spend limit there.
2. Supabase → **Edge Functions** → deploy `render-photo` from `supabase/functions/render-photo/index.ts`. Leave **Enforce JWT verification on**.
3. Supabase → Edge Functions → **Secrets**: add `RENDER_API_KEY`. Optional: `RENDER_MODEL` (default `black-forest-labs/flux-kontext-pro`).
4. Do this on the **test project first**. In the app: Settings → Plan & billing → tick **3D room & photoreal renders**, open a job's Floor plan → 3D view → Make photoreal.

The key goes only into Supabase secrets, never into `index.html`, `config.js` or GitHub.

## Later

- Save the finished picture to the job's photos and offer it on the estimate printout.
- A monthly picture limit per company (count calls in the Edge Function).
- Kitchen Designer cabinets in the same 3D room (the Kitchen Designer already has its own 3D; join them by importing its cabinet runs).
- Better furniture (real 3D models) and lighting fixtures; ceiling height per room is already used.
- A second pass that sends a depth image as well, for models that take one, to lock geometry tighter.

## Sources for prices

- [Replicate: FLUX.1 Kontext Pro](https://replicate.com/black-forest-labs/flux-kontext-pro), [Black Forest Labs pricing](https://help.bfl.ai/articles/7986977817-what-are-the-costs-associated-with-using-your-models), [Pricepertoken: Kontext Pro](https://pricepertoken.com/image/model/black-forest-labs-flux-kontext-pro)
- [RoomSketcher: AI render cost](https://help.roomsketcher.com/hc/en-us/articles/38254525118237-How-Much-Does-an-AI-Render-Cost), [MyArchitectAI: 3D rendering cost](https://myarchitectai.com/blog/3d-architectural-rendering-cost), [Monaverse: interior rendering pricing](https://monaverse.com/blog/interior-design-rendering-pricing)

Prices checked December 2026 from these pages; third-party summaries can lag, so confirm on the provider's page before turning this on.

# Job Estimator

Estimates priced by zip code (monthly price list), floor plans, site photos, approved projects with trade scheduling, and subcontractor scopes of work with work orders.

One file runs the whole app: `index.html`. It picks where to keep data:

| `config.js` | Where data is saved |
|---|---|
| Supabase URL + publishable key filled in | Your Supabase project — email/password sign-in, works on every device |
| empty | Only in the browser you open it in |

## Supabase setup (one time)
1. Supabase → **SQL Editor** → New query → paste each file in `supabase/migrations`, in number order → **Run** each one.
2. **Authentication → Users → Add user**: your email and a password, tick *Auto confirm*.
3. **Authentication → Sign In / Providers**: leave "Allow new users to sign up" **on** so team members can create a login. New logins see nothing until the owner or an admin approves them in Settings → Logins & access.
4. **Authentication → URL Configuration**: set *Site URL* to the GitHub Pages address.
5. Put the Project URL and the **publishable / anon** key in `config.js`. Never the secret or service_role key.

## Database changes
Every database change is a numbered file in `supabase/migrations` (`0001_baseline.sql`, `0002_error_log.sql`, …). When a new one appears, run just that file in the SQL Editor; each is safe to run more than once and records itself. To see which have been run: `select * from public.schema_migrations order by version;`. Always run a change on the test project first, then the real one.

## Backups and keeping the free plan awake
- The free Supabase plan keeps no backups. The app reminds whoever runs the account each week on Today; **Company → Settings → Data & backup → Download backup**. Store the file somewhere private — it contains customer information. Photos and files aren't included.
- A free project pauses after about a week with no activity. `.github/workflows/keep-awake.yml` makes a tiny read every 3 days so it stays awake. It uses only the public URL and publishable key from `config.js`.

## Online payments (Stripe, optional)
1. Create a Stripe account and finish its business and bank details.
2. Supabase → **Edge Functions** → deploy a function named `pay` with the code in `supabase/functions/pay/index.ts`. Turn **off** "Enforce JWT verification" for it (customers and Stripe call it without a login).
3. Supabase → Edge Functions → **Secrets**: add `STRIPE_SECRET_KEY` (start with the `sk_test_…` key). The secret key lives only here — never in `config.js` or this repository.
4. Stripe → Developers → **Webhooks**: add the endpoint `https://<project-ref>.supabase.co/functions/v1/pay` with events `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`. Put its signing secret in a Supabase secret named `STRIPE_WEBHOOK_SECRET`.
5. In the app: Settings → Online payments → tick the box, **Test connection**, then try a pay link with test card 4242 4242 4242 4242. Switch to the live key when it works.

## QuickBooks Online live sync (optional)
Sends customers, invoices and customer payments to QuickBooks — each once; invoices are updated when changed. Expenses and sub payments use the CSV export on the Finances page.
1. At developer.intuit.com, create an app with the Accounting scope. Add the Redirect URI `https://<project-ref>.supabase.co/functions/v1/qbo`.
2. Supabase → **Edge Functions** → deploy `qbo` from `supabase/functions/qbo/index.ts`, with "Enforce JWT verification" **off** (the function checks each person's login and role itself).
3. Supabase secrets: `QBO_CLIENT_ID`, `QBO_CLIENT_SECRET` (development keys + a sandbox company first). For your real books, complete Intuit's production-keys questions, use the production keys, and add `QBO_ENV` = `production`.
4. In the app: Settings → QuickBooks → **Connect QuickBooks**, then **Sync now** (also in Finances → QuickBooks export).

## AI estimate builder (optional)
Type or dictate a job (rooms, sizes, scope) and Claude drafts areas and line items from your price list. The user reviews the draft before it is added; it is a starting point, not a final price. Each draft costs a few cents of API usage.
1. At console.anthropic.com, create an API key (and add billing).
2. Supabase → **Edge Functions** → deploy `ai-estimate` from `supabase/functions/ai-estimate/index.ts`. Leave "Enforce JWT verification" **on**.
3. Supabase secret: `ANTHROPIC_API_KEY`. Never put it in the app or on GitHub.
4. In the app: **New → Build an estimate with AI**, or **Add with AI** inside an estimate.

## 3D room and photoreal pictures (optional add-on)
Turn it on in Settings → Plan & billing (**3D room & photoreal pictures**). A job's **Floor plan → 3D view** shows the drawn rooms, walls, doors and windows in 3D: pick paint, flooring, door, window and trim colors (whole job or per room) and add furniture. The design is saved on the estimate. The 3D view works without any setup. **Make photoreal** needs an image-API key (about $0.04 a picture). The plan and route comparison are in `docs/render-3d-plan.md`.
1. Create an API key at the image provider (Replicate by default) and set a monthly spend limit there.
2. Supabase → **Edge Functions** → deploy `render-photo` from `supabase/functions/render-photo/index.ts`. Leave "Enforce JWT verification" **on**.
3. Supabase secret: `RENDER_API_KEY` (optional: `RENDER_MODEL`). Never put it in the app or on GitHub. Try it on the test project first.

## Hosting
GitHub Pages serves the repository root (`main` branch). Push to `main` and the site updates in about a minute.

## Notes
- Customer data and photos live only in Supabase, never in this repository.
- `tools/build-claude.ps1` builds the claude.ai link version into `dist/` (not committed).

# Job Estimator

Estimates priced by zip code (monthly price list), floor plans, site photos, approved projects with trade scheduling, and subcontractor scopes of work with work orders.

One file runs the whole app: `index.html`. It picks where to keep data:

| `config.js` | Where data is saved |
|---|---|
| Supabase URL + publishable key filled in | Your Supabase project — email/password sign-in, works on every device |
| empty | Only in the browser you open it in |

## Supabase setup (one time)
1. Supabase → **SQL Editor** → New query → paste `supabase/schema.sql` → **Run**.
2. **Authentication → Users → Add user**: your email and a password, tick *Auto confirm*.
3. **Authentication → Sign In / Providers**: turn **off** "Allow new users to sign up".
4. **Authentication → URL Configuration**: set *Site URL* to the GitHub Pages address.
5. Put the Project URL and the **publishable / anon** key in `config.js`. Never the secret or service_role key.

## Hosting
GitHub Pages serves the repository root (`main` branch). Push to `main` and the site updates in about a minute.

## Notes
- Customer data and photos live only in Supabase, never in this repository.
- `tools/build-claude.ps1` builds the claude.ai link version into `dist/` (not committed).

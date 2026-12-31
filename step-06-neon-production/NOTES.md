# Step 06 notes

Live MCP URL: https://learn-mcp-step-06.khanfardan7792.workers.dev/mcp
Deployed 2027-01-01, unauthenticated /mcp returns 401. Neon branch
step-06 (from step-05, never auto-delete), migration 0005 applied on
Neon: stockroom_connector rolbypassrls=false, 9 tables FORCE RLS.
Hyperdrive config learn-mcp-step-06-neon, caching disabled. D1
learn-mcp-step-06-auth with auth migration. Screenshots still to take.

## What was built (locally, verified)

- Copied from step 05 as its own Worker `learn-mcp-step-06`, own D1
  auth database name `learn-mcp-step-06-auth`, BETTER_AUTH_URL on
  the step-06 worker. Earlier steps untouched.
- `list_orders`: date-range, customer-email and product-name
  filters, keyset cursor pagination (order_date, order_id),
  default 20, max 50 per page, `next_cursor` for the next page.
- `get_sales_summary`: totals by month, product or customer,
  optional date range, computed in SQL.
- `create_order` (scope `sales:write`): strict Zod input, customer
  and products looked up inside the caller's company, unit price
  copied from `products.catalog_price` at order time (caller never
  supplies a price), duplicate product lines merged, order + lines
  in one transaction, per-company advisory lock so concurrent
  orders cannot collide on order_id. Not-found errors are
  identical whether the customer/product is missing or belongs to
  another company.
- `forTenant(ctx, fn)` in src/db.ts is the one place that opens a
  transaction and calls
  `set_config('app.tenant_id', $1, true)` with the company from the
  verified token. Every business query in every tool runs inside
  it; the setting dies with the transaction, so a pooled
  connection cannot leak one company's setting into the next call.
- `db/migrations/0005_rls.sql`: ENABLE + FORCE row level security
  on all nine business tables (categories, customers, products,
  orders, order_items and the four staging tables), one policy per
  table for all roles with USING and WITH CHECK both
  `org_id = current_setting('app.tenant_id', true)` (fail closed
  when no company is set). Connector role `stockroom_connector`
  created in the migration with NOBYPASSRLS, NOSUPERUSER,
  NOCREATEDB, NOCREATEROLE; SELECT/INSERT/UPDATE/DELETE only, no
  schema CREATE, TRUNCATE revoked from connector, PUBLIC and the
  table owner. No SECURITY DEFINER functions, views or
  materialized views exist beside the policies (test asserts it).
- Seed script sets app.tenant_id per phase (target delete, demo
  stage into temp tables, target insert) because FORCE RLS applies
  to the owner too.
- Hyperdrive: env `HYPERDRIVE` binding is optional in code and
  config. `cloudflare.config.ts` adds the binding only when
  `HYPERDRIVE_ID` is set at deploy time (local connection string
  from `HYPERDRIVE_LOCAL_CONNECTION_STRING`, never committed);
  otherwise the Worker falls back to the `DATABASE_URL` secret.
  Query caching must be OFF on the Hyperdrive config: the cache
  key is the SQL text and cannot see app.tenant_id, so a cached
  answer for one company could be handed to another. The
  git-ignored `hyperdrive.json` template already sets
  `"caching": { "disabled": true }`; the password placeholder is
  filled by hand, the create command is run by hand, and the file
  is deleted afterwards.
- Errors and logs carry no rows: database failures return a plain
  message without the driver text.

## Tests

- `npm run typecheck` — passes.
- `npm test` — Workers-runtime auth tests (tools list incl. the
  three new tools, honest not-connected refusal, sales:write
  step-up for create_order, cursor unit tests), then
  `npm run test:db`.
- `npm run test:db` — PGlite (real Postgres) runs migrations
  0001-0005, all step-05 questions/comparisons, then step 06:
  role facts (rolbypassrls false etc.), 9 forced policies, no
  TRUNCATE for the connector, no side-door functions/views, the
  data matrix as `stockroom_connector` against all 9 tables
  (read/update/delete/write of another company's rows, fail-closed
  with no tenant), list_orders pagination/filters,
  get_sales_summary in all three groupings, create_order (copied
  price survives a catalog change, rollback on a bad line,
  identical not-found), the query check, and the planted bugs.
  Limit: PGlite's own user is a superuser, so owner-side TRUNCATE
  and owner RLS behaviour must be re-checked on the Neon branch
  after migrating (the connector checks are exact).

## Which check catches which planted bug

| Planted bug                             | Data matrix (connector role)                                                    | Query check (bypass role + static scan)                                                                                             |
| --------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Policy WITH CHECK (true)                | Catches it: writing another company's order succeeds, matrix write test fails   | Not needed                                                                                                                          |
| Query outside forTenant (no tenant set) | Catches it: fail-closed, expected demo rows are missing                         | Not needed                                                                                                                          |
| Tool query with no org_id in WHERE      | Cannot catch it: RLS still hides the other company's rows, results look correct | Catches it: as a BYPASSRLS role the same query returns both companies; the static scan also flags business-table SQL without org_id |

All three are demonstrated in scripts/verify-local.ts (the
WITH CHECK (true) plant runs inside a transaction that is rolled
back; the missing-org_id plant is a test-only query, never in src).

## Still to do before this step is done (deploy items)

1. Neon: create branch `step-06` from the step-05 branch (and a
   dev branch from it if wanted). Run `npm run db:migrate` with
   the OWNER connection string in .dev.vars; confirm 0005 applied
   and `stockroom_connector` has rolbypassrls = false on Neon.
2. Set the connector password by hand (ALTER ROLE
   stockroom_connector PASSWORD ...), never in chat or git. Do not
   create the role in the Neon console (console roles join
   neon_superuser and get BYPASSRLS).
3. Cloudflare D1: create `learn-mcp-step-06-auth`, apply
   migrations/0001_auth.sql to it, keep its ID for STEP06_D1_ID.
4. Hyperdrive: fill hyperdrive.json (Neon step-06 host, database,
   stockroom_connector, password by hand, caching disabled), run
   `npx cf hyperdrive create --body "$(cat hyperdrive.json)"` in
   your own terminal, delete hyperdrive.json, keep the printed ID
   for HYPERDRIVE_ID. Confirm caching is off on the created
   config.
5. Secrets: set BETTER_AUTH_SECRET on the step-06 Worker by hand
   (fresh value). DATABASE_URL secret only as a temporary fallback
   until Hyperdrive is bound, then delete it.
6. Deploy: `HYPERDRIVE_ID=<id> STEP06_D1_ID=<id> npm run deploy`.
   Seed your company: `TARGET_ORG_ID=<org id> npm run db:seed`.
7. Test in claude.ai / Claude Desktop and ChatGPT: page through
   orders with list_orders, ask get_sales_summary, create an
   order; confirm requests go through Hyperdrive (Cloudflare
   dashboard / Worker logs show the binding in use). Take
   claude.png and chatgpt.png.
8. Practice answers, reflection below, commit, tag step-06-done,
   push, submit form. (None of this done yet.)

Practice: (write answers here before opening the answer key)

## Reflection

TODO (your own words): what you learned / what was hard and how
you got past it / what you will learn next on your own.

## Evidence (2027-01-01)
- claude.png: Claude connector, first 5 orders + sales summary by month.
- chatgpt.png: ChatGPT connector, first 5 orders + monthly summary.
- Org seeded under RLS tenant setting (102 orders, 12 customers) before screenshots.

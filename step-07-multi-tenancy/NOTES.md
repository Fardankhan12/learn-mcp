# Step 07 notes

Live MCP URL: https://learn-mcp-step-07.khanfardan7792.workers.dev/mcp
(Draft: confirm this is the deployed Worker before submitting;
screenshots claude.png / chatgpt.png still to take — one company
asking for its orders/settings, and a refused cross-company
request, in each client.)

## What was built

Step 07 is now a proper successor of step 06, not a fork of
step 05: the tenancy layer and the step-06 production data tools
live in the same Worker.

- Tenant context (`src/tenant.ts`): one `{ orgId, userId, role,
  tier }` per request, resolved from the verified token's
  `org_id` claim, with membership and role re-read from D1 on
  every request. No tool, resource or prompt accepts an `org_id`
  or `user_id` input, and there is no switch-company tool —
  reconnecting and picking another company is how you change.
- Tenant router (`src/tenant-router.ts`): shared tier goes to
  `HYPERDRIVE_SHARED` (one Neon database, row-level security);
  dedicated tier goes to that company's own Hyperdrive binding
  from the D1 tenants registry. Fail closed: a dedicated company
  with no binding gets no database, never the shared one, and the
  shared `DATABASE_URL` fallback is never used for it.
- Step-06 orders tools, carried over on the tenant context:
  `list_orders` (date/customer/product filters, keyset cursor
  pagination, max 50), `get_sales_summary` (month/product/customer
  totals in SQL) and `create_order` (scope `sales:write`; customer
  and products looked up inside the caller's company, unit price
  copied from the catalog, duplicate lines merged, order + lines
  in one transaction, identical not-found errors). The functions
  in `src/orders.ts` take the `TenantContext`, never an org_id
  argument from the model.
- `forTenant(ctx, db, fn)` (`src/db.ts`) is the one place that
  opens a transaction and calls
  `set_config('app.tenant_id', $1, true)` with the tenant
  context's company; it refuses if the routed database is bound
  to a different company than the context. Every business query —
  questions, comparisons, orders, settings — runs inside it, so
  row-level security and the `org_id = $1` filter in the SQL both
  scope it, on both tiers.
- Company tools: `list_my_companies`, `get_company_settings`,
  `update_company_settings` (admin only, KV cache under
  `org:<orgId>:settings`, poisoned entries ignored),
  `invite_member` / `remove_member` (admin only, scope
  `company:write`, clear 403 for members; no email is sent, the
  invitee accepts at `/accept-invitation`).
- Scopes: `sales:read` (questions, comparisons, list_orders,
  get_sales_summary, settings read), `sales:write`
  (create_order), `members:read`, `company:write`. A token
  missing the scope gets a 403 `insufficient_scope` step-up
  challenge.

## Migrations: fresh and forked-from-step-06

`db/migrations/` is one sequence for every tenant database
(`npm run db:migrate` shared, `npm run db:migrate:all` shared +
dedicated):

1. `0001`-`0004` — staging to 3NF (steps 05).
2. `0005_rls.sql` — step 06, unchanged: ENABLE + FORCE row-level
   security on the nine business tables, least-privilege
   `stockroom_connector` login created in SQL (never in the Neon
   console), no TRUNCATE, no schema CREATE.
3. `0006_tenancy_settings.sql` — step 07: `company_settings`,
   `stockroom_app` / `stockroom_migrator` group roles, the
   connector made a member of `stockroom_app` (and explicitly
   never of `stockroom_migrator`), settings grants + TRUNCATE
   revoked, and one tenant policy on all ten business tables
   (tenant check plus the migrator clause; identical to step 06
   for every role the Worker can connect as).

A fresh database runs 0001-0006. A branch forked from step 06
already records `0005_rls.sql` in `schema_migrations`, so the
runner skips it and applies only 0006 — no renumbered-0005
conflict. `stockroom_migrator` is granted to nobody by the
migration: grant it by hand only to a migration login the Worker
never uses. Seeding does not need it: `scripts/seed-company.ts`
sets `app.tenant_id` per phase (step 06) and works under the
strict policy.

## Tests

- `npm run typecheck` — passes.
- `npm test` — 21 Workers tests (4 auth end-to-end incl. the
  orders tools in `tools/list`, honest not-connected refusal and
  the `sales:write` step-up; 15 cross-tenant; 2 cursor), then
  `npm run test:db`. The test Worker is pinned to no
  `DATABASE_URL` (`vitest.config.ts`) so a developer's
  `.dev.vars` cannot leak a real Neon branch into the suite.
- `npm run test:db` — PGlite (real Postgres): fresh migrations
  0001-0006, all questions/comparisons, the step-06 data matrix
  extended to 10 tables as `stockroom_connector`
  (read/update/delete/write of another company's rows,
  fail-closed with no tenant), list_orders pagination/filters,
  get_sales_summary in all three groupings, create_order (copied
  price, rollback, identical not-found), the query check and
  planted bugs, the step-07 tenancy suite (shared RLS with no
  WHERE clause, dedicated second database), and the fork path:
  a database with only 0001-0005 applied and recorded, then the
  runner logic applies only 0006 and orders/settings/seed all
  work as the connector. Limit: PGlite's own user is a
  superuser, so owner-side behaviour must be re-checked on the
  Neon branch after migrating (the connector checks are exact).

See `TENANCY.md` for the isolation-model comparison, the
decision, and the cross-tenant test evidence.

## Still to do before this step is done

1. Neon: confirm the shared branch is migrated to 0006 (fresh
   0001-0006, or forked from step 06 + 0006 only) and
   `stockroom_connector` has `rolbypassrls = false`; set its
   password by hand, never in chat or git. Grant
   `stockroom_migrator` only to the migration login.
2. Hyperdrive: `HYPERDRIVE_SHARED` (and a dedicated config when an
   enterprise company exists), query caching OFF, in front of
   Neon as `stockroom_connector`; then delete any `DATABASE_URL`
   Worker secret.
3. Seed your company (`TARGET_ORG_ID=<org id> npm run db:seed`),
   test in Claude and ChatGPT as two users in different
   companies (orders, summary, create an order, settings, one
   refused cross-company request), take claude.png / chatgpt.png.
4. Practice answers, reflection below, commit, tag, push, submit
   form. (None of this done yet.)

Practice: (write answers here before opening the answer key)

## Reflection

TODO (Fardan, your own words): what you learned / what was hard
and how you got past it / what you will learn next on your own.

## Evidence (2027-01-01)
- claude.png: Claude connector, companies list (owner, shared tier) + company settings.
- chatgpt.png: ChatGPT connector, companies + settings.
- Org seeded (102 orders, 12 customers) before screenshots.

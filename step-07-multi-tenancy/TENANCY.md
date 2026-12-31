# Tenancy decision record — Step 07

Stockroom serves many small distributors on a shared plan and large
retailers that insist on their own database. One deployment serves
them all; a single leak between companies would end the business.
This file is the isolation-model comparison, the decision, how the
server enforces it, and the test evidence.

## The three isolation models

|                   | Shared schema + row-level security (pool)                                                                                                              | Schema per tenant (bridge)                                                                                 | Database / Neon project per tenant (silo)                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Isolation         | Logical: every row carries `org_id`, RLS policies fence it. One bug in policy or role setup can expose everyone, so it needs the cross-tenant suite.   | Stronger naming boundary, same database and roles; a wrong `search_path` or a grant mistake still crosses. | Physical: another company's rows are not in the database at all. A query bug cannot return what is not there.                           |
| Cost              | Cheapest: one database, one Hyperdrive config, pooled connections.                                                                                     | One database, but per-tenant objects multiply; connection and catalog overhead grows with tenants.         | A database (and Hyperdrive config) per company; Neon branching makes this viable, but each one is a thing to create, pay for and watch. |
| Migrations        | Once, for everyone.                                                                                                                                    | Once per schema: a script must loop schemas and prove none was skipped.                                    | Once per database: same looping problem, plus version drift if one fails. Needs `db:migrate:all` discipline.                            |
| Noisy neighbours  | Real: one heavy company shares CPU, I/O and connection pool with everyone. Mitigated by per-company limits, and by moving the heavy company up a tier. | Partial: same compute, so still noisy.                                                                     | None from other tenants; the company pays for its own headroom.                                                                         |
| Backups / restore | Whole-database point-in-time restore; restoring one company means extracting its rows.                                                                 | Similar, slightly easier to extract one schema.                                                            | Restore or branch one company without touching others; easiest per-company retention and deletion proof.                                |
| Compliance        | Acceptable for most small customers if RLS, roles and tests are demonstrable. Some contracts simply forbid shared tables.                              | Rarely satisfies a "your own database" clause; it is still shared infrastructure.                          | Satisfies dedicated-database clauses, data-residency per company, and customer-managed access reviews.                                  |
| Operations        | Simplest: one schema to reason about, cross-company admin queries are easy (and must be fenced).                                                       | Middle: schema sprawl, per-tenant DDL, harder pooling.                                                     | Most moving parts: provisioning, binding names, migration fan-out, per-database monitoring.                                             |

## Decision

**Shared schema with row-level security for most companies, and a
dedicated Neon database for an enterprise tier.** Schema-per-tenant
is rejected: it pays most of the silo's operational cost (per-tenant
DDL fan-out, sprawl) without buying the silo's compliance story.

- Shared tier: one Neon database, `org_id` on every business row and
  in every key, RLS `USING`/`WITH CHECK` on
  `current_setting('app.tenant_id', true)`, the company set per
  transaction with `set_config(..., true)`, connector login
  `stockroom_connector` (step 06, member of the `stockroom_app`
  group) without `BYPASSRLS` and not the table owner, Hyperdrive
  query caching off.
- Dedicated tier: the company's own Neon database behind its own
  Hyperdrive binding, **same migrations, same SQL, RLS still on**
  inside it as a second wall. Tools never know which tier they use.
- The tier and binding name live in the `tenants` registry in D1
  (control plane, `migrations/0002_tenants.sql`), because the router
  must know the tier before choosing a business database to ask.
  New companies start shared; moving one to dedicated is an
  operations change (provision database + Hyperdrive config, add the
  binding, update the registry row), never a tool call.
- Fail closed: a dedicated company whose binding is missing gets no
  database. It is never routed to the shared database, and the
  shared `DATABASE_URL` fallback is never used for it.

## Where the tenant context flows

One tenant context `{ orgId, userId, role, tier }` per request
(`src/tenant.ts`), resolved from the verified token's `org_id` claim
(chosen when the user connected; there is no switch-company tool —
reconnecting is how a user changes company). Membership and role are
re-read from D1 on **every** request, so removal or demotion takes
effect on the next call even though the token has not expired.
**No tool, resource or prompt accepts an `org_id` or `user_id`
input**; people are named by email where a tool must name a person.

| Surface                   | How the company is carried                                                                                                                                                                                                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sales tools               | Tenant router (`src/tenant-router.ts`) picks shared vs dedicated Hyperdrive binding; every query runs inside `forTenant(ctx, db, fn)` (`src/db.ts`) with `app.tenant_id` set for that transaction, SQL also filters `org_id = $1` from the context. Includes the step-06 orders tools (`list_orders`, `get_sales_summary`, `create_order` under scope `sales:write`), whose functions take the tenant context, never an org_id input. |
| Company tools             | `list_my_companies`, `get_company_settings`, `update_company_settings` (admin only), `invite_member`, `remove_member` (admin only, clear 403 for members). Scope `company:write` gates running them; the current role is checked again inside.                                                                        |
| Settings cache            | Workers KV under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`; payload repeats the orgId and a mismatched entry is ignored; update clears the entry.                                                                                                                                                         |
| KV keys / Durable Objects | `tenantKey(ctx, ...parts)` and `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`, or `org:<orgId>`), parts validated so a crafted part cannot forge another prefix.                                                                                                                                                |
| Background work           | `TenantEnvelope { orgId, userId, requestId }` (`makeEnvelope`/`parseEnvelope`); handlers re-resolve it (`resolveEnvelope`) so a since-removed or demoted user fails before any consequential action. Steps 12–15 build on this.                                                                                       |
| Invitations               | Admin invites by email; the server sends **no email**. The invitee signs in with that exact email and accepts at `/accept-invitation`; acceptance matches the signed-in user's verified email, so nobody can accept another person's invitation or choose a company. That no-email limit is deliberate for this step. |
| Removal                   | Deletes the membership and revokes that company's OAuth access/refresh tokens; the next call fails resolution regardless. Owner can never be removed; only the owner removes another admin; nobody removes themselves with this tool.                                                                                 |
| Migrations                | `npm run db:migrate:all` applies the same numbered migrations to the shared database and every dedicated database (`TENANT_DATABASE_URLS`). Sequence: 0001-0004 schema, `0005_rls.sql` (step 06, unchanged), `0006_tenancy_settings.sql` (settings + tenancy roles + policy on all ten tables). A branch forked from step 06 already records 0005, so only 0006 applies — no renumbered-0005 conflict. `stockroom_migrator` is granted to nobody by the migration; the connector is a member of `stockroom_app` and explicitly never of the migrator. |
| Logs                      | Tool errors name the binding, never a connection string or another company's data.                                                                                                                                                                                                                                    |

Optional per-company SSO (Better Auth SSO plugin, one company's OIDC
provider linked to its organization) is **not** built in this step;
it stays an enterprise onboarding task. Nothing in the tenant
context depends on how the user signed in, only on membership.

## Test evidence (local, 2027-01-01)

`npm run typecheck` passes. `npm test` passes: 21 Workers tests
(4 auth end-to-end + 15 cross-tenant + 2 orders cursor) and the
real-Postgres suite (`scripts/verify-local.ts`, PGlite) including
the tenancy section, the step-06 data matrix extended to all ten
business tables, the orders tools, and the migration fork path
(step-06 database + only 0006 applied).

Cross-tenant attempts, all refused or fenced:

- Token naming a company the user does not belong to → 403.
- Removed member's unexpired token → 403 on the next resolution;
  demoted admin → role re-read, admin tool 403.
- `list_my_companies` shows only the caller's companies, shared and
  dedicated alike; no tool input schema contains `org_id`, `user_id`,
  `orgId`, `userId` or `company_id` (asserted on `tools/list`).
- Settings: cache key is `org:<orgId>:settings`; a poisoned entry
  holding another company's payload is ignored; member update → 403;
  admin update clears the cache and touches only its company.
- Invite: member → 403; duplicate/already-member refused; wrong or
  unverified email cannot accept; accepted invitee still cannot
  reach the other company. Remove: member → 403, owner protected,
  other company's member not found, removed user fails next call.
- Router: dedicated company with no binding → no database (never the
  shared fallback); forged binding name fails closed.
- Database, shared tier, as `stockroom_app` with **no WHERE clause**:
  orders and settings show only the caller's company; no tenant set
  sees zero rows; inserting a row for another company is refused by
  `WITH CHECK`; updating/deleting another company's rows touches
  nothing.
- Database, dedicated tier: a second database with the same
  migrations answers the same sales tools identically, contains only
  its company's rows, and RLS still fences inside it.
- Orders tools on the tenant context: pagination/filters/summary
  and create_order (copied price, rollback, identical not-found)
  as `stockroom_connector`; a read-only token gets the
  `sales:write` step-up challenge for create_order.
- Migration fork: a database with 0001-`0005_rls.sql` applied and
  recorded applies only `0006_tenancy_settings.sql` under the
  runner's skip-recorded logic, then settings, orders and the
  phased seed all work as the connector under FORCE RLS.

Not yet proven: anything against the real Neon branches, real
Hyperdrive configs, or the deployed Worker in Claude/ChatGPT. Those
need the pending provisioning below; local PGlite proves the SQL and
policies, not the cloud wiring.

## Pending (provisioning not verified by the step-06 merge)

The draft live URL is recorded in `NOTES.md`. The merge that
brought step 06 into step 07 was local only: it did not deploy,
migrate a real Neon branch, or verify the live Worker.

1. Create D1 `learn-mcp-step-07-auth`, apply `migrations/0001` +
   `0002`; create KV namespace `learn-mcp-step-07-settings` and put
   its id in `cloudflare.config.ts` if the deploy does not provision
   it.
2. Neon: shared step-07 branch (fresh, or forked from step 06 so
   only 0006 applies) + one dedicated database; the connector
   login `stockroom_connector` is created by `0005_rls.sql` in
   SQL (never in the Neon console) and made a member of
   `stockroom_app` by 0006 — set its password by hand, grant
   `stockroom_migrator` only to the migration login, run
   `npm run db:migrate:all`; seed companies.
3. Hyperdrive: create `learn-mcp-step-07-shared` and
   `learn-mcp-step-07-dedicated` with query caching **off**
   (`hyperdrive.json`, no passwords in git), add the
   `HYPERDRIVE_SHARED` / `HYPERDRIVE_DEDICATED` bindings to
   `cloudflare.config.ts`, set a fresh `BETTER_AUTH_SECRET`, then
   remove the `DATABASE_URL` fallback secret.
4. Deploy `learn-mcp-step-07`, verify `/mcp` in Claude and ChatGPT as
   two users in different companies (one shared, one dedicated),
   including a refused cross-company request; screenshots and the
   live URL go in `NOTES.md` with the reflection.

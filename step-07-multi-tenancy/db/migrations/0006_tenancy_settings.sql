-- 0006: tenancy settings on top of step 06 row-level security.
--
-- Migration sequence (this is what makes step 07 a successor of
-- step 06, not a fork of step 05):
--   * Fresh database: 0001-0004 build the normalized schema,
--     0005_rls.sql (step 06, unchanged) turns on FORCE row-level
--     security and creates the least-privilege stockroom_connector
--     login, then this file adds per-company settings and the
--     tenancy roles.
--   * Branch forked from step 06: schema_migrations already records
--     0005_rls.sql, so the runner skips it and applies only this
--     file. Nothing here re-creates or renumbers step 06 objects.
--   * A database that ran the short-lived step-07 draft
--     0005_tenancy_rls_settings.sql instead: that name is not in
--     this sequence, so 0005_rls.sql runs (it is written to be
--     re-runnable) and then this file; CREATE TABLE IF NOT EXISTS
--     and the drop-and-recreate policies below make that converge
--     on the same schema.
-- Applied identically to the shared Neon database and to every
-- dedicated enterprise database (npm run db:migrate:all): tools are
-- tier-agnostic because the schema is.
--
-- How isolation is enforced, in layers:
--   1. Every business row carries org_id, and org_id is in every
--      primary/foreign key (step 05), so a row cannot point at
--      another company's row.
--   2. Tool SQL filters WHERE org_id = $1 with the company from the
--      verified token (steps 05-07); no tool accepts an org_id.
--   3. Row-level security (0005, extended here to company_settings):
--      forTenant sets app.tenant_id for one transaction only
--      (set_config(..., true)), and each policy compares org_id
--      against it. A query with its WHERE clause deleted still
--      cannot cross companies, and WITH CHECK stops a write that
--      tries to plant a row in another company. Unset company
--      fails closed.
--   4. The Worker connects as a least-privilege connector
--      (stockroom_connector from 0005, member of stockroom_app
--      below): no BYPASSRLS, not the table owner, no TRUNCATE.
--      Hyperdrive query caching is off, so no cached answer can
--      cross companies either.
--
-- stockroom_migrator is the one deliberate way past the tenant
-- check, for migration/seed logins that must touch every company.
-- This migration grants it to NOBODY: grant it by hand only to a
-- migration login that the Worker never uses, never to
-- stockroom_connector / stockroom_app (revoked below so a stray
-- grant cannot survive), and never to a login whose connection
-- string is the Worker's DATABASE_URL fallback.
--   GRANT stockroom_migrator TO <migration-login>;
--   GRANT stockroom_app TO <connector-login>;  -- the Hyperdrive user
-- Seeding does not need it: scripts/seed-company.ts sets
-- app.tenant_id per phase (step 06) and works under the strict
-- policy.

CREATE TABLE IF NOT EXISTS company_settings (
	org_id text PRIMARY KEY,
	currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
	fiscal_year_start_month int NOT NULL DEFAULT 1
		CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
	sales_threshold numeric(12, 2) NOT NULL DEFAULT 0
		CHECK (sales_threshold >= 0),
	updated_at timestamptz NOT NULL DEFAULT now()
);

-- Roles are cluster-wide; create them once, wherever this runs
-- first, and repair them to least privilege if they already exist.
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
		CREATE ROLE stockroom_app NOLOGIN NOBYPASSRLS;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_migrator') THEN
		CREATE ROLE stockroom_migrator NOLOGIN NOBYPASSRLS;
	END IF;
END
$$;
ALTER ROLE stockroom_app
	NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE stockroom_migrator
	NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
-- stockroom_connector is created by 0005; keep it repaired too.
ALTER ROLE stockroom_connector
	NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- The step-06 connector login inherits the step-07 app grants, so
-- one Hyperdrive user serves both steps' tools. It must never
-- inherit the migrator bypass, directly or through stockroom_app.
GRANT stockroom_app TO stockroom_connector;
REVOKE stockroom_migrator FROM stockroom_connector;
REVOKE stockroom_migrator FROM stockroom_app;

-- Schema access: use, never create (0005 already did this; repeat
-- so this file stands on its own).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
GRANT USAGE ON SCHEMA public, staging TO stockroom_connector;

-- Table access: read and write rows, never truncate, never DDL.
-- REVOKE ALL on the new table first so no wider grant survives.
REVOKE ALL ON company_settings FROM stockroom_connector, stockroom_app, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON
	categories, customers, products, orders, order_items, company_settings,
	staging.flat_sales, staging.sales_1nf, staging.sales_orders,
	staging.order_lines_2nf
TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON company_settings
	TO stockroom_connector;

-- Future tables created by the migration owner get the same
-- row-only grant for both connector roles (still no TRUNCATE).
ALTER DEFAULT PRIVILEGES IN SCHEMA public
	GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging
	GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_app;

-- No TRUNCATE on company_settings for connector, app, PUBLIC or
-- the table owner (row-level security does not apply to TRUNCATE).
DO $$
DECLARE
	t record;
BEGIN
	FOR t IN
		SELECT schemaname, tablename, tableowner FROM pg_tables
		WHERE schemaname = 'public' AND tablename = 'company_settings'
	LOOP
		EXECUTE format('REVOKE TRUNCATE ON %I.%I FROM %I',
			t.schemaname, t.tablename, t.tableowner);
		EXECUTE format('REVOKE TRUNCATE ON %I.%I FROM PUBLIC',
			t.schemaname, t.tablename);
		EXECUTE format('REVOKE TRUNCATE ON %I.%I FROM stockroom_connector',
			t.schemaname, t.tablename);
		EXECUTE format('REVOKE TRUNCATE ON %I.%I FROM stockroom_app',
			t.schemaname, t.tablename);
	END LOOP;
END
$$;

-- One policy shape for every business table, company_settings
-- included. This replaces the strict step-06 policy on the nine
-- step-06 tables with the same tenant check plus the migrator
-- clause above; for every role the Worker can connect as, the two
-- are identical.
DO $$
DECLARE
	t text;
BEGIN
	FOREACH t IN ARRAY ARRAY[
		'categories', 'customers', 'products', 'orders', 'order_items',
		'company_settings',
		'staging.flat_sales', 'staging.sales_1nf', 'staging.sales_orders',
		'staging.order_lines_2nf'
	]
	LOOP
		EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
		EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
		EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
		EXECUTE format(
			'CREATE POLICY tenant_isolation ON %s
			 USING (
			   org_id = current_setting(''app.tenant_id'', true)
			   OR pg_has_role(current_user, ''stockroom_migrator'', ''USAGE'')
			 )
			 WITH CHECK (
			   org_id = current_setting(''app.tenant_id'', true)
			   OR pg_has_role(current_user, ''stockroom_migrator'', ''USAGE'')
			 )',
			t
		);
	END LOOP;
END
$$;

-- 0005: row-level security and the connector role (step 06).
--
-- Until now the only thing keeping one company's rows from another
-- was the org_id filter in every query. One forgotten WHERE clause
-- would leak. Now Postgres itself enforces the boundary:
--
--   * ENABLE + FORCE row level security on every business table
--     (the five normalized tables and the four staging tables;
--     every table that carries org_id). FORCE means the policies
--     apply to the table owner too, so no role this server connects
--     as can skip them by accident.
--   * One policy per table, for ALL roles, with
--     USING      (org_id = current_setting('app.tenant_id', true))
--     WITH CHECK (org_id = current_setting('app.tenant_id', true))
--     USING hides other companies' rows from reads, updates and
--     deletes; WITH CHECK refuses writing a row for another
--     company. The `true` (missing_ok) makes an unset company fail
--     closed: the setting is empty, no org_id equals it, and the
--     query sees and writes nothing.
--   * The company is set per transaction by forTenant (src/db.ts)
--     with set_config('app.tenant_id', $1, true), from the verified
--     token only. Seed and migration scripts set it the same way.
--
-- The connector role is the least-privilege role the Worker uses
-- (through Hyperdrive): it can read and write business rows and
-- nothing else. It is created HERE, in SQL, never in the Neon
-- console: a role made in the console or API joins neon_superuser
-- and gets BYPASSRLS, which skips every policy. Its password is
-- set by the owner outside git (ALTER ROLE ... PASSWORD, or the
-- Hyperdrive setup) and never committed.
--
-- TRUNCATE is revoked from everyone: row-level security does not
-- apply to TRUNCATE, so no role that serves traffic may hold it.
-- There are no SECURITY DEFINER functions and no views in this
-- schema; scripts/verify-local.ts checks that stays true, so the
-- connector has no side door around the policies.

-- The connector role, created or repaired to least privilege.
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
		CREATE ROLE stockroom_connector LOGIN;
	END IF;
END
$$;
ALTER ROLE stockroom_connector
	NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- Schema access: use, never create. PUBLIC loses CREATE on public
-- so no role can add a view or function beside the policies.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public, staging FROM stockroom_connector;
GRANT USAGE ON SCHEMA public, staging TO stockroom_connector;

-- Table access: read and write rows, never truncate, never DDL.
-- REVOKE ALL first so re-running this migration cannot leave a
-- wider grant behind from an earlier experiment.
REVOKE ALL ON
	categories, customers, products, orders, order_items,
	staging.flat_sales, staging.sales_1nf,
	staging.sales_orders, staging.order_lines_2nf
FROM stockroom_connector, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON
	categories, customers, products, orders, order_items,
	staging.flat_sales, staging.sales_1nf,
	staging.sales_orders, staging.order_lines_2nf
TO stockroom_connector;

-- Future tables created by the migration owner get the same
-- row-only grant for the connector (and still no TRUNCATE).
ALTER DEFAULT PRIVILEGES IN SCHEMA public
	GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging
	GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_connector;

-- No TRUNCATE for either role. The connector never receives it
-- above; the owner holds it implicitly as table owner, so revoke
-- it from the owner explicitly, table by table.
DO $$
DECLARE
	t record;
BEGIN
	FOR t IN
		SELECT schemaname, tablename, tableowner FROM pg_tables
		WHERE (schemaname = 'public' AND tablename IN
				('categories', 'customers', 'products', 'orders', 'order_items'))
			OR (schemaname = 'staging' AND tablename IN
				('flat_sales', 'sales_1nf', 'sales_orders', 'order_lines_2nf'))
	LOOP
		EXECUTE format('REVOKE TRUNCATE ON %I.%I FROM %I',
			t.schemaname, t.tablename, t.tableowner);
		EXECUTE format('REVOKE TRUNCATE ON %I.%I FROM PUBLIC',
			t.schemaname, t.tablename);
	END LOOP;
END
$$;

-- The policies. Written out per table so the migration reads as
-- the checklist it is: every business table, ENABLE and FORCE,
-- USING and WITH CHECK on the same condition.
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON categories;
CREATE POLICY tenant_isolation ON categories
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON customers;
CREATE POLICY tenant_isolation ON customers
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON products;
CREATE POLICY tenant_isolation ON products
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON orders;
CREATE POLICY tenant_isolation ON orders
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON order_items;
CREATE POLICY tenant_isolation ON order_items
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.flat_sales;
CREATE POLICY tenant_isolation ON staging.flat_sales
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.sales_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_1nf FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.sales_1nf;
CREATE POLICY tenant_isolation ON staging.sales_1nf
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.sales_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.sales_orders;
CREATE POLICY tenant_isolation ON staging.sales_orders
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.order_lines_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON staging.order_lines_2nf;
CREATE POLICY tenant_isolation ON staging.order_lines_2nf
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

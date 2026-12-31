// Copy the demo company's year of sales into another company, so a
// signed-in user's own company has data to ask about. $1 is the
// target org_id, $2 the source (the demo company from the
// migrations). Idempotent: the target's existing sales rows are
// deleted first, in foreign-key order, inside the caller's
// transaction. The $2 <> $1 guard on deletes makes it impossible
// to seed over the demo company itself. The staging spreadsheet is
// copied too, so compare_designs works for the seeded company.
//
// Step 06 (row-level security): one transaction cannot read the
// demo company's rows and write the target's under a single
// app.tenant_id, so the copy runs in three phases and the caller
// (scripts/seed-company.ts) sets the company for each phase the
// same way forTenant does:
//   1. tenant = target: delete the target's rows;
//   2. tenant = demo:   stage the demo rows into temp tables
//      (temp tables carry no policy; they live and die inside
//      this transaction, ON COMMIT DROP);
//   3. tenant = target: insert from the temp tables.
// SEED_STATEMENTS is the three phases concatenated, for the local
// PGlite check where the test role bypasses RLS.
export const DEMO_ORG_ID = "demo-company";

export const SEED_DELETE_STATEMENTS: string[] = [
	"DELETE FROM order_items WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM orders WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM products WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM customers WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM categories WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM staging.order_lines_2nf WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM staging.sales_orders WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM staging.sales_1nf WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM staging.flat_sales WHERE org_id = $1 AND $2 <> $1",
];

export const SEED_STAGE_STATEMENTS: string[] = [
	`CREATE TEMP TABLE seed_flat_sales ON COMMIT DROP AS
		SELECT $1 AS org_id, order_id, order_date, customer_name,
			customer_email, customer_city, product_name, category_name,
			quantity, unit_price, line_total
		FROM staging.flat_sales WHERE org_id = $2`,
	`CREATE TEMP TABLE seed_sales_1nf ON COMMIT DROP AS
		SELECT $1 AS org_id, order_id, line_no, order_date, customer_name,
			customer_email, customer_city, product_name, category_name,
			quantity, unit_price
		FROM staging.sales_1nf WHERE org_id = $2`,
	`CREATE TEMP TABLE seed_sales_orders ON COMMIT DROP AS
		SELECT $1 AS org_id, order_id, order_date, customer_name,
			customer_email, customer_city
		FROM staging.sales_orders WHERE org_id = $2`,
	`CREATE TEMP TABLE seed_order_lines_2nf ON COMMIT DROP AS
		SELECT $1 AS org_id, order_id, line_no, product_name,
			category_name, quantity, unit_price
		FROM staging.order_lines_2nf WHERE org_id = $2`,
	`CREATE TEMP TABLE seed_categories ON COMMIT DROP AS
		SELECT $1 AS org_id, category_id, name
		FROM categories WHERE org_id = $2`,
	`CREATE TEMP TABLE seed_customers ON COMMIT DROP AS
		SELECT $1 AS org_id, customer_id, name, email, city
		FROM customers WHERE org_id = $2`,
	`CREATE TEMP TABLE seed_products ON COMMIT DROP AS
		SELECT $1 AS org_id, product_id, category_id, name, catalog_price
		FROM products WHERE org_id = $2`,
	`CREATE TEMP TABLE seed_orders ON COMMIT DROP AS
		SELECT $1 AS org_id, order_id, customer_id, order_date
		FROM orders WHERE org_id = $2`,
	`CREATE TEMP TABLE seed_order_items ON COMMIT DROP AS
		SELECT $1 AS org_id, order_id, line_no, product_id, quantity, unit_price
		FROM order_items WHERE org_id = $2`,
];

export const SEED_INSERT_STATEMENTS: string[] = [
	"INSERT INTO staging.flat_sales SELECT * FROM seed_flat_sales WHERE org_id = $1 AND $2 <> $1",
	"INSERT INTO staging.sales_1nf SELECT * FROM seed_sales_1nf WHERE org_id = $1 AND $2 <> $1",
	"INSERT INTO staging.sales_orders SELECT * FROM seed_sales_orders WHERE org_id = $1 AND $2 <> $1",
	"INSERT INTO staging.order_lines_2nf SELECT * FROM seed_order_lines_2nf WHERE org_id = $1 AND $2 <> $1",
	"INSERT INTO categories SELECT * FROM seed_categories WHERE org_id = $1 AND $2 <> $1",
	"INSERT INTO customers SELECT * FROM seed_customers WHERE org_id = $1 AND $2 <> $1",
	"INSERT INTO products SELECT * FROM seed_products WHERE org_id = $1 AND $2 <> $1",
	"INSERT INTO orders SELECT * FROM seed_orders WHERE org_id = $1 AND $2 <> $1",
	"INSERT INTO order_items SELECT * FROM seed_order_items WHERE org_id = $1 AND $2 <> $1",
];

export const SEED_STATEMENTS: string[] = [
	...SEED_DELETE_STATEMENTS,
	...SEED_STAGE_STATEMENTS,
	...SEED_INSERT_STATEMENTS,
];

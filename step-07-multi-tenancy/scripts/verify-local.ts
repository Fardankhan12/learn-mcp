// Real-Postgres verification without Neon: PGlite is Postgres
// compiled to WebAssembly, so the exact migration files and the
// exact tool queries run against a real database engine here — a
// mock could not catch a wrong SQL statement. This does NOT prove
// the Neon branch is migrated; that is `npm run db:migrate` with
// the branch connection string. Run: npm run test:db
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
	COMPARE_NAMES,
	COMPARES,
	QUESTION_NAMES,
	QUESTIONS,
	SCHEMA_COLUMNS_SQL,
	SCHEMA_COUNTS_SQL,
} from "../src/questions.ts";
import type { Row } from "../src/questions.ts";
import {
	DEMO_ORG_ID,
	SEED_DELETE_STATEMENTS,
	SEED_INSERT_STATEMENTS,
	SEED_STAGE_STATEMENTS,
	SEED_STATEMENTS,
} from "../src/seed-sql.ts";
import type { TenantContext } from "../src/tenant.ts";

const db = new PGlite();
// Tenant contexts exactly as tenant.ts resolves them from a token:
// the orders tools take ctx, never an org_id input.
const demoCtx: TenantContext = {
	orgId: DEMO_ORG_ID,
	userId: "verify-local",
	role: "owner",
	tier: "shared",
};
const query = async (sql: string, params: Array<unknown> = []): Promise<Array<Row>> =>
	(await db.query(sql, params as Array<never>)).rows as Array<Row>;

// Migrations run cleanly, in order, on a fresh database.
const dir = new URL("../db/migrations/", import.meta.url);
const migrationFiles = readdirSync(dir)
	.filter((name) => name.endsWith(".sql"))
	.sort();
// Fresh-database sequence: step 06's 0005_rls.sql stays 0005, and
// step 07 tenancy/settings land as 0006, so a branch forked from
// step 06 (0005 already recorded) applies only 0006. The fork path
// is exercised at the end of this file.
assert.deepEqual(migrationFiles, [
	"0001_staging_flat_sales.sql",
	"0002_first_normal_form.sql",
	"0003_second_normal_form.sql",
	"0004_third_normal_form.sql",
	"0005_rls.sql",
	"0006_tenancy_settings.sql",
]);
for (const file of migrationFiles) {
	await db.exec(readFileSync(new URL(file, dir), "utf8"));
	console.log(`migration ${file}: ok`);
}

const counts = await query(SCHEMA_COUNTS_SQL, [DEMO_ORG_ID]);
console.log("demo company counts:", JSON.stringify(counts));
const countOf = (table: string) =>
	Number(counts.find((row) => row.table_name === table)?.rows_for_your_company);
assert.equal(countOf("customers"), 12);
assert.equal(countOf("categories"), 5);
assert.equal(countOf("products"), 16);
assert.ok(countOf("orders") >= 100, "a year of orders");
assert.ok(countOf("order_items") > countOf("orders"), "multi-line orders exist");
// 1NF split the 3 multi-product cells into 6 lines: order_items has
// 3 more rows than the flat spreadsheet.
assert.equal(countOf("order_items"), countOf("staging.flat_sales") + 3);

// Every named question answers for the demo company, and returns
// nothing (or a zero summary) for a company with no data — the
// org_id scoping is in the SQL, not in the caller.
for (const name of QUESTION_NAMES) {
	const def = QUESTIONS[name];
	const args =
		name === "customer_history"
			? { customer_email: "ali@karachifoods.example" }
			: { year: 2025, limit: 5 };
	const rows = await query(def.sql, def.params(DEMO_ORG_ID, args));
	assert.ok(rows.length > 0, `${name} returned rows for demo company`);
	const other = await query(def.sql, def.params("some-other-company", args));
	if (name === "sales_summary") {
		assert.equal(Number(other[0].total_revenue), 0, "other company revenue is zero");
		assert.equal(Number(other[0].orders), 0, "other company has no orders");
	} else {
		assert.equal(other.length, 0, `${name} leaks nothing to another company`);
	}
	console.log(`question ${name}: ${rows.length} rows, first=${JSON.stringify(rows[0])}`);
}

// compare_designs: the anomalies are really in the flat table, the
// normalized side has one answer each, and revenue survives.
for (const name of COMPARE_NAMES) {
	const def = COMPARES[name];
	const flat = await query(def.flatSql, [DEMO_ORG_ID]);
	const normalized = await query(def.normalizedSql, [DEMO_ORG_ID]);
	assert.ok(flat.length > 0, `${name}: flat side shows the anomaly`);
	assert.ok(normalized.length > 0, `${name}: normalized side answers`);
	console.log(
		`compare ${name}: flat=${JSON.stringify(flat[0])} normalized=${JSON.stringify(normalized[0])}`,
	);
}
const flatTotal = await query(COMPARES.total_revenue.flatSql, [DEMO_ORG_ID]);
const normTotal = await query(COMPARES.total_revenue.normalizedSql, [DEMO_ORG_ID]);
assert.equal(
	Number(flatTotal[0].spreadsheet_revenue),
	Number(normTotal[0].normalized_revenue),
	"normalizing lost no revenue",
);
const cities = await query(COMPARES.customer_cities.normalizedSql, [DEMO_ORG_ID]);
assert.deepEqual(cities, [{ email: "ali@karachifoods.example", the_one_city: "Karachi" }]);

// describe_schema reads the real catalog.
const columns = await query(SCHEMA_COLUMNS_SQL);
assert.ok(columns.length >= 40, "schema columns listed");

// A row cannot point at another company's row: org_id is in the FK.
await assert.rejects(
	query(
		`INSERT INTO orders (org_id, order_id, customer_id, order_date)
		 VALUES ('some-other-company', 1, 1, '2025-01-01')`,
	),
	/foreign key/i,
	"cross-company foreign key refused",
);

// Seed copy: another company gets the same year, scoped to itself,
// and re-seeding is idempotent.
for (let run = 0; run < 2; run++) {
	await db.exec("BEGIN");
	for (const sql of SEED_STATEMENTS) {
		await query(sql, ["test-company", DEMO_ORG_ID]);
	}
	await db.exec("COMMIT");
}
const seeded = await query(QUESTIONS.sales_summary.sql, ["test-company"]);
const demo = await query(QUESTIONS.sales_summary.sql, [DEMO_ORG_ID]);
assert.deepEqual(seeded, demo, "seeded company matches demo totals");

// ------------------------------------------------------------------
// Step 06 carried into step 07: row-level security, the connector
// role, the orders tools,
// the data matrix, the query check and the planted bugs.
//
// PGlite's own user is a superuser, which bypasses RLS even with
// FORCE, so the matrix runs as stockroom_connector (SET LOCAL
// ROLE) exactly as the Worker does through Hyperdrive. The query
// check runs the same tool functions as the superuser (a role that
// bypasses RLS): there only the org_id filter in the SQL can keep
// companies apart, which is what proves the queries themselves.
// ------------------------------------------------------------------
const { createOrder, getSalesSummary, listOrders } = await import("../src/orders.ts");
const OTHER_ORG = "test-company";
const BUSINESS_TABLES = [
	"categories",
	"customers",
	"products",
	"orders",
	"order_items",
	"company_settings",
	"staging.flat_sales",
	"staging.sales_1nf",
	"staging.sales_orders",
	"staging.order_lines_2nf",
];

// Rows that exist only in the other company, for identical
// not-found errors (inserted as the bypassing test role).
await query(
	`INSERT INTO customers (org_id, customer_id, name, email, city)
	 VALUES ($1, 999, 'Other Only Co', 'only-other@example.com', 'Lahore')`,
	[OTHER_ORG],
);
await query(`INSERT INTO categories (org_id, category_id, name) VALUES ($1, 999, 'Other Only')`, [
	OTHER_ORG,
]);
await query(
	`INSERT INTO products (org_id, product_id, category_id, name, catalog_price)
	 VALUES ($1, 999, 999, 'Other Only Product', 123.45)`,
	[OTHER_ORG],
);

type TxLike = { query(sql: string, params: unknown[]): Promise<Row[]> };
async function inTx<T>(
	role: "connector" | "app" | "bypass",
	orgId: string | null,
	fn: (tx: TxLike) => Promise<T>,
): Promise<T> {
	await db.exec("BEGIN");
	try {
		if (role === "connector") await db.exec("SET LOCAL ROLE stockroom_connector");
		if (role === "app") await db.exec("SET LOCAL ROLE stockroom_app");
		if (orgId !== null) {
			await query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
		}
		const tx: TxLike = { query: (sql, params) => query(sql, params) };
		const value = await fn(tx);
		await db.exec("COMMIT");
		return value;
	} catch (error) {
		await db.exec("ROLLBACK").catch(() => undefined);
		throw error;
	}
}
const asConnector = <T>(orgId: string | null, fn: (tx: TxLike) => Promise<T>) =>
	inTx("connector", orgId, fn);
const asBypass = <T>(orgId: string, fn: (tx: TxLike) => Promise<T>) => inTx("bypass", orgId, fn);

// Role and policy facts.
const roleRows = await query(
	`SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb
	 FROM pg_roles WHERE rolname = 'stockroom_connector'`,
);
assert.equal(roleRows.length, 1, "connector role exists");
assert.equal(roleRows[0].rolbypassrls, false, "connector has NOBYPASSRLS");
assert.equal(roleRows[0].rolsuper, false, "connector is not superuser");
assert.equal(roleRows[0].rolcreaterole, false, "connector cannot create roles");
assert.equal(roleRows[0].rolcreatedb, false, "connector cannot create databases");
const policies = await query(
	`SELECT schemaname, tablename, qual, with_check FROM pg_policies
	 WHERE policyname = 'tenant_isolation' ORDER BY schemaname, tablename`,
);
assert.equal(policies.length, 10, "one tenant policy per business table (incl. company_settings)");
for (const policy of policies) {
	assert.match(String(policy.qual), /app\.tenant_id/, "USING reads app.tenant_id");
	assert.match(String(policy.with_check), /app\.tenant_id/, "WITH CHECK reads app.tenant_id");
}
const forced = await query(
	`SELECT count(*)::int AS n FROM pg_class c
	 JOIN pg_namespace n ON n.oid = c.relnamespace
	 WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'r'
		AND c.relname IN ('categories','customers','products','orders','order_items',
			'company_settings','flat_sales','sales_1nf','sales_orders','order_lines_2nf')
		AND c.relrowsecurity AND c.relforcerowsecurity`,
);
assert.equal(Number(forced[0].n), 10, "RLS enabled and forced on all 10 tables");
for (const table of BUSINESS_TABLES) {
	const priv = await query(
		`SELECT has_table_privilege('stockroom_connector', $1, 'TRUNCATE') AS truncate,
			has_table_privilege('stockroom_connector', $1, 'SELECT') AS can_select`,
		[table],
	);
	assert.equal(priv[0].truncate, false, `connector cannot TRUNCATE ${table}`);
	assert.equal(priv[0].can_select, true, `connector can read ${table}`);
}
const sideDoors = await query(
	`SELECT
		(SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
			WHERE n.nspname IN ('public', 'staging') AND p.prosecdef) AS security_definer,
		(SELECT count(*)::int FROM pg_views WHERE schemaname IN ('public', 'staging')) AS views,
		(SELECT count(*)::int FROM pg_matviews WHERE schemaname IN ('public', 'staging')) AS matviews`,
);
assert.deepEqual(
	sideDoors[0],
	{ security_definer: 0, views: 0, matviews: 0 },
	"no SECURITY DEFINER function, view or materialized view beside the policies",
);
// Step 07 tenancy roles: app/migrator are NOLOGIN groups with no
// bypass; the step-06 connector inherits app, never migrator.
const tenancyRoles = await query(
	`SELECT rolname, rolbypassrls, rolcanlogin FROM pg_roles
	 WHERE rolname IN ('stockroom_app', 'stockroom_migrator') ORDER BY rolname`,
);
assert.equal(tenancyRoles.length, 2, "stockroom_app and stockroom_migrator exist");
for (const role of tenancyRoles) {
	assert.equal(role.rolbypassrls, false, `${role.rolname} has NOBYPASSRLS`);
	assert.equal(role.rolcanlogin, false, `${role.rolname} is a group role, not a login`);
}
const memberships = await query(
	`SELECT pg_has_role('stockroom_connector', 'stockroom_app', 'MEMBER') AS connector_in_app,
		pg_has_role('stockroom_connector', 'stockroom_migrator', 'MEMBER') AS connector_in_migrator,
		pg_has_role('stockroom_app', 'stockroom_migrator', 'MEMBER') AS app_in_migrator`,
);
assert.deepEqual(
	memberships[0],
	{ connector_in_app: true, connector_in_migrator: false, app_in_migrator: false },
	"connector inherits app grants, never the migrator bypass",
);
console.log("step06/07 role/policy checks: ok");

// Data matrix: act as the demo company through the connector role
// against every business table.
const demoCounts = new Map<string, number>();
for (const table of BUSINESS_TABLES) {
	const rows = await query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [
		DEMO_ORG_ID,
	]);
	demoCounts.set(table, Number(rows[0].n));
}
await asConnector(DEMO_ORG_ID, async (tx) => {
	for (const table of BUSINESS_TABLES) {
		const all = await tx.query(`SELECT count(*)::int AS n FROM ${table}`, []);
		assert.equal(Number(all[0].n), demoCounts.get(table), `matrix: ${table} shows only demo rows`);
		const other = await tx.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [
			OTHER_ORG,
		]);
		assert.equal(Number(other[0].n), 0, `matrix: ${table} hides other company`);
		const updated = await tx.query(
			`UPDATE ${table} SET org_id = org_id WHERE org_id = $1 RETURNING org_id`,
			[OTHER_ORG],
		);
		assert.equal(updated.length, 0, `matrix: ${table} other rows not updatable`);
		const deleted = await tx.query(`DELETE FROM ${table} WHERE org_id = $1 RETURNING org_id`, [
			OTHER_ORG,
		]);
		assert.equal(deleted.length, 0, `matrix: ${table} other rows not deletable`);
	}
});
// No company set: fail closed on every table.
await asConnector(null, async (tx) => {
	for (const table of BUSINESS_TABLES) {
		const rows = await tx.query(`SELECT count(*)::int AS n FROM ${table}`, []);
		assert.equal(Number(rows[0].n), 0, `no tenant: ${table} shows nothing`);
	}
});
// Writing another company's row is refused on every table.
const otherInserts: Record<string, string> = {
	categories: `INSERT INTO categories VALUES ('${OTHER_ORG}', 9001, 'Planted')`,
	customers: `INSERT INTO customers VALUES ('${OTHER_ORG}', 9001, 'Planted', 'planted@example.com', 'City')`,
	products: `INSERT INTO products VALUES ('${OTHER_ORG}', 9001, 1, 'Planted', 10)`,
	orders: `INSERT INTO orders VALUES ('${OTHER_ORG}', 9001, 1, '2026-01-01')`,
	order_items: `INSERT INTO order_items VALUES ('${OTHER_ORG}', 9001, 99, 1, 1, 10)`,
	company_settings: `INSERT INTO company_settings VALUES ('${OTHER_ORG}', 'PKR', 1, 0, now())`,
	"staging.flat_sales": `INSERT INTO staging.flat_sales VALUES ('${OTHER_ORG}', 9001, '2026-01-01', 'P', 'p@example.com', 'City', 'Prod', 'Cat', 1, 10, 10)`,
	"staging.sales_1nf": `INSERT INTO staging.sales_1nf VALUES ('${OTHER_ORG}', 9001, 1, '2026-01-01', 'P', 'p@example.com', 'City', 'Prod', 'Cat', 1, 10)`,
	"staging.sales_orders": `INSERT INTO staging.sales_orders VALUES ('${OTHER_ORG}', 9001, '2026-01-01', 'P', 'p@example.com', 'City')`,
	"staging.order_lines_2nf": `INSERT INTO staging.order_lines_2nf VALUES ('${OTHER_ORG}', 9001, 99, 'Prod', 'Cat', 1, 10)`,
};
for (const [table, sql] of Object.entries(otherInserts)) {
	await assert.rejects(
		asConnector(DEMO_ORG_ID, (tx) => tx.query(sql, [])),
		/row-level security/i,
		`matrix: writing other company's ${table} row refused`,
	);
}
console.log("step06/07 data matrix: ok (10 tables, read/update/delete/write, fail-closed)");

// The new tools, through the connector role as the demo company.
const demoOrders = demoCounts.get("orders") ?? 0;
await asConnector(DEMO_ORG_ID, async (tx) => {
	// Cursor pagination walks every order exactly once, newest first.
	const seen = new Set<number>();
	let cursor: string | undefined;
	let pages = 0;
	for (;;) {
		const page = await listOrders(tx, demoCtx, { limit: 10, cursor });
		pages++;
		for (const order of page.orders) {
			assert.ok(!seen.has(Number(order.order_id)), "no order repeated across pages");
			seen.add(Number(order.order_id));
		}
		if (!page.next_cursor) break;
		cursor = page.next_cursor;
		assert.ok(pages < 50, "pagination terminates");
	}
	assert.equal(seen.size, demoOrders, "pagination covers every demo order");
	// Filters.
	const byCustomer = await listOrders(tx, demoCtx, {
		customer_email: "ali@karachifoods.example",
		limit: 50,
	});
	assert.ok(byCustomer.orders.length > 0, "customer filter finds orders");
	assert.ok(
		byCustomer.orders.every((o) => o.customer_email === "ali@karachifoods.example"),
		"customer filter returns only that customer",
	);
	const byDate = await listOrders(tx, demoCtx, {
		date_from: "2025-06-01",
		date_to: "2025-06-30",
		limit: 50,
	});
	assert.ok(byDate.orders.length > 0, "date filter finds June orders");
	assert.ok(
		byDate.orders.every(
			(o) => String(o.order_date) >= "2025-06-01" && String(o.order_date) <= "2025-06-30",
		),
		"date filter stays in range",
	);
	const productRows = await tx.query(
		"SELECT name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1",
		[DEMO_ORG_ID],
	);
	const byProduct = await listOrders(tx, demoCtx, {
		product_name: String(productRows[0].name),
		limit: 50,
	});
	assert.ok(byProduct.orders.length > 0, "product filter finds orders");
	const unknownProduct = await listOrders(tx, demoCtx, {
		product_name: "Other Only Product",
	});
	assert.equal(unknownProduct.orders.length, 0, "other company's product matches nothing");
	// Summaries agree with the known demo total in every grouping.
	for (const group_by of ["month", "product", "customer"] as const) {
		const rows = await getSalesSummary(tx, demoCtx, { group_by, limit: 50 });
		const revenue = rows.reduce((sum, row) => sum + Number(row.revenue), 0);
		assert.ok(rows.length > 0, `summary by ${group_by} has rows`);
		assert.ok(
			Math.abs(revenue - Number(demo[0].total_revenue)) < 0.01,
			`summary by ${group_by} revenue matches demo total`,
		);
	}
});
console.log("step06/07 list_orders + get_sales_summary: ok");

// create_order: price copied, transaction, identical not-found.
const catalog = await query(
	`SELECT name, catalog_price::float8 AS price FROM products
	 WHERE org_id = $1 ORDER BY product_id LIMIT 2`,
	[DEMO_ORG_ID],
);
const created = await asConnector(DEMO_ORG_ID, (tx) =>
	createOrder(tx, demoCtx, {
		customer_email: "ali@karachifoods.example",
		order_date: "2026-01-15",
		items: [
			{ product_name: String(catalog[0].name), quantity: 2 },
			{ product_name: String(catalog[1].name), quantity: 1 },
			{ product_name: String(catalog[0].name), quantity: 1 },
		],
	}),
);
assert.equal(created.lines.length, 2, "duplicate product merged into one line");
assert.equal(created.lines[0].quantity, 3, "merged quantity adds up");
assert.equal(
	created.lines[0].unit_price,
	Number(catalog[0].price),
	"unit_price copied from catalog",
);
// A later catalog price change must not rewrite the saved order.
await asConnector(DEMO_ORG_ID, async (tx) => {
	await tx.query(
		"UPDATE products SET catalog_price = catalog_price + 100 WHERE org_id = $1 AND name = $2",
		[DEMO_ORG_ID, String(catalog[0].name)],
	);
	const page = await listOrders(tx, demoCtx, {
		date_from: "2026-01-15",
		date_to: "2026-01-15",
	});
	assert.equal(page.orders.length, 1, "created order is listable");
	assert.equal(
		Number(page.orders[0].order_total),
		created.order_total,
		"saved order total survives a catalog price change",
	);
});
// A bad line rolls the whole order back.
const ordersBefore = Number(
	(await query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [DEMO_ORG_ID]))[0].n,
);
await assert.rejects(
	asConnector(DEMO_ORG_ID, (tx) =>
		createOrder(tx, demoCtx, {
			customer_email: "ali@karachifoods.example",
			order_date: "2026-01-16",
			items: [
				{ product_name: String(catalog[1].name), quantity: 1 },
				{ product_name: "No Such Product", quantity: 1 },
			],
		}),
	),
	/Not found: no product/,
	"unknown product refused",
);
const ordersAfter = Number(
	(await query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [DEMO_ORG_ID]))[0].n,
);
assert.equal(ordersAfter, ordersBefore, "failed create_order saved nothing");
// Identical not-found: other company's row vs no such row.
async function createError(ctx: TenantContext, email: string, product: string) {
	try {
		await asConnector(ctx.orgId, (tx) =>
			createOrder(tx, ctx, {
				customer_email: email,
				items: [{ product_name: product, quantity: 1 }],
			}),
		);
		return "no error";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}
const otherCustomerError = await createError(
	demoCtx,
	"only-other@example.com",
	String(catalog[0].name),
);
const missingCustomerError = await createError(
	demoCtx,
	"nobody@example.com",
	String(catalog[0].name),
);
assert.equal(otherCustomerError, missingCustomerError, "customer not-found is identical");
const otherProductError = await createError(
	demoCtx,
	"ali@karachifoods.example",
	"Other Only Product",
);
const missingProductError = await createError(
	demoCtx,
	"ali@karachifoods.example",
	"No Such Product",
);
// Same wording either way: the message names only what the caller
// typed, never that the product exists in another company.
assert.equal(
	otherProductError.replace("Other Only Product", "X"),
	missingProductError.replace("No Such Product", "X"),
	"product not-found is identical",
);
console.log("step06/07 create_order: ok (copied price, rollback, identical not-found)");

// Query check: the same tools as a role that BYPASSES RLS. Only the
// org_id filter in the SQL keeps the other company out here.
await asBypass(DEMO_ORG_ID, async (tx) => {
	const page = await listOrders(tx, demoCtx, { limit: 50 });
	assert.ok(
		page.orders.every((o) => Number(o.order_id) !== 999),
		"query check: list_orders SQL scopes by org_id",
	);
	const rows = await getSalesSummary(tx, demoCtx, { group_by: "customer", limit: 50 });
	assert.ok(
		rows.every((row) => row.customer_email !== "only-other@example.com"),
		"query check: summary SQL scopes by org_id",
	);
	const revenue = rows.reduce((sum, row) => sum + Number(row.revenue), 0);
	assert.ok(
		revenue < Number(demo[0].total_revenue) + created.order_total + 1,
		"query check: summary revenue is one company's, not both",
	);
});
// Static query check: every SQL string touching a business table
// in the tool code must mention org_id.
function sqlViolations(source: string): string[] {
	const strings = [...source.matchAll(/`([^`]*)`/gs), ...source.matchAll(/"([^"\n]*)"/g)].map(
		(match) => match[1],
	);
	return strings.filter(
		(sql) =>
			/\b(FROM|JOIN|INTO|UPDATE|DELETE\s+FROM)\s+(staging\.)?(categories|customers|products|orders|order_items|company_settings|flat_sales|sales_1nf|sales_orders|order_lines_2nf)\b/i.test(
				sql,
			) && !sql.includes("org_id"),
	);
}
for (const file of [
	"../src/orders.ts",
	"../src/questions.ts",
	"../src/seed-sql.ts",
	"../src/company-settings.ts",
]) {
	const source = readFileSync(new URL(file, import.meta.url), "utf8");
	assert.deepEqual(sqlViolations(source), [], `static query check: ${file}`);
}
assert.equal(
	sqlViolations("`SELECT * FROM orders ORDER BY order_date`").length,
	1,
	"static query check catches a query with no org_id",
);
console.log("step06/07 query check: ok (bypass role + static scan)");

// Planted bugs, each shown caught by the check that must catch it,
// then rolled back / discarded. See NOTES.md for which is which.
// 1. WITH CHECK (true): the data matrix's write test catches it.
await db.exec("BEGIN");
try {
	await db.exec("ALTER POLICY tenant_isolation ON orders WITH CHECK (true)");
	await db.exec("SET LOCAL ROLE stockroom_connector");
	await query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
	// No RETURNING: the new row would still be invisible under
	// USING, and RETURNING would refuse it for that separate reason.
	const planted = await db.query(
		`INSERT INTO orders VALUES ('${OTHER_ORG}', 999001, 1, '2026-01-01')`,
	);
	assert.equal(planted.affectedRows, 1, "planted WITH CHECK (true) lets the write through");
} finally {
	await db.exec("ROLLBACK");
}
const restored = await query(
	`SELECT with_check FROM pg_policies
	 WHERE policyname = 'tenant_isolation' AND tablename = 'orders'`,
);
assert.match(String(restored[0].with_check), /app\.tenant_id/, "planted policy rolled back");
// 2. A query outside forTenant (no tenant set): fail-closed empty,
//    which the matrix catches because the demo rows are missing.
await asConnector(null, async (tx) => {
	const rows = await tx.query("SELECT count(*)::int AS n FROM orders", []);
	assert.equal(Number(rows[0].n), 0, "outside forTenant sees nothing");
	assert.notEqual(Number(rows[0].n), demoOrders, "matrix expected-rows check catches it");
});
// 3. A query with no org_id in its WHERE: the matrix CANNOT catch
//    it (RLS still hides the other company); the query check can.
const plantedSql = "SELECT count(*)::int AS n FROM orders";
await asConnector(DEMO_ORG_ID, async (tx) => {
	const rows = await tx.query(plantedSql, []);
	assert.equal(
		Number(rows[0].n),
		ordersAfter,
		"matrix cannot catch missing org_id: RLS hides the leak",
	);
});
await asBypass(DEMO_ORG_ID, async (tx) => {
	const rows = await tx.query(plantedSql, []);
	assert.ok(
		Number(rows[0].n) > ordersAfter,
		"query check catches missing org_id: bypass role sees both companies",
	);
});
console.log(
	"step06/07 planted bugs: WITH CHECK(true) and outside-forTenant caught by matrix; missing org_id caught only by query check",
);

// --- Step 07 cross-tenant suite, database side --------------------
// Run as the connector role (stockroom_app: no BYPASSRLS, not the
// owner) with app.tenant_id set for one transaction, exactly as the
// tenant router does. The queries below deliberately have NO
// org_id WHERE clause: row-level security alone must keep companies
// apart. (The Workers side of the suite is test/tenancy/.)
async function asTenant(
	instance: PGlite,
	orgId: string | null,
	sql: string,
	params: Array<unknown> = [],
): Promise<Array<Row>> {
	await instance.exec("BEGIN");
	try {
		await instance.exec("SET ROLE stockroom_app");
		if (orgId !== null) {
			await instance.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
		}
		const rows = (await instance.query(sql, params as Array<never>)).rows as Array<Row>;
		await instance.exec("COMMIT");
		return rows;
	} catch (error) {
		await instance.exec("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		await instance.exec("RESET ROLE").catch(() => undefined);
	}
}

await query(
	`INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
	 VALUES ($1, 'PKR', 7, 5000), ($2, 'AED', 1, 9000)
	 ON CONFLICT (org_id) DO UPDATE SET currency = EXCLUDED.currency`,
	[DEMO_ORG_ID, "test-company"],
);

// Shared tier: no WHERE clause, still only the caller's company.
const visibleOrgs = await asTenant(db, DEMO_ORG_ID, "SELECT DISTINCT org_id FROM orders");
assert.deepEqual(
	visibleOrgs,
	[{ org_id: DEMO_ORG_ID }],
	"RLS: orders without WHERE stay in-company",
);
const visibleSettings = await asTenant(
	db,
	DEMO_ORG_ID,
	"SELECT org_id, currency FROM company_settings",
);
assert.deepEqual(
	visibleSettings,
	[{ org_id: DEMO_ORG_ID, currency: "PKR" }],
	"RLS: settings without WHERE stay in-company",
);
const otherSettings = await asTenant(
	db,
	"test-company",
	"SELECT org_id, currency FROM company_settings",
);
assert.deepEqual(otherSettings, [{ org_id: "test-company", currency: "AED" }]);

// No tenant set at all: nothing is visible (fail closed).
const unset = await asTenant(db, null, "SELECT count(*)::int AS n FROM orders");
assert.equal(Number(unset[0].n), 0, "RLS: no tenant set sees no rows");

// Writes cannot plant or touch another company's rows.
await assert.rejects(
	asTenant(
		db,
		DEMO_ORG_ID,
		`INSERT INTO customers (org_id, customer_id, name, email, city)
		 VALUES ('test-company', 9999, 'Intruder', 'intruder@example.com', 'Nowhere')`,
	),
	/row-level security/i,
	"RLS: WITH CHECK refuses a row for another company",
);
const updatedOther = await asTenant(
	db,
	DEMO_ORG_ID,
	"UPDATE customers SET city = 'Hacked' WHERE org_id = 'test-company' RETURNING customer_id",
);
assert.equal(updatedOther.length, 0, "RLS: update of another company touches nothing");
const deletedOther = await asTenant(
	db,
	DEMO_ORG_ID,
	"DELETE FROM orders WHERE org_id = 'test-company' RETURNING order_id",
);
assert.equal(deletedOther.length, 0, "RLS: delete of another company touches nothing");
console.log(
	"tenancy shared tier: RLS holds without WHERE, writes fenced, unset tenant sees nothing",
);

// Dedicated tier: a second database with the same migrations. Only
// the dedicated company's rows are seeded into it (plus the demo
// company the migrations themselves create); the shared companies'
// data is simply not there, and RLS still fences inside it.
const dedicated = new PGlite();
for (const file of migrationFiles) {
	await dedicated.exec(readFileSync(new URL(file, dir), "utf8"));
}
await dedicated.exec("BEGIN");
for (const sql of SEED_STATEMENTS) {
	await dedicated.query(sql, ["dedicated-company", DEMO_ORG_ID] as Array<never>);
}
await dedicated.exec("COMMIT");
const dedicatedOrgs = await asTenant(
	dedicated,
	"dedicated-company",
	"SELECT DISTINCT org_id FROM orders",
);
assert.deepEqual(
	dedicatedOrgs,
	[{ org_id: "dedicated-company" }],
	"dedicated DB: only its company",
);
const sharedInDedicated = await asTenant(
	dedicated,
	"test-company",
	"SELECT count(*)::int AS n FROM orders",
);
assert.equal(Number(sharedInDedicated[0].n), 0, "dedicated DB: shared company has no rows there");
const dedicatedSummary = await asTenant(
	dedicated,
	"dedicated-company",
	QUESTIONS.sales_summary.sql,
	["dedicated-company"],
);
assert.deepEqual(dedicatedSummary, demo, "dedicated company answers the same tools identically");
await dedicated.close();
console.log("tenancy dedicated tier: separate database, same schema, same answers, RLS still on");

// --- Migration fork path: branch forked from step 06 -------------
// Simulate a Neon branch forked after step 06: 0001-0005_rls.sql
// applied and recorded in schema_migrations, then step 07's runner
// (scripts/migrate-lib.ts logic: skip recorded names, apply the
// rest in order, each in its own transaction) runs against it.
// Only 0006 may apply, and the result must carry RLS + tenancy +
// settings with the orders tools working as the connector.
const fork = new PGlite();
const forkQuery = async (sql: string, params: Array<unknown> = []): Promise<Array<Row>> =>
	(await fork.query(sql, params as Array<never>)).rows as Array<Row>;
await fork.exec(
	`CREATE TABLE schema_migrations (
		name text PRIMARY KEY,
		applied_at timestamptz NOT NULL DEFAULT now()
	)`,
);
for (const file of migrationFiles.filter((name) => name !== "0006_tenancy_settings.sql")) {
	await fork.exec(readFileSync(new URL(file, dir), "utf8"));
	await forkQuery("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
}
const forkApplied: Array<string> = [];
{
	const recorded = new Set(
		(await forkQuery("SELECT name FROM schema_migrations")).map((row) => row.name as string),
	);
	for (const file of migrationFiles) {
		if (recorded.has(file)) {
			continue;
		}
		await fork.exec("BEGIN");
		try {
			await fork.exec(readFileSync(new URL(file, dir), "utf8"));
			await forkQuery("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
			await fork.exec("COMMIT");
			forkApplied.push(file);
		} catch (error) {
			await fork.exec("ROLLBACK").catch(() => undefined);
			throw error;
		}
	}
}
assert.deepEqual(
	forkApplied,
	["0006_tenancy_settings.sql"],
	"step-06 fork applies only 0006, no renumbered 0005 conflict",
);
// Re-running 0006 by hand is also safe (idempotent), and the policy
// set stays at one per business table.
await fork.exec(readFileSync(new URL("0006_tenancy_settings.sql", dir), "utf8"));
const forkPolicies = await forkQuery(
	`SELECT count(*)::int AS n FROM pg_policies WHERE policyname = 'tenant_isolation'`,
);
assert.equal(Number(forkPolicies[0].n), 10, "fork: 10 tenant policies after 0006");
const forkRoles = await forkQuery(
	`SELECT pg_has_role('stockroom_connector', 'stockroom_app', 'MEMBER') AS in_app,
		pg_has_role('stockroom_connector', 'stockroom_migrator', 'MEMBER') AS in_migrator`,
);
assert.deepEqual(forkRoles[0], { in_app: true, in_migrator: false });
// Settings + orders on the fork, as the connector role with the
// tenant set per transaction, exactly as forTenant does.
await forkQuery(`INSERT INTO company_settings (org_id, currency) VALUES ($1, 'PKR'), ($2, 'AED')`, [
	DEMO_ORG_ID,
	OTHER_ORG,
]);
async function forkAsConnector<T>(orgId: string, fn: (tx: TxLike) => Promise<T>): Promise<T> {
	await fork.exec("BEGIN");
	try {
		await fork.exec("SET LOCAL ROLE stockroom_connector");
		await forkQuery("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
		const value = await fn({ query: (sql, params) => forkQuery(sql, params) });
		await fork.exec("COMMIT");
		return value;
	} catch (error) {
		await fork.exec("ROLLBACK").catch(() => undefined);
		throw error;
	}
}
const forkSettings = await forkAsConnector(DEMO_ORG_ID, (tx) =>
	tx.query("SELECT org_id, currency FROM company_settings", []),
);
assert.deepEqual(forkSettings, [{ org_id: DEMO_ORG_ID, currency: "PKR" }], "fork: settings RLS");
const forkOrder = await forkAsConnector(DEMO_ORG_ID, (tx) =>
	createOrder(tx, demoCtx, {
		customer_email: "ali@karachifoods.example",
		order_date: "2026-02-01",
		items: [{ product_name: "Basmati Rice 5kg", quantity: 1 }],
	}),
);
assert.ok(forkOrder.order_id > 0, "fork: create_order works after 0006");
const forkPage = await forkAsConnector(DEMO_ORG_ID, (tx) =>
	listOrders(tx, demoCtx, { date_from: "2026-02-01", date_to: "2026-02-01" }),
);
assert.equal(forkPage.orders.length, 1, "fork: list_orders sees the created order");
const forkSummary = await forkAsConnector(DEMO_ORG_ID, (tx) =>
	getSalesSummary(tx, demoCtx, { group_by: "month", limit: 50 }),
);
assert.ok(forkSummary.length > 0, "fork: get_sales_summary answers");
// Phased seed (scripts/seed-company.ts) under FORCE RLS, as the
// connector: delete as target, stage as demo, insert as target.
// No migrator bypass involved.
await fork.exec("BEGIN");
try {
	await fork.exec("SET LOCAL ROLE stockroom_connector");
	const setForkTenant = (orgId: string) =>
		forkQuery("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
	await setForkTenant("phased-company");
	for (const sql of SEED_DELETE_STATEMENTS) {
		await forkQuery(sql, ["phased-company", DEMO_ORG_ID]);
	}
	await setForkTenant(DEMO_ORG_ID);
	for (const sql of SEED_STAGE_STATEMENTS) {
		await forkQuery(sql, ["phased-company", DEMO_ORG_ID]);
	}
	await setForkTenant("phased-company");
	for (const sql of SEED_INSERT_STATEMENTS) {
		await forkQuery(sql, ["phased-company", DEMO_ORG_ID]);
	}
	const phased = await forkQuery("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [
		"phased-company",
	]);
	assert.ok(Number(phased[0].n) >= 100, "fork: phased seed copied the demo year under RLS");
	await fork.exec("COMMIT");
} catch (error) {
	await fork.exec("ROLLBACK").catch(() => undefined);
	throw error;
}
await fork.close();
console.log(
	"migration fork path: step-06 branch + 0006 only, RLS+tenancy+settings, orders+seed ok",
);

console.log("verify-local: all checks passed");
await db.close();

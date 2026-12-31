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
	type Row,
} from "../src/questions.ts";
import { DEMO_ORG_ID, SEED_STATEMENTS } from "../src/seed-sql.ts";

const db = new PGlite();
const query = async (sql: string, params: unknown[] = []): Promise<Row[]> =>
	(await db.query(sql, params as never[])).rows as Row[];

// Migrations run cleanly, in order, on a fresh database.
const dir = new URL("../db/migrations/", import.meta.url);
for (const file of readdirSync(dir)
	.filter((name) => name.endsWith(".sql"))
	.sort()) {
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
	for (const sql of SEED_STATEMENTS) await query(sql, ["test-company", DEMO_ORG_ID]);
	await db.exec("COMMIT");
}
const seeded = await query(QUESTIONS.sales_summary.sql, ["test-company"]);
const demo = await query(QUESTIONS.sales_summary.sql, [DEMO_ORG_ID]);
assert.deepEqual(seeded, demo, "seeded company matches demo totals");

console.log("verify-local: all checks passed");
await db.close();

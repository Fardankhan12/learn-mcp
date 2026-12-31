// Copy the demo company's sales year into your own company, so
// your signed-in account sees data. Run:
//   TARGET_ORG_ID=<your company id> npm run db:seed
// The company id is the organization id Better Auth created (the
// org_id claim in your token). Re-running replaces that company's
// sales rows with a fresh copy of the demo year.
import pg from "pg";
import { DEMO_ORG_ID, SEED_STATEMENTS } from "../src/seed-sql.ts";
import { envValue, requireDatabaseUrl } from "./env-file.ts";

const target = envValue("TARGET_ORG_ID");
if (!target || target === DEMO_ORG_ID) {
	console.error("Set TARGET_ORG_ID to your own company (organization) id, not the demo company.");
	process.exit(1);
}

const client = new pg.Client({ connectionString: requireDatabaseUrl() });
client.on("error", (error) => console.error("Neon client error:", error.message));
await client.connect();
try {
	await client.query("BEGIN");
	for (const sql of SEED_STATEMENTS) {
		await client.query(sql, [target, DEMO_ORG_ID]);
	}
	await client.query("COMMIT");
	const counts = await client.query(
		`SELECT (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
			(SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items,
			(SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers`,
		[target],
	);
	console.log(`Seeded company ${target}:`, counts.rows[0]);
} catch (error) {
	await client.query("ROLLBACK").catch(() => undefined);
	throw error;
} finally {
	await client.end().catch(() => undefined);
}

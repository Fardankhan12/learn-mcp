// Copy the demo company's sales year into your own company, so
// your signed-in account sees data. Run:
//   TARGET_ORG_ID=<your company id> npm run db:seed
// The company id is the organization id Better Auth created (the
// org_id claim in your token). Re-running replaces that company's
// sales rows with a fresh copy of the demo year.
//
// Row-level security is FORCE-d (0005/0006), so this script
// (running as the owner role) sets app.tenant_id per phase exactly
// like forTenant does, or it would see and write nothing; it does
// not need the stockroom_migrator bypass. DATABASE_URL here is the
// OWNER connection string for the shared step-07 branch (or a
// branch forked from step 06), from the git-ignored .dev.vars; the
// Worker itself uses the connector role through Hyperdrive. For a
// dedicated company, point DATABASE_URL at its database instead.
import pg from "pg";
import {
	DEMO_ORG_ID,
	SEED_DELETE_STATEMENTS,
	SEED_INSERT_STATEMENTS,
	SEED_STAGE_STATEMENTS,
} from "../src/seed-sql.ts";
import { envValue, requireDatabaseUrl } from "./env-file.ts";

const target = envValue("TARGET_ORG_ID");
if (!target || target === DEMO_ORG_ID) {
	console.error("Set TARGET_ORG_ID to your own company (organization) id, not the demo company.");
	process.exit(1);
}

const client = new pg.Client({ connectionString: requireDatabaseUrl() });
client.on("error", () => console.error("Sales database client error"));
await client.connect();
try {
	await client.query("BEGIN");
	const setTenant = (orgId: string) =>
		client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
	await setTenant(target);
	for (const sql of SEED_DELETE_STATEMENTS) {
		await client.query(sql, [target, DEMO_ORG_ID]);
	}
	await setTenant(DEMO_ORG_ID);
	for (const sql of SEED_STAGE_STATEMENTS) {
		await client.query(sql, [target, DEMO_ORG_ID]);
	}
	await setTenant(target);
	for (const sql of SEED_INSERT_STATEMENTS) {
		await client.query(sql, [target, DEMO_ORG_ID]);
	}
	// Counts inside the transaction, tenant still set: after COMMIT
	// the setting is gone and RLS would correctly report zero.
	const counts = await client.query(
		`SELECT (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
			(SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items,
			(SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers`,
		[target],
	);
	await client.query("COMMIT");
	console.log(`Seeded company ${target}:`, counts.rows[0]);
} catch (error) {
	await client.query("ROLLBACK").catch(() => undefined);
	throw error;
} finally {
	await client.end().catch(() => undefined);
}

// Apply db/migrations/*.sql to Neon, in order, once each, as the
// OWNER role (DATABASE_URL in the git-ignored .dev.vars). The
// Worker never runs migrations and never holds the owner password;
// it connects as stockroom_connector through Hyperdrive (0005).
// A future migration that writes business rows must set
// app.tenant_id per company inside its transaction, like
// scripts/seed-company.ts, because RLS is FORCE-d.
// A schema_migrations table records what ran, so re-running is a
// no-op and every branch ends up with the same schema. Each file
// runs in its own transaction: a failed migration leaves nothing
// half-applied. Run: npm run db:migrate
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { requireDatabaseUrl } from "./env-file.ts";

const client = new pg.Client({ connectionString: requireDatabaseUrl() });
client.on("error", (error) => console.error("Neon client error:", error.message));
await client.connect();
try {
	await client.query(
		`CREATE TABLE IF NOT EXISTS schema_migrations (
			name text PRIMARY KEY,
			applied_at timestamptz NOT NULL DEFAULT now()
		)`,
	);
	const applied = new Set(
		(await client.query("SELECT name FROM schema_migrations")).rows.map(
			(row) => row.name as string,
		),
	);
	const dir = new URL("../db/migrations/", import.meta.url);
	const files = readdirSync(dir)
		.filter((name) => name.endsWith(".sql"))
		.sort();
	for (const file of files) {
		if (applied.has(file)) {
			console.log(`skip ${file} (already applied)`);
			continue;
		}
		const sql = readFileSync(new URL(file, dir), "utf8");
		await client.query("BEGIN");
		try {
			await client.query(sql);
			await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
			await client.query("COMMIT");
			console.log(`applied ${file}`);
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		}
	}
} finally {
	await client.end().catch(() => undefined);
}

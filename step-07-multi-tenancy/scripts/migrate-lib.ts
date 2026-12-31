// Shared migration runner: apply db/migrations/*.sql to one Neon
// database, in order, once each. A schema_migrations table records
// what ran, so re-running is a no-op and every tenant database ends
// up with the same schema: fresh databases run 0001-0006, a branch
// forked from step 06 already records 0005_rls.sql and applies
// only 0006_tenancy_settings.sql. Each file runs in its own
// transaction: a failed migration leaves nothing half-applied.
// Run as the owner/migration login, never as the Worker's
// connector role.
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";

export async function applyMigrations(connectionString: string, label: string): Promise<void> {
	const client = new pg.Client({ connectionString });
	client.on("error", (error) => console.error(`Neon client error (${label}):`, error.message));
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
				console.log(`[${label}] skip ${file} (already applied)`);
				continue;
			}
			const sql = readFileSync(new URL(file, dir), "utf8");
			await client.query("BEGIN");
			try {
				await client.query(sql);
				await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
				await client.query("COMMIT");
				console.log(`[${label}] applied ${file}`);
			} catch (error) {
				await client.query("ROLLBACK");
				throw error;
			}
		}
	} finally {
		await client.end().catch(() => undefined);
	}
}

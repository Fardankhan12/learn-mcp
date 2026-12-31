import pg from "pg";
import type { Env } from "./env.ts";
import type { Row, SalesDb } from "./questions.ts";

// The business database: Neon Postgres, reached with node-postgres
// (pg), the driver Neon recommends from Workers (with Hyperdrive,
// which step 06 adds). One short-lived Client per query: a Worker
// request is short, and a pooled client would outlive it.
//
// The connection string is a Worker secret (DATABASE_URL), set with
// `cf workers secrets update DATABASE_URL`, and lives in the
// git-ignored .dev.vars locally. It is never in code or git.
//
// Returns null when the secret is not set, so the tools can say the
// database is not connected instead of inventing answers.
export function createSalesDb(env: Pick<Env, "DATABASE_URL">): SalesDb | null {
	const connectionString = env.DATABASE_URL;
	if (!connectionString) return null;
	return {
		async query(sql: string, params: unknown[]): Promise<Row[]> {
			const client = new pg.Client({ connectionString });
			// Without an error listener, a dropped connection becomes
			// an unhandled error that crashes the request.
			client.on("error", (error) => {
				console.error("Neon client error:", error.message);
			});
			await client.connect();
			try {
				const result = await client.query(sql, params);
				return result.rows as Row[];
			} finally {
				await client.end().catch(() => undefined);
			}
		},
	};
}

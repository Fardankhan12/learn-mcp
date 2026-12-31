import pg from "pg";
import type { Env } from "./env.ts";
import type { Row, SalesDb, Tx } from "./questions.ts";

// The business database: Neon Postgres, reached with node-postgres
// (pg) through Cloudflare Hyperdrive (step 06), which pools
// connections so many short Worker requests share a few open ones
// instead of exhausting Neon's connection limit. Until the
// Hyperdrive config exists, DATABASE_URL (a Worker secret) is the
// fallback route; locally it comes from the git-ignored .dev.vars.
// Neither value is ever in code or git.
//
// Row-level security (db/migrations/0005_rls.sql) reads the company
// from the app.tenant_id setting. forTenant is the ONE place that
// sets it: inside the tool call's own transaction, with
// set_config(..., true) so the setting dies with the transaction
// and a pooled connection can never carry one company's setting
// into the next request. Every business query runs inside
// forTenant; a query outside it sees no rows (fail closed), which
// is the safe direction for a bug to fail in.
//
// The company id comes only from the verified token (index.ts);
// no tool takes it as input.
export interface TenantContext {
	orgId: string;
	db: SalesDb;
}

/** Run fn in one transaction scoped to ctx's company. */
export function forTenant<T>(ctx: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
	return ctx.db.forTenant(ctx.orgId, fn);
}

// Returns null when neither Hyperdrive nor DATABASE_URL is set, so
// the tools can say the database is not connected instead of
// inventing answers.
export function createSalesDb(env: Pick<Env, "HYPERDRIVE" | "DATABASE_URL">): SalesDb | null {
	const connectionString = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
	if (!connectionString) {return null;}

	function newClient(): pg.Client {
		const client = new pg.Client({ connectionString });
		// Without an error listener, a dropped connection becomes an
		// unhandled error that crashes the request. Log no message
		// text: driver errors can carry host or row values, and rows
		// stay out of logs (step 06, lesson 19.10).
		client.on("error", () => {
			console.error("Sales database client error");
		});
		return client;
	}

	return {
		// Single query with no tenant set. Only for catalog reads
		// that carry no company rows (information_schema); every
		// business-table query goes through forTenant, where RLS
		// and the org_id filter both apply.
		async query(sql: string, params: unknown[]): Promise<Row[]> {
			const client = newClient();
			await client.connect();
			try {
				const result = await client.query(sql, params);
				return result.rows as Row[];
			} finally {
				await client.end().catch(() => undefined);
			}
		},

		async forTenant<T>(orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
			const client = newClient();
			await client.connect();
			try {
				await client.query("BEGIN");
				try {
					// Parameter, never string-built: the company id is
					// data, not SQL. `true` = local to this transaction.
					await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
					const tx: Tx = {
						async query(sql: string, params: unknown[]): Promise<Row[]> {
							const result = await client.query(sql, params);
							return result.rows as Row[];
						},
					};
					const value = await fn(tx);
					await client.query("COMMIT");
					return value;
				} catch (error) {
					await client.query("ROLLBACK").catch(() => undefined);
					throw error;
				}
			} finally {
				await client.end().catch(() => undefined);
			}
		},
	};
}

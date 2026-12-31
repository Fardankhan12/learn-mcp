import pg from "pg";
import type { Row, SalesDb, Tx } from "./questions.ts";
import type { TenantContext } from "./tenant.ts";

// The business database: Neon Postgres, reached with node-postgres
// (pg) through Hyperdrive (tenant-router.ts picks the binding for
// the tenant's tier; this file only knows how to run one tenant's
// work safely).
//
// Row-level security (db/migrations/0005_rls.sql, extended to
// company_settings by 0006_tenancy_settings.sql) reads the company
// from the app.tenant_id setting. forTenant is the ONE place that
// sets it: inside the tool call's own transaction, with
// set_config(..., true) so the setting dies with the transaction
// and a pooled Hyperdrive connection can never carry one company's
// setting into the next request. Every business query runs inside
// forTenant; a query outside it sees no rows (fail closed), which
// is the safe direction for a bug to fail in.
//
// The company id comes only from the tenant context, which comes
// only from the verified token (tenant.ts); no tool takes it as
// input. The router binds the context's orgId into createTenantDb,
// so tools pass ctx for the SQL org_id filter and can never point
// the transaction at a different company than the SQL.

/** Run fn in one transaction scoped to ctx's company. */
export function forTenant<T>(
	ctx: TenantContext,
	db: SalesDb,
	fn: (tx: Tx) => Promise<T>,
): Promise<T> {
	if (db.orgId !== ctx.orgId) {
		// Router/tool mismatch: refuse rather than run one company's
		// SQL inside another company's transaction.
		throw new Error("Tenant context does not match the routed database");
	}
	return db.forTenant(fn);
}

export function createTenantDb(connectionString: string, orgId: string): SalesDb {
	async function run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
		const client = new pg.Client({ connectionString });
		// Without an error listener, a dropped connection becomes an
		// unhandled error that crashes the request. Log no message
		// text: driver errors can carry host or row values, and rows
		// stay out of logs (step 06).
		client.on("error", () => {
			console.error("Sales database client error");
		});
		await client.connect();
		try {
			await client.query("BEGIN");
			try {
				// Parameter, never string-built: the company id is
				// data, not SQL. `true` = local to this transaction.
				await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
				const tx: Tx = {
					async query(sql: string, params: Array<unknown>): Promise<Array<Row>> {
						const result = await client.query(sql, params);
						return result.rows as Array<Row>;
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
	}

	return {
		orgId,
		query(sql: string, params: Array<unknown>): Promise<Array<Row>> {
			return run((tx) => tx.query(sql, params));
		},
		forTenant<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
			return run(fn);
		},
	};
}

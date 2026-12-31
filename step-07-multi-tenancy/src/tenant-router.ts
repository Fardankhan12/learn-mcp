// The tenant router: the one place that turns a resolved tenant into
// a database client. Tools receive a SalesDb and never know which
// tier they are using; the same SQL, the same migrations and the same
// row-level security run on both tiers.
//
//   shared tier    -> HYPERDRIVE_SHARED, one Neon database, RLS by
//                     app.tenant_id set per transaction (forTenant, db.ts)
//   dedicated tier -> the company's own Hyperdrive binding (name from
//                     the tenants registry, e.g. HYPERDRIVE_DEDICATED
//                     or HYPERDRIVE_DEDICATED_<COMPANY>), its own Neon
//                     database, same schema, RLS still on as a second
//                     wall inside that database.
//
// Fail closed: a dedicated company whose binding is not configured
// gets no database at all. It is never silently routed to the shared
// database, and the shared DATABASE_URL fallback (local, pre-
// Hyperdrive) is never used for a dedicated company.

import { createTenantDb } from "./db.ts";
import type { Env } from "./env.ts";
import type { SalesDb } from "./questions.ts";
import { SHARED_BINDING_NAME } from "./tenant.ts";
import type { ResolvedTenant } from "./tenant.ts";

export interface RoutedDb {
	db: SalesDb | null;
	bindingName: string;
	source: "hyperdrive" | "database_url_fallback" | "not_configured";
}

// Binding names come from our own registry, but validate anyway: a
// bad row must not turn into an arbitrary env lookup.
const BINDING_NAME = /^HYPERDRIVE_[A-Z0-9_]+$/;

function hyperdriveConnectionString(env: Env, bindingName: string): string | null {
	if (!BINDING_NAME.test(bindingName)) {
		return null;
	}
	const binding = env[bindingName] as Hyperdrive | undefined;
	const connectionString = binding?.connectionString;
	return typeof connectionString === "string" && connectionString ? connectionString : null;
}

export function routeTenantDb(env: Env, tenant: ResolvedTenant): RoutedDb {
	const { context, databaseBindingName } = tenant;
	const bindingName = context.tier === "shared" ? SHARED_BINDING_NAME : databaseBindingName;

	const hyperdrive = hyperdriveConnectionString(env, bindingName);
	if (hyperdrive) {
		return {
			db: createTenantDb(hyperdrive, context.orgId),
			bindingName,
			source: "hyperdrive",
		};
	}

	if (context.tier === "shared" && env.DATABASE_URL) {
		// Pre-Hyperdrive fallback for the shared tier only, so local
		// development and the step-07 branch keep working until the
		// Hyperdrive config exists. See TENANCY.md "Pending".
		return {
			db: createTenantDb(env.DATABASE_URL, context.orgId),
			bindingName,
			source: "database_url_fallback",
		};
	}

	return { db: null, bindingName, source: "not_configured" };
}

// The Worker's bindings, declared in cloudflare.config.ts.
export interface Env {
	DB: D1Database;
	BETTER_AUTH_URL: string;
	BETTER_AUTH_SECRET: string;
	// Cloudflare Hyperdrive in front of the Neon step-06 branch
	// (step 06). Optional in the type because the binding only
	// exists once the Hyperdrive config is created and its ID is
	// given to cloudflare.config.ts (HYPERDRIVE_ID); until then the
	// Worker falls back to DATABASE_URL, and with neither set the
	// sales tools say plainly that the database is not connected.
	// Hyperdrive must be created with query caching OFF: the cache
	// key is the SQL text, it cannot see app.tenant_id, so a cached
	// answer for one company could be handed to another.
	HYPERDRIVE?: Hyperdrive;
	// Neon connection string (Worker secret), the pre-Hyperdrive
	// fallback and the local-development route. Once Hyperdrive is
	// bound in production this secret should be deleted from the
	// Worker: the connector role's password then lives only inside
	// Hyperdrive, never in the Worker.
	DATABASE_URL?: string;
}

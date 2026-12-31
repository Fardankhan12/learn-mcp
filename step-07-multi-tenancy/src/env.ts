// The Worker's bindings, declared in cloudflare.config.ts.
export interface Env {
	/** D1, auth + tenancy registry only (learn-mcp-step-07-auth). */
	DB: D1Database;
	/** KV cache for per-company settings, keyed org:<orgId>:settings. */
	SETTINGS_CACHE: KVNamespace;
	BETTER_AUTH_URL: string;
	BETTER_AUTH_SECRET: string;
	/**
	 * Hyperdrive to the shared Neon database (shared tier, RLS).
	 * Optional in the type until the config is created (TENANCY.md,
	 * "Pending"): a deploy without it must still serve auth and say
	 * plainly that the sales database is not connected yet.
	 */
	HYPERDRIVE_SHARED?: Hyperdrive;
	/**
	 * Example dedicated-tier binding. Each enterprise company gets its
	 * own Hyperdrive config and binding name, recorded in the tenants
	 * registry; the router looks the name up on env, so adding a
	 * company is a config + registry change, not a code change.
	 */
	HYPERDRIVE_DEDICATED?: Hyperdrive;
	/**
	 * Local / pre-Hyperdrive fallback for the SHARED tier only (the
	 * step-07 Neon branch connection string, a Worker secret). The
	 * router never uses it for a dedicated company: falling back to
	 * the shared database would break the isolation that tier pays
	 * for. Removed once Hyperdrive is configured.
	 */
	DATABASE_URL?: string;
	/** Dedicated bindings are looked up by registry name. */
	[bindingName: string]: unknown;
}

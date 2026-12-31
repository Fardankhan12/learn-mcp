// The Worker's bindings, declared in cloudflare.config.ts.
export interface Env {
	NOTES: KVNamespace;
	DB: D1Database;
	BETTER_AUTH_URL: string;
	BETTER_AUTH_SECRET: string;
}

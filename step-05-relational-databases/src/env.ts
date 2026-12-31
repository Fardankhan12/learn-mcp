// The Worker's bindings, declared in cloudflare.config.ts.
export interface Env {
	DB: D1Database;
	BETTER_AUTH_URL: string;
	BETTER_AUTH_SECRET: string;
	// Neon connection string (Worker secret). Optional in the type
	// because a deploy without it must still serve auth and say
	// plainly that the sales database is not connected yet.
	DATABASE_URL?: string;
}

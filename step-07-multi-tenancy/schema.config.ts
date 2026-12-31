// Only for `npm run generate:schema`: Better Auth's CLI cannot open a
// D1 database, so it reads the same options against an empty in-memory
// SQLite database and writes the SQL migration for D1. Never deployed.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authOptions } from "./src/auth.ts";

export const auth = betterAuth(
	authOptions(
		{
			BETTER_AUTH_URL: "https://learn-mcp-step-07.khanfardan7792.workers.dev",
			BETTER_AUTH_SECRET: "schema-generation-only-not-a-real-secret",
		},
		new DatabaseSync(":memory:"),
	),
);

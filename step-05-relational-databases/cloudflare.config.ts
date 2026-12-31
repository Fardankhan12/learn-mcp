import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-31",
		// node-postgres (pg) needs Node APIs; Neon recommends pg with
		// Hyperdrive from Workers (Hyperdrive itself is step 06).
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		env: {
			// This step's own D1 database, for Better Auth data only.
			// Business data lives in Neon; the KV notes binding is gone.
			DB: bindings.d1({
				id: "e1aaf612-4dbc-4c48-8a61-220c92d7529c",
				name: "learn-mcp-step-05-auth",
			}),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-05.khanfardan7792.workers.dev"),
			// Values live outside the code: `cf workers secrets update
			// BETTER_AUTH_SECRET` / `DATABASE_URL` for the deployed
			// Worker, `.dev.vars` (git-ignored) locally. Only
			// `.dev.vars.example` is committed. DATABASE_URL is the
			// Neon connection string for the step-05 branch; until it
			// is set, the sales tools say so instead of inventing data.
			BETTER_AUTH_SECRET: bindings.secret(),
			DATABASE_URL: bindings.secret(),
		},
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
	},
});

import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-07",
		compatibilityDate: "2026-12-31",
		// node-postgres (pg) needs Node APIs; Neon recommends pg with
		// Hyperdrive from Workers.
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		env: {
			// This step's own D1 database (auth + tenancy registry
			// only; business data lives in Neon). No id yet: the
			// database is created at deploy time, never step 05's.
			DB: bindings.d1({
				name: "learn-mcp-step-07-auth",
				id: process.env.STEP07_D1_ID,
			}),
			// Per-company settings cache, keyed org:<orgId>:settings.
			// Namespace learn-mcp-step-07-settings; id assigned when
			// the namespace is created (TENANCY.md "Pending").
			SETTINGS_CACHE: bindings.kv({ id: process.env.STEP07_KV_ID }),
			...(process.env.HYPERDRIVE_SHARED_ID
				? { HYPERDRIVE_SHARED: bindings.hyperdrive({ id: process.env.HYPERDRIVE_SHARED_ID }) }
				: {}),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-07.khanfardan7792.workers.dev"),
			// Value lives outside the code: `cf workers secrets update
			// BETTER_AUTH_SECRET` for the deployed Worker, `.dev.vars`
			// (git-ignored) locally. Only `.dev.vars.example` is committed.
			BETTER_AUTH_SECRET: bindings.secret(),
			// Hyperdrive bindings are added here once the configs exist
			// (hyperdrive.json; query caching OFF, a cached answer could
			// cross companies). They are deliberately absent until then:
			// a placeholder id breaks local development, and the router
			// fails closed for dedicated companies without their binding.
			//   HYPERDRIVE_SHARED: bindings.hyperdrive({ id: "<shared id>" }),
			//   HYPERDRIVE_DEDICATED: bindings.hyperdrive({ id: "<dedicated id>" }),
			// Each further enterprise company adds one binding here and
			// one tenants-registry row naming it.
			// Local / pre-Hyperdrive fallback for the shared tier only
			// (tenant-router.ts). Removed once Hyperdrive is live.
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

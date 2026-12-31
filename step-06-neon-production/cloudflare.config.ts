import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 06 deploy wiring that needs values only the account owner
// can create, so they arrive through the environment at deploy
// time and are never committed:
//   HYPERDRIVE_ID                    id of the Hyperdrive config in
//                                    front of the Neon step-06
//                                    branch, created with query
//                                    caching OFF (the cache cannot
//                                    see app.tenant_id, so a cached
//                                    answer could cross companies)
//   HYPERDRIVE_LOCAL_CONNECTION_STRING
//                                    local-dev connection string for
//                                    that binding (contains the
//                                    connector password; keep it in
//                                    your shell or a git-ignored
//                                    file, never in this file)
//   STEP06_D1_ID                     id of this step's own D1 auth
//                                    database, learn-mcp-step-06-auth
// Until HYPERDRIVE_ID is set there is no HYPERDRIVE binding and
// the Worker falls back to the DATABASE_URL secret (src/db.ts).
const hyperdriveId = process.env.HYPERDRIVE_ID;
const d1Id = process.env.STEP06_D1_ID;

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-31",
		// node-postgres (pg) needs Node APIs; Neon recommends pg
		// with Hyperdrive from Workers.
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		env: {
			// This step's own D1 database, for Better Auth data only.
			// Business data lives in Neon. The id is filled in at
			// deploy time (STEP06_D1_ID) once the database exists;
			// step 05's database is never shared.
			DB: bindings.d1({
				...(d1Id ? { id: d1Id } : {}),
				name: "learn-mcp-step-06-auth",
			}),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.khanfardan7792.workers.dev"),
			// Values live outside the code: `cf workers secrets
			// update BETTER_AUTH_SECRET` for the deployed Worker,
			// `.dev.vars` (git-ignored) locally. Only
			// `.dev.vars.example` is committed.
			BETTER_AUTH_SECRET: bindings.secret(),
			// Fallback route to Neon until Hyperdrive is bound;
			// delete this secret from the Worker once it is.
			DATABASE_URL: bindings.secret(),
			...(hyperdriveId
				? {
						HYPERDRIVE: bindings.hyperdrive({
							id: hyperdriveId,
							dev: {
								connectionString: process.env.HYPERDRIVE_LOCAL_CONNECTION_STRING,
							},
						}),
					}
				: {}),
		},
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
	},
});

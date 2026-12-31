import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-31",
		entrypoint,
		env: {
			// This step's own KV namespace for notes (never step 03's).
			NOTES: bindings.kv({
				id: "49565cd913504e86bdbb4997b2272da8",
			}),
			// This step's own D1 database, for Better Auth data only.
			DB: bindings.d1({
				id: "cb102777-b652-43a3-8e58-04d884d91662",
				name: "learn-mcp-step-04-auth",
			}),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-04.khanfardan7792.workers.dev"),
			// Value lives outside the code: `cf workers secrets update
			// BETTER_AUTH_SECRET` for the deployed Worker, `.dev.vars`
			// (git-ignored) locally. Only `.dev.vars.example` is committed.
			BETTER_AUTH_SECRET: bindings.secret(),
		},
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
	},
});

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			// Tests must not inherit the developer's .dev.vars
			// DATABASE_URL: with it set, the sales tools try to reach
			// a real Neon branch instead of refusing honestly, and
			// the suite depends on whose machine it runs on. Empty
			// string = not configured (tenant-router.ts). Real SQL
			// is verified by npm run test:db against PGlite.
			miniflare: { bindings: { DATABASE_URL: "" } },
		}),
	],
	test: {
		// The auth flow hashes passwords and runs several OAuth hops
		// against local D1/KV; give it room on a slow machine.
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});

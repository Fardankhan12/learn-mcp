import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [cloudflareTest({ config: true })],
	test: {
		// The auth flow hashes passwords and runs several OAuth hops
		// against local D1/KV; give it room on a slow machine.
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
});

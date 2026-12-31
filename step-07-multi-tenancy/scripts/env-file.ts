// Shared by the db scripts: read a value from the environment, or
// from the git-ignored .dev.vars next to package.json. The Neon
// connection string reaches these scripts from that file, never
// from chat and never from git.
import { readFileSync } from "node:fs";

export function envValue(name: string): string | undefined {
	if (process.env[name]) {
		return process.env[name];
	}
	try {
		const text = readFileSync(new URL("../.dev.vars", import.meta.url), "utf8");
		for (const line of text.split("\n")) {
			const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
			if (match && match[1] === name) {
				return match[2].replaceAll(/^["']|["']$/g, "") || undefined;
			}
		}
	} catch {
		// No .dev.vars: the caller reports what is missing.
	}
	return undefined;
}

export function requireDatabaseUrl(): string {
	const url = envValue("DATABASE_URL");
	if (!url) {
		console.error(
			"DATABASE_URL is not set. Put the Neon connection string for the step-07 branch in .dev.vars (git-ignored), or export it in your terminal. It must never be pasted into chat or committed.",
		);
		process.exit(1);
	}
	return url;
}

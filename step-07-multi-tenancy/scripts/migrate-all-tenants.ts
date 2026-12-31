// Apply db/migrations/*.sql to EVERY tenant database: the shared
// database plus each dedicated enterprise database, so a schema
// change can never land on one tier and not the other.
// Run: npm run db:migrate:all
//
// Connection strings (owner/migration login, never the Worker's
// connector role) come from the git-ignored .dev.vars or the
// terminal environment, and are never printed:
//   DATABASE_URL            the shared database
//   TENANT_DATABASE_URLS    comma-separated dedicated databases,
//                           in the same order as their registry rows
import { envValue, requireDatabaseUrl } from "./env-file.ts";
import { applyMigrations } from "./migrate-lib.ts";

const targets: Array<{ label: string; url: string }> = [
	{ label: "shared", url: requireDatabaseUrl() },
];
const dedicated = (envValue("TENANT_DATABASE_URLS") ?? "")
	.split(",")
	.map((url) => url.trim())
	.filter(Boolean);
dedicated.forEach((url, index) => {
	targets.push({ label: `dedicated-${index + 1}`, url });
});

if (dedicated.length === 0) {
	console.log(
		"No TENANT_DATABASE_URLS set: migrating the shared database only. " +
			"Add each dedicated company's connection string before relying on this.",
	);
}

for (const target of targets) {
	await applyMigrations(target.url, target.label);
}
console.log(`Migrations applied to ${targets.length} tenant database(s).`);

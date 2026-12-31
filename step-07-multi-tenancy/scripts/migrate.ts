// Apply db/migrations/*.sql to the shared Neon database.
// Run: npm run db:migrate
// For every tenant database (shared + dedicated), use
// npm run db:migrate:all instead — tools are tier-agnostic only
// while every database carries the same schema.
import { requireDatabaseUrl } from "./env-file.ts";
import { applyMigrations } from "./migrate-lib.ts";

await applyMigrations(requireDatabaseUrl(), "shared");

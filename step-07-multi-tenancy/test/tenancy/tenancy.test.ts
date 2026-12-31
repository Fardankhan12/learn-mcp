// Step 07 cross-tenant suite (Workers side): act as company A and try
// every way across the line to company B — guessed ids, forged keys,
// a token naming a company the user does not belong to, access after
// removal, a demoted admin, settings cache confusion, and a dedicated
// company with no binding. Every attempt must fail.
//
// The database side (row-level security with the WHERE clause removed,
// shared vs dedicated databases) runs against real Postgres in
// scripts/verify-local.ts via `npm run test:db`, because PGlite needs
// Node, not the Workers runtime. Both run under `npm test`.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import {
	acceptInvitation,
	inviteMember,
	listMyCompanies,
	removeMember,
} from "../../src/company.ts";
import { getCompanySettings, updateCompanySettings } from "../../src/company-settings.ts";
import type { SettingsCache } from "../../src/company-settings.ts";
import type { Env } from "../../src/env.ts";
import type { Row, SalesDb } from "../../src/questions.ts";
import {
	assertEnvelopeMatches,
	makeEnvelope,
	parseEnvelope,
	resolveEnvelope,
	resolveTenant,
	tenantKey,
	tenantObjectName,
	TenantError,
} from "../../src/tenant.ts";
import type { TenantContext } from "../../src/tenant.ts";
import { routeTenantDb } from "../../src/tenant-router.ts";
import authMigration from "../../migrations/0001_auth.sql?raw";
import tenantsMigration from "../../migrations/0002_tenants.sql?raw";

// Two companies: A on the shared tier, B dedicated. Users: Aisha owns
// A, Bilal is a member of A, Zara owns B.
const ORG_A = "org-a-shared";
const ORG_B = "org-b-dedicated";
const AISHA = "user-aisha";
const BILAL = "user-bilal";
const ZARA = "user-zara";
const now = new Date().toISOString();

const ctxA: TenantContext = { orgId: ORG_A, userId: AISHA, role: "owner", tier: "shared" };
const ctxAMember: TenantContext = { orgId: ORG_A, userId: BILAL, role: "member", tier: "shared" };
const ctxB: TenantContext = { orgId: ORG_B, userId: ZARA, role: "owner", tier: "dedicated" };

beforeAll(async () => {
	await env.DB.exec(authMigration);
	await env.DB.exec(tenantsMigration);
	const insert = async (sql: string, ...binds: Array<string>) =>
		env.DB.prepare(sql)
			.bind(...binds)
			.run();
	for (const [id, name, email] of [
		[AISHA, "Aisha", "aisha@example.com"],
		[BILAL, "Bilal", "bilal@example.com"],
		[ZARA, "Zara", "zara@example.com"],
	]) {
		await insert(
			'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
			id,
			name,
			email,
			now,
			now,
		);
	}
	for (const [id, name] of [
		[ORG_A, "A Traders"],
		[ORG_B, "B Retail Group"],
	]) {
		await insert(
			'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
			id,
			name,
			id,
			now,
		);
	}
	for (const [orgId, userId, role] of [
		[ORG_A, AISHA, "owner"],
		[ORG_A, BILAL, "member"],
		[ORG_B, ZARA, "owner"],
	]) {
		await insert(
			'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			crypto.randomUUID(),
			orgId,
			userId,
			role,
			now,
		);
	}
	await insert(
		'INSERT INTO "tenants" ("orgId", "tier", "databaseBindingName", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?)',
		ORG_A,
		"shared",
		"HYPERDRIVE_SHARED",
		now,
		now,
	);
	await insert(
		'INSERT INTO "tenants" ("orgId", "tier", "databaseBindingName", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?)',
		ORG_B,
		"dedicated",
		"HYPERDRIVE_DEDICATED",
		now,
		now,
	);
});

describe("tenant helpers", () => {
	it("builds company-scoped KV keys and object names", () => {
		expect(tenantKey(ctxA, "settings")).toBe(`org:${ORG_A}:settings`);
		expect(tenantKey(ctxB, "settings")).toBe(`org:${ORG_B}:settings`);
		expect(tenantObjectName(ctxA)).toBe(`org:${ORG_A}:user:${AISHA}`);
		expect(tenantObjectName(ctxA, "org")).toBe(`org:${ORG_A}`);
	});

	it("refuses key parts that could forge another company's prefix", () => {
		expect(() => tenantKey(ctxA, `x:org:${ORG_B}:settings`)).toThrow(TenantError);
		expect(() => tenantKey(ctxA, "")).toThrow(TenantError);
		expect(() => tenantKey({ ...ctxA, orgId: "a:b" }, "settings")).toThrow(TenantError);
	});

	it("envelope round-trips and refuses a mismatched tenant", () => {
		const envelope = makeEnvelope(ctxA, "req-1");
		expect(parseEnvelope(JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
		expect(() => parseEnvelope({ orgId: ORG_A })).toThrow(TenantError);
		expect(() => parseEnvelope(null)).toThrow(TenantError);
		assertEnvelopeMatches(ctxA, envelope);
		expect(() => assertEnvelopeMatches(ctxB, envelope)).toThrow(/403 Forbidden/);
	});
});

describe("resolving the tenant context", () => {
	it("resolves shared and dedicated companies with tier and binding", async () => {
		const a = await resolveTenant(env.DB, { sub: AISHA, org_id: ORG_A });
		expect(a.context).toEqual({ orgId: ORG_A, userId: AISHA, role: "owner", tier: "shared" });
		expect(a.databaseBindingName).toBe("HYPERDRIVE_SHARED");
		const b = await resolveTenant(env.DB, { sub: ZARA, org_id: ORG_B });
		expect(b.context.tier).toBe("dedicated");
		expect(b.databaseBindingName).toBe("HYPERDRIVE_DEDICATED");
	});

	it("refuses a token naming a company the user does not belong to", async () => {
		// Aisha's token, edited to name company B: membership decides.
		await expect(resolveTenant(env.DB, { sub: AISHA, org_id: ORG_B })).rejects.toThrow(
			/403 Forbidden.*no longer a member/,
		);
		await expect(resolveTenant(env.DB, { sub: AISHA })).rejects.toThrow(/403 Forbidden/);
		await expect(resolveTenant(env.DB, {})).rejects.toThrow(/403 Forbidden/);
	});

	it("re-reads role every request: demotion applies on the next call", async () => {
		await env.DB.prepare(
			'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
		)
			.bind("admin", ORG_A, BILAL)
			.run();
		const promoted = await resolveTenant(env.DB, { sub: BILAL, org_id: ORG_A });
		expect(promoted.context.role).toBe("admin");
		await env.DB.prepare(
			'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
		)
			.bind("member", ORG_A, BILAL)
			.run();
		const demoted = await resolveTenant(env.DB, { sub: BILAL, org_id: ORG_A });
		expect(demoted.context.role).toBe("member");
		// And the demoted admin now gets a clear 403 from admin tools.
		await expect(
			inviteMember(env.DB, demoted.context, { email: "new@example.com" }),
		).rejects.toThrow(/403 Forbidden: only a company admin can invite members/);
	});

	it("envelope re-resolution refuses a since-removed user", async () => {
		const envelope = makeEnvelope(ctxAMember, "req-2");
		const resolved = await resolveEnvelope(env.DB, envelope);
		expect(resolved.context.orgId).toBe(ORG_A);
		await expect(
			resolveEnvelope(env.DB, { orgId: ORG_B, userId: BILAL, requestId: "req-3" }),
		).rejects.toThrow(/403 Forbidden/);
	});
});

describe("tenant router", () => {
	const fakeEnv = (extra: Record<string, unknown>): Env =>
		({ DB: env.DB, SETTINGS_CACHE: env.SETTINGS_CACHE, ...extra }) as Env;

	it("shared tier uses Hyperdrive, else the shared fallback", () => {
		const routed = routeTenantDb(
			fakeEnv({ HYPERDRIVE_SHARED: { connectionString: "postgres://shared" } }),
			{ context: ctxA, databaseBindingName: "HYPERDRIVE_SHARED" },
		);
		expect(routed.source).toBe("hyperdrive");
		expect(routed.db).not.toBeNull();

		const fallback = routeTenantDb(fakeEnv({ DATABASE_URL: "postgres://local" }), {
			context: ctxA,
			databaseBindingName: "HYPERDRIVE_SHARED",
		});
		expect(fallback.source).toBe("database_url_fallback");
	});

	it("dedicated tier never falls back to the shared database", () => {
		const routed = routeTenantDb(
			fakeEnv({
				DATABASE_URL: "postgres://shared-local",
				HYPERDRIVE_SHARED: { connectionString: "postgres://shared" },
			}),
			{ context: ctxB, databaseBindingName: "HYPERDRIVE_DEDICATED" },
		);
		expect(routed.db).toBeNull();
		expect(routed.source).toBe("not_configured");
		expect(routed.bindingName).toBe("HYPERDRIVE_DEDICATED");
	});

	it("dedicated tier uses its own binding; a forged binding name fails closed", () => {
		const routed = routeTenantDb(
			fakeEnv({ HYPERDRIVE_DEDICATED: { connectionString: "postgres://dedicated" } }),
			{ context: ctxB, databaseBindingName: "HYPERDRIVE_DEDICATED" },
		);
		expect(routed.source).toBe("hyperdrive");

		const forged = routeTenantDb(fakeEnv({ DATABASE_URL: "postgres://x" }), {
			context: ctxB,
			databaseBindingName: "DATABASE_URL",
		});
		expect(forged.db).toBeNull();
	});
});

describe("company settings isolation", () => {
	function fakeCache(): SettingsCache & { store: Map<string, string> } {
		const store = new Map<string, string>();
		return {
			store,
			get: async (key) => store.get(key) ?? null,
			put: async (key, value) => void store.set(key, value),
			delete: async (key) => void store.delete(key),
		};
	}
	// A fake Neon that honours the org_id filter, like RLS would.
	function fakeDb(orgId: string, rows: Map<string, Row>): SalesDb {
		const db: SalesDb = {
			orgId,
			async forTenant(fn) {
				return fn({ query: (sql, params) => db.query(sql, params) });
			},
			async query(sql, params) {
				const orgId = String(params[0]);
				if (sql.startsWith("INSERT")) {
					const row: Row = {
						currency: params[1],
						fiscal_year_start_month: params[2],
						sales_threshold: params[3],
					};
					rows.set(orgId, row);
					return [row];
				}
				const row = rows.get(String(params[0]));
				return row ? [row] : [];
			},
		};
		return db;
	}

	it("caches under org:<id>:settings and never serves another company's entry", async () => {
		const cache = fakeCache();
		const rows = new Map([
			[ORG_A, { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 5000 }],
			[ORG_B, { currency: "AED", fiscal_year_start_month: 1, sales_threshold: 9000 }],
		]);
		const db = fakeDb(ORG_A, rows);
		const a = await getCompanySettings(ctxA, db, cache, "HYPERDRIVE_SHARED");
		expect(a.settings.currency).toBe("PKR");
		expect([...cache.store.keys()]).toEqual([`org:${ORG_A}:settings`]);

		const b = await getCompanySettings(ctxB, fakeDb(ORG_B, rows), cache, "HYPERDRIVE_DEDICATED");
		expect(b.settings.currency).toBe("AED");

		// Poison A's cache slot with B's payload: the orgId inside the
		// value does not match, so it is ignored and refetched.
		cache.store.set(
			`org:${ORG_A}:settings`,
			JSON.stringify({ orgId: ORG_B, settings: b.settings }),
		);
		const aAgain = await getCompanySettings(ctxA, db, cache, "HYPERDRIVE_SHARED");
		expect(aAgain.settings.currency).toBe("PKR");
		expect(aAgain.source).toBe("database");
	});

	it("update is admin-only, clears the cache, and touches only its company", async () => {
		const cache = fakeCache();
		const rows = new Map<string, Row>([
			[ORG_B, { currency: "AED", fiscal_year_start_month: 1, sales_threshold: 9000 }],
		]);
		const db = fakeDb(ORG_A, rows);
		await expect(
			updateCompanySettings(ctxAMember, db, cache, "HYPERDRIVE_SHARED", { currency: "PKR" }),
		).rejects.toThrow(/403 Forbidden: only a company admin can change company settings/);

		await getCompanySettings(ctxA, db, cache, "HYPERDRIVE_SHARED");
		expect(cache.store.has(`org:${ORG_A}:settings`)).toBe(true);
		const updated = await updateCompanySettings(ctxA, db, cache, "HYPERDRIVE_SHARED", {
			currency: "PKR",
			fiscalYearStartMonth: 7,
		});
		expect(updated).toEqual({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 0 });
		expect(cache.store.has(`org:${ORG_A}:settings`)).toBe(false);
		expect(rows.get(ORG_B)?.currency).toBe("AED");
	});
});

describe("company life: list, invite, accept, remove", () => {
	it("list_my_companies shows only the caller's companies", async () => {
		const mine = await listMyCompanies(env.DB, ctxA);
		expect(mine).toEqual([{ name: "A Traders", role: "owner", tier: "shared", current: true }]);
		const hers = await listMyCompanies(env.DB, ctxB);
		expect(hers).toEqual([
			{ name: "B Retail Group", role: "owner", tier: "dedicated", current: true },
		]);
	});

	it("invite is admin-only and lands only in the inviter's company", async () => {
		await expect(inviteMember(env.DB, ctxAMember, { email: "guest@example.com" })).rejects.toThrow(
			/403 Forbidden/,
		);
		const invited = await inviteMember(env.DB, ctxA, { email: "Guest@Example.com" });
		expect(invited).toMatchObject({
			email: "guest@example.com",
			role: "member",
			status: "pending",
		});
		const again = await inviteMember(env.DB, ctxA, { email: "guest@example.com" });
		expect(again.alreadyPending).toBe(true);
		await expect(inviteMember(env.DB, ctxA, { email: "bilal@example.com" })).rejects.toThrow(
			/already a member/,
		);

		// The invitee accepts as themselves; a different signed-in user
		// with a different email cannot take the invitation.
		await expect(
			acceptInvitation(env.DB, {
				id: "user-intruder",
				email: "intruder@example.com",
				emailVerified: true,
			}),
		).rejects.toThrow(/no pending invitation/);
		await expect(
			acceptInvitation(env.DB, {
				id: "user-guest",
				email: "guest@example.com",
				emailVerified: false,
			}),
		).rejects.toThrow(/403 Forbidden.*not verified/);

		await env.DB.prepare(
			'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
		)
			.bind("user-guest", "Guest", "guest@example.com", now, now)
			.run();
		const accepted = await acceptInvitation(env.DB, {
			id: "user-guest",
			email: "guest@example.com",
			emailVerified: true,
		});
		expect(accepted).toEqual({ companyName: "A Traders", role: "member" });
		const resolved = await resolveTenant(env.DB, { sub: "user-guest", org_id: ORG_A });
		expect(resolved.context.role).toBe("member");
		// …and still cannot reach company B.
		await expect(resolveTenant(env.DB, { sub: "user-guest", org_id: ORG_B })).rejects.toThrow(
			/403 Forbidden/,
		);
	});

	it("remove is admin-only, protects the owner, and kills the next call", async () => {
		await expect(removeMember(env.DB, ctxAMember, { email: "guest@example.com" })).rejects.toThrow(
			/403 Forbidden/,
		);
		await expect(removeMember(env.DB, ctxA, { email: "aisha@example.com" })).rejects.toThrow(
			/403 Forbidden/,
		);
		await expect(removeMember(env.DB, ctxB, { email: "guest@example.com" })).rejects.toThrow(
			/not_a_member|No member of this company/,
		);

		const removed = await removeMember(env.DB, ctxA, { email: "guest@example.com" });
		expect(removed.role).toBe("member");
		// The guest's unexpired token now fails resolution immediately.
		await expect(resolveTenant(env.DB, { sub: "user-guest", org_id: ORG_A })).rejects.toThrow(
			/403 Forbidden.*no longer a member/,
		);
	});
});

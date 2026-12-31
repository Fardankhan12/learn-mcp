// Step 07 tenant module: the one place that turns a verified token
// into a tenant context, and the helpers every later step reuses for
// tenant-scoped names.
//
// Rules (TENANCY.md):
//   - The company comes only from the verified token's org_id claim,
//     chosen when the user connected. No tool, resource or prompt
//     accepts an org_id or user_id input, and there is no
//     switch-company tool: reconnecting is how a user changes company.
//   - Membership and role are re-read from D1 on every request, so a
//     removed member or a demoted admin loses access on the next call,
//     even though their token has not expired yet.
//   - The isolation tier and the Hyperdrive binding name come from the
//     tenants registry in D1 (the control plane), never from the
//     token and never from tool input. The registry lives in D1
//     because the router must know the tier before it can choose a
//     business database to ask.

export type TenantTier = "shared" | "dedicated";

export interface TenantContext {
	orgId: string;
	userId: string;
	role: string;
	tier: TenantTier;
}

/** A resolved tenant plus where its business data lives. Tools only
 * ever see the context; the binding name stays in the router. */
export interface ResolvedTenant {
	context: TenantContext;
	databaseBindingName: string;
}

export const SHARED_BINDING_NAME = "HYPERDRIVE_SHARED";

export class TenantError extends Error {
	readonly status: number;
	readonly code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export function forbidden(message: string): TenantError {
	return new TenantError(403, "forbidden", `403 Forbidden: ${message}`);
}

export function isAdmin(ctx: TenantContext): boolean {
	return ctx.role === "owner" || ctx.role === "admin";
}

export function requireAdmin(ctx: TenantContext, action: string): void {
	if (!isAdmin(ctx)) {
		throw forbidden(
			`only a company admin can ${action}. Your role in this company is "${ctx.role}". Ask an admin of your company.`,
		);
	}
}

interface TenantRow {
	tier: string;
	databaseBindingName: string;
}

/** Every company starts on the shared tier. Moving a company to a
 * dedicated database is an operations change to this row (plus its
 * own Hyperdrive config), never something a tool can do. */
export async function ensureTenantRow(db: D1Database, orgId: string): Promise<TenantRow> {
	const now = new Date().toISOString();
	await db
		.prepare(
			`INSERT INTO "tenants" ("orgId", "tier", "databaseBindingName", "createdAt", "updatedAt")
			 VALUES (?, 'shared', ?, ?, ?) ON CONFLICT ("orgId") DO NOTHING`,
		)
		.bind(orgId, SHARED_BINDING_NAME, now, now)
		.run();
	const row = await db
		.prepare('SELECT "tier", "databaseBindingName" FROM "tenants" WHERE "orgId" = ?')
		.bind(orgId)
		.first<TenantRow>();
	// The insert above guarantees the row; fall back to shared rather
	// than failing a request if a race ever proves otherwise.
	return row ?? { tier: "shared", databaseBindingName: SHARED_BINDING_NAME };
}

export interface TokenClaims {
	sub?: unknown;
	org_id?: unknown;
}

/**
 * Resolve the tenant context for one request from the verified token
 * claims, re-checking membership and role against D1 right now.
 * Throws TenantError(403) when the token names no company, or the
 * user is no longer a member of the company it names.
 */
export async function resolveTenant(db: D1Database, claims: TokenClaims): Promise<ResolvedTenant> {
	const userId = typeof claims.sub === "string" ? claims.sub : "";
	const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
	if (!userId || !orgId) {
		throw forbidden(
			"this token does not name a user and company. Reconnect the server and pick a company.",
		);
	}
	const member = await db
		.prepare('SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?')
		.bind(orgId, userId)
		.first<{ role: string }>();
	if (!member) {
		throw forbidden(
			"you are no longer a member of the company this connection was approved for. Reconnect and pick a company you belong to.",
		);
	}
	const tenant = await ensureTenantRow(db, orgId);
	const tier: TenantTier = tenant.tier === "dedicated" ? "dedicated" : "shared";
	return {
		context: { orgId, userId, role: member.role, tier },
		databaseBindingName: tier === "shared" ? SHARED_BINDING_NAME : tenant.databaseBindingName,
	};
}

// --- Tenant-scoped names -------------------------------------------------
// Every KV key, Durable Object name, cache entry and log field starts
// with the company, built here from the verified context. Parts are
// validated so a crafted part can never smuggle in a ":" and forge
// another company's prefix.

const SAFE_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function safePart(part: string, what: string): string {
	if (!SAFE_PART.test(part)) {
		throw new TenantError(
			400,
			"invalid_tenant_key_part",
			`Invalid ${what} for a tenant-scoped name: ${JSON.stringify(part)}`,
		);
	}
	return part;
}

/** tenantKey(ctx, "settings") -> "org:<orgId>:settings" */
export function tenantKey(ctx: TenantContext, ...parts: Array<string>): string {
	if (parts.length === 0) {
		throw new TenantError(400, "invalid_tenant_key_part", "tenantKey needs at least one part");
	}
	const org = safePart(ctx.orgId, "company id");
	return ["org", org, ...parts.map((part) => safePart(part, "key part"))].join(":");
}

/**
 * Durable Object name for per-user state (step 11 on):
 * "org:<orgId>:user:<userId>". Pass "org" for company-wide state:
 * "org:<orgId>". Built only from the verified context, never input.
 */
export function tenantObjectName(ctx: TenantContext, scope: "user" | "org" = "user"): string {
	const org = safePart(ctx.orgId, "company id");
	if (scope === "org") {
		return `org:${org}`;
	}
	return `org:${org}:user:${safePart(ctx.userId, "user id")}`;
}

// --- Tenant envelope ------------------------------------------------------
// Background work (queues step 12, Workflows 13, tasks 14, events 15)
// carries this envelope, and the handler re-resolves it against D1
// before touching data: the role captured when work was queued is
// never trusted at run time.

export interface TenantEnvelope {
	orgId: string;
	userId: string;
	requestId: string;
}

export function makeEnvelope(
	ctx: TenantContext,
	requestId: string = crypto.randomUUID(),
): TenantEnvelope {
	return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}

export function parseEnvelope(value: unknown): TenantEnvelope {
	if (typeof value !== "object" || value === null) {
		throw new TenantError(400, "invalid_envelope", "Tenant envelope is missing or not an object");
	}
	const record = value as Record<string, unknown>;
	const { orgId, userId, requestId } = record;
	if (
		typeof orgId !== "string" ||
		typeof userId !== "string" ||
		typeof requestId !== "string" ||
		!orgId ||
		!userId ||
		!requestId
	) {
		throw new TenantError(
			400,
			"invalid_envelope",
			"Tenant envelope must carry orgId, userId and requestId strings",
		);
	}
	return { orgId, userId, requestId };
}

/** Re-check an envelope at run time: current membership, role and tier
 * from D1. A user removed or demoted since the work was queued fails
 * here, before any consequential action. */
export async function resolveEnvelope(
	db: D1Database,
	envelope: TenantEnvelope,
): Promise<ResolvedTenant> {
	return resolveTenant(db, { sub: envelope.userId, org_id: envelope.orgId });
}

export function assertEnvelopeMatches(ctx: TenantContext, envelope: TenantEnvelope): void {
	if (envelope.orgId !== ctx.orgId || envelope.userId !== ctx.userId) {
		throw forbidden("this work belongs to a different company or user and was refused.");
	}
}

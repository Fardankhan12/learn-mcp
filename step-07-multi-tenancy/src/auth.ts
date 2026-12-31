import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import type { BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch.ts";
import type { Env } from "./env.ts";

// Stockroom Step 07: Better Auth is the OAuth authorization server for
// this MCP server, and D1 holds auth data (users, sessions, registered
// clients, consents, companies, memberships) plus the tenancy
// registry (which tier each company is on, tenant.ts). Business data
// lives in Neon Postgres, shared or dedicated per company.
//
// How a tool call knows who is calling:
//   1. No token on /mcp -> 401 with WWW-Authenticate pointing at the
//      protected-resource metadata (requireMcpAuth in index.ts).
//   2. The client (Claude, ChatGPT) discovers this auth server,
//      identifies itself (Client ID Metadata Document, or Dynamic
//      Client Registration for older clients), and sends the user
//      through /sign-in -> /select-organization -> /consent.
//   3. The company picked there is stored as the consent reference and
//      copied into the access token as the `org_id` claim. Tools read
//      the company from the verified token, never from an argument,
//      and re-check membership + role in D1 on every request.

export const SCOPES = [
	"openid",
	"profile",
	"email",
	"offline_access",
	"sales:read",
	// Step 06 write scope: create_order only. A read-only token gets
	// an insufficient_scope step-up challenge for it (index.ts).
	"sales:write",
	"members:read",
	// Step 07 company administration: settings, invite, remove. The
	// scope only lets the tool run; the caller's current admin role
	// in this company is checked again inside the tool (403).
	"company:write",
] as const;

// What a client gets by default at registration / first consent.
export const DEFAULT_SCOPES = [...SCOPES];

export function resourceUrl(env: Pick<Env, "BETTER_AUTH_URL">): string {
	return `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/mcp`;
}

interface MembershipRow {
	organizationId: string;
	role: string;
}

export async function membershipsOf(db: D1Database, userId: string): Promise<Array<MembershipRow>> {
	const { results } = await db
		.prepare(
			'SELECT "organizationId", "role" FROM "member" WHERE "userId" = ? ORDER BY "createdAt"',
		)
		.bind(userId)
		.all<MembershipRow>();
	return results;
}

// Every user belongs to a company. A first sign-in creates a personal
// company with the user as its owner (owner counts as admin here; the
// other roles are admin and member). Written with plain SQL because
// this runs inside Better Auth's user-create hook, before any session
// exists for the organization plugin's own API to act on.
export async function ensurePersonalCompany(
	db: D1Database,
	user: { id: string; name: string },
): Promise<string> {
	const existing = await membershipsOf(db, user.id);
	if (existing.length > 0) {
		return existing[0].organizationId;
	}
	const orgId = crypto.randomUUID();
	const now = new Date().toISOString();
	await db.batch([
		db
			.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
			.bind(orgId, `${user.name || "My"}'s company`, `personal-${user.id.slice(0, 12)}`, now),
		db
			.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			)
			.bind(crypto.randomUUID(), orgId, user.id, "owner", now),
		// New companies start on the shared tier (migrations/0002).
		db
			.prepare(
				`INSERT INTO "tenants" ("orgId", "tier", "databaseBindingName", "createdAt", "updatedAt")
				 VALUES (?, 'shared', 'HYPERDRIVE_SHARED', ?, ?)`,
			)
			.bind(orgId, now, now),
	]);
	return orgId;
}

export function authOptions(
	env: Pick<Env, "BETTER_AUTH_URL" | "BETTER_AUTH_SECRET">,
	database: BetterAuthOptions["database"],
	db?: D1Database,
) {
	// No return-type annotation: Better Auth infers the plugin API
	// (oauth2 endpoints, organization) from the literal plugin list.
	return {
		appName: "Stockroom Sales",
		baseURL: env.BETTER_AUTH_URL,
		secret: env.BETTER_AUTH_SECRET,
		database,
		trustedOrigins: [env.BETTER_AUTH_URL],
		emailAndPassword: { enabled: true },
		// The JWT plugin's /token route and set-auth-jwt header would
		// hand browser sessions JWTs signed with the access-token key.
		// Clients get tokens from /oauth2/token only.
		disabledPaths: ["/token"],
		rateLimit: { storage: "database" as const },
		databaseHooks: {
			user: {
				create: {
					after: async (user: { id: string; name: string }) => {
						if (db) {
							await ensurePersonalCompany(db, user);
						}
					},
				},
			},
			session: {
				create: {
					before: async (session: { userId: string } & Record<string, unknown>) => {
						if (!db) {
							return { data: session };
						}
						const memberships = await membershipsOf(db, session.userId);
						if (memberships.length === 0) {
							return { data: session };
						}
						return {
							data: {
								...session,
								activeOrganizationId: memberships[0].organizationId,
							},
						};
					},
				},
			},
		},
		plugins: [
			jwt({ disableSettingJwtHeader: true }),
			organization(),
			mcp({
				loginPage: "/sign-in",
				consentPage: "/consent",
				resource: resourceUrl(env),
				scopes: [...SCOPES],
				// CIMD is the preferred way for Claude/ChatGPT to identify
				// themselves; DCR stays only as the fallback the spec
				// still allows for older clients (e.g. MCP Inspector).
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				clientRegistrationDefaultApplicationType: "infer",
				clientRegistrationDefaultScopes: DEFAULT_SCOPES,
				// Registrable but not granted by default: step-up only.
				clientRegistrationAllowedScopes: [...SCOPES],
				postLogin: {
					page: "/select-organization",
					shouldRedirect: async ({ user, session, isContinuation }) => {
						if (!db) {
							return false;
						}
						await ensurePersonalCompany(db, user);
						const memberships = await membershipsOf(db, user.id);
						const active = session.activeOrganizationId as string | undefined;
						if (!memberships.some((m) => m.organizationId === active)) {
							return true;
						}
						// Ask again on a fresh authorization when the user
						// belongs to several companies; never loop on the
						// way back from the picker.
						return !isContinuation && memberships.length > 1;
					},
					consentReferenceId: ({ session }) => {
						const orgId = session.activeOrganizationId as string | undefined;
						if (!orgId) {
							throw new APIError("BAD_REQUEST", {
								message: "Pick a company before approving this connection.",
							});
						}
						return orgId;
					},
				},
				customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
			}),
			cimd({
				fetchClientMetadataResource,
				metadataProfile: "mcp-2026-07-28",
			}),
		],
	};
}

export function createAuth(env: Env) {
	// Better Auth takes the D1 binding as its database directly.
	// A fresh instance per request: bindings only exist inside fetch.
	return betterAuth(authOptions(env, env.DB, env.DB));
}

export type Auth = ReturnType<typeof createAuth>;

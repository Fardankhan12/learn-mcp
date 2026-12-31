import { requireMcpAuth } from "@better-auth/mcp";
import {
	oauthProviderAuthServerMetadata,
	oauthProviderOpenIdConfigMetadata,
	verifyOAuthQueryParams,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { createInsufficientScopeError } from "better-auth/oauth2";
import { createAuth, resourceUrl } from "./auth.ts";
import { acceptInvitation } from "./company.ts";
import type { Env } from "./env.ts";
import { acceptInvitationPage, consentPage, selectOrganizationPage, signInPage } from "./pages.ts";
import { createServer } from "./server.ts";
import { resolveTenant, TenantError } from "./tenant.ts";

// Stockroom Step 07: the multi-tenant sales server behind sign-in.
// Auth + tenancy registry in D1; business data in Neon Postgres,
// shared (RLS) or dedicated per company (tenant-router.ts).
//   /mcp        OAuth-protected MCP endpoint (401 + discovery when
//               unauthenticated, per-tenant tools when authenticated)
//   /api/auth/* Better Auth: sign-in, OAuth authorize/token, JWKS,
//               organization endpoints
//   /api/tenancy/accept-invitation  signed-in invitee accepts
//   /.well-known/* discovery metadata MCP clients look for
//   /sign-in, /select-organization, /consent, /accept-invitation

// Scope each tool needs. A token without it gets a 403
// insufficient_scope challenge so the client can step up (ask the
// user to approve the extra scope) instead of failing silently.
const TOOL_SCOPES: Record<string, string> = {
	describe_schema: "sales:read",
	answer_business_question: "sales:read",
	compare_designs: "sales:read",
	list_orders: "sales:read",
	get_sales_summary: "sales:read",
	create_order: "sales:write",
	list_company_members: "members:read",
	list_my_companies: "sales:read",
	get_company_settings: "sales:read",
	update_company_settings: "company:write",
	invite_member: "company:write",
	remove_member: "company:write",
};

async function requiredScopeFor(request: Request): Promise<string | null> {
	if (request.method !== "POST") {
		return null;
	}
	try {
		const body = (await request.clone().json()) as {
			method?: string;
			params?: { name?: string };
		};
		if (body.method === "tools/call" && body.params?.name) {
			return TOOL_SCOPES[body.params.name] ?? null;
		}
	} catch {
		// Not JSON: the MCP handler will reject it.
	}
	return null;
}

function forbidden(message: string): Response {
	return Response.json(
		{ jsonrpc: "2.0", id: null, error: { code: -32_003, message } },
		{ status: 403 },
	);
}

async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const auth = createAuth(env);
	const protectedHandler = requireMcpAuth(
		auth,
		async (req, claims) => {
			// One tenant context per request: company from the verified
			// token, membership + role + tier re-read from D1 right now,
			// so removal or demotion takes effect on the next call.
			let tenant;
			try {
				tenant = await resolveTenant(env.DB, claims);
			} catch (error) {
				if (error instanceof TenantError) {
					return forbidden(error.message);
				}
				throw error;
			}
			const scopes = new Set(typeof claims.scope === "string" ? claims.scope.split(" ") : []);
			const needed = await requiredScopeFor(req);
			if (needed && !scopes.has(needed)) {
				throw createInsufficientScopeError([needed]);
			}
			// A fresh server per request, closed over this tenant
			// context. (Step 03 kept one handler for list-changed
			// notifications; with per-tenant tools that would mix
			// callers, so clients simply list tools again.)
			const handler = createMcpHandler(() => createServer(env, tenant), {
				route: "/mcp",
			});
			return handler(req, env, ctx);
		},
		{
			resource: resourceUrl(env),
			challengeScopes: [
				"sales:read",
				"sales:write",
				"members:read",
				"company:write",
				"offline_access",
			],
		},
	);
	return protectedHandler(request);
}

async function handleConsent(request: Request, env: Env): Promise<Response> {
	const auth = createAuth(env);
	const params = new URL(request.url).searchParams;
	// Keep only the signed parameters; our own page parameters must not
	// break the signature check.
	const signed = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
	const query = new URLSearchParams([...params].filter(([key]) => signed.has(key))).toString();
	const { secret } = await auth.$context;
	if (!query || !(await verifyOAuthQueryParams(query, secret))) {
		return consentPage(null);
	}
	const verified = new URLSearchParams(query);
	const clientId = verified.get("client_id") ?? "";
	let clientName: string | undefined;
	try {
		const client = await auth.api.getOAuthClientPublic({
			query: { client_id: clientId },
			headers: request.headers,
		});
		clientName = client.client_name ?? undefined;
	} catch {
		// Not signed in or unknown client: the page still shows what it
		// can, and approving will fail safely at Better Auth.
	}
	return consentPage({
		clientId,
		clientName,
		redirectUri: verified.get("redirect_uri") ?? undefined,
		scopes: (verified.get("scope") ?? "").split(" ").filter(Boolean),
	});
}

// A signed-in invitee accepts their invitation. The invitation is
// matched by the session user's own verified email (company.ts), so
// nobody can accept someone else's invitation or choose a company.
async function handleAcceptInvitation(request: Request, env: Env): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method not allowed", { status: 405 });
	}
	const auth = createAuth(env);
	const session = await auth.api.getSession({ headers: request.headers });
	if (!session?.user) {
		return Response.json(
			{ message: "Sign in first, with the email address the invitation was sent to." },
			{ status: 401 },
		);
	}
	try {
		const result = await acceptInvitation(env.DB, {
			id: session.user.id,
			email: session.user.email,
			emailVerified: Boolean(session.user.emailVerified),
		});
		return Response.json({
			message: `You joined ${result.companyName} as ${result.role}. Reconnect the server in your AI app and pick that company.`,
			...result,
		});
	} catch (error) {
		if (error instanceof TenantError) {
			return Response.json({ message: error.message }, { status: error.status });
		}
		throw error;
	}
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		if (path === "/") {
			return Response.json({
				service: "stockroom-sales",
				mcp: "/mcp",
				auth: "OAuth 2.1 via Better Auth; connect /mcp from Claude or ChatGPT and sign in",
				tools: [
					"describe_schema",
					"answer_business_question",
					"compare_designs",
					"list_orders",
					"get_sales_summary",
					"create_order",
					"list_company_members",
					"list_my_companies",
					"get_company_settings",
					"update_company_settings",
					"invite_member",
					"remove_member",
				],
				tenancy:
					"Shared tier: one Neon database with row-level security. Enterprise tier: a dedicated Neon database per company. See TENANCY.md.",
				database:
					env.HYPERDRIVE_SHARED || env.DATABASE_URL
						? "Neon Postgres routed per tenant (Hyperdrive, or shared-tier DATABASE_URL fallback)"
						: "Neon Postgres not connected yet (Hyperdrive not configured); sales tools say so instead of inventing data",
			});
		}
		if (path === "/mcp") {
			return handleMcp(request, env, ctx);
		}
		if (path === "/sign-in") {
			return signInPage();
		}
		if (path === "/select-organization") {
			return selectOrganizationPage();
		}
		if (path === "/consent") {
			return handleConsent(request, env);
		}
		if (path === "/accept-invitation") {
			return acceptInvitationPage();
		}
		if (path === "/api/tenancy/accept-invitation") {
			return handleAcceptInvitation(request, env);
		}

		const auth = createAuth(env);
		if (path.startsWith("/api/auth/")) {
			return auth.handler(request);
		}
		// Discovery metadata. Protected-resource metadata is served by
		// the mcp() plugin through the auth handler; authorization-server
		// and OpenID metadata get their root well-known routes here.
		if (
			path === "/.well-known/oauth-protected-resource" ||
			path === "/.well-known/oauth-protected-resource/mcp"
		) {
			return auth.handler(request);
		}
		if (
			path === "/.well-known/oauth-authorization-server" ||
			path === "/.well-known/oauth-authorization-server/api/auth"
		) {
			return oauthProviderAuthServerMetadata(auth)(request);
		}
		if (
			path === "/.well-known/openid-configuration" ||
			path === "/api/auth/.well-known/openid-configuration"
		) {
			return oauthProviderOpenIdConfigMetadata(auth)(request);
		}
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;

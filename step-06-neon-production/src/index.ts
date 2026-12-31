import { requireMcpAuth } from "@better-auth/mcp";
import {
	oauthProviderAuthServerMetadata,
	oauthProviderOpenIdConfigMetadata,
	verifyOAuthQueryParams,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { createInsufficientScopeError } from "better-auth/oauth2";
import { createAuth, resourceUrl } from "./auth.ts";
import type { Env } from "./env.ts";
import { consentPage, selectOrganizationPage, signInPage } from "./pages.ts";
import { createServer, type Identity } from "./server.ts";

// Stockroom Step 06: the production sales server behind sign-in.
// Auth stays in D1 (step 04); business data is Neon Postgres
// through Hyperdrive, with row-level security per company
// (db.ts, questions.ts, orders.ts).
//   /mcp        OAuth-protected MCP endpoint (401 + discovery when
//               unauthenticated, per-user tools when authenticated)
//   /api/auth/* Better Auth: sign-in, OAuth authorize/token, JWKS,
//               organization endpoints
//   /.well-known/* discovery metadata MCP clients look for
//   /sign-in, /select-organization, /consent   pages for people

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
};

async function requiredScopeFor(request: Request): Promise<string | null> {
	if (request.method !== "POST") return null;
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
		{ jsonrpc: "2.0", id: null, error: { code: -32003, message } },
		{ status: 403 },
	);
}

async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const auth = createAuth(env);
	const protectedHandler = requireMcpAuth(
		auth,
		async (req, claims) => {
			const userId = typeof claims.sub === "string" ? claims.sub : "";
			// The company comes from the verified token (chosen when the
			// user connected), never from a tool argument.
			const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
			if (!userId || !orgId) {
				return forbidden(
					"This token does not name a user and company. Reconnect the server and pick a company.",
				);
			}
			// Membership and role are re-checked on every request, so
			// removal or demotion takes effect on the next call.
			const member = await env.DB.prepare(
				'SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
			)
				.bind(orgId, userId)
				.first<{ role: string }>();
			if (!member) {
				return forbidden(
					"You are no longer a member of the company this connection was approved for. Reconnect and pick a company you belong to.",
				);
			}
			const scopes = new Set(typeof claims.scope === "string" ? claims.scope.split(" ") : []);
			const needed = await requiredScopeFor(req);
			if (needed && !scopes.has(needed)) {
				throw createInsufficientScopeError([needed]);
			}
			const identity: Identity = { userId, orgId, role: member.role, scopes };
			// A fresh server per request, closed over this caller's
			// identity. (Step 03 kept one handler for list-changed
			// notifications; with per-user resources that would mix
			// callers, so clients simply list resources again.)
			const handler = createMcpHandler(() => createServer(env, identity), {
				route: "/mcp",
			});
			return handler(req, env, ctx);
		},
		{
			resource: resourceUrl(env),
			// First consent asks for the everyday sales scope only.
			challengeScopes: ["sales:read", "sales:write", "members:read", "offline_access"],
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
				],
				database: env.HYPERDRIVE
					? "Neon Postgres connected through Hyperdrive (connector role, row-level security)"
					: env.DATABASE_URL
						? "Neon Postgres connected (DATABASE_URL secret set; Hyperdrive not bound yet)"
						: "Neon Postgres not connected yet (no HYPERDRIVE binding, no DATABASE_URL secret); sales tools say so instead of inventing data",
			});
		}
		if (path === "/mcp") return handleMcp(request, env, ctx);
		if (path === "/sign-in") return signInPage();
		if (path === "/select-organization") return selectOrganizationPage();
		if (path === "/consent") return handleConsent(request, env);

		const auth = createAuth(env);
		if (path.startsWith("/api/auth/")) return auth.handler(request);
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

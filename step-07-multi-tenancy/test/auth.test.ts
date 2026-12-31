import { env, exports } from "cloudflare:workers";
import { beforeAll, expect, it } from "vite-plus/test";
import { createMetadataFetcher } from "../src/cimd-fetch.ts";
import migration from "../migrations/0001_auth.sql?raw";
import tenantsMigration from "../migrations/0002_tenants.sql?raw";

// End-to-end auth tests against the real Worker: sign up, register a
// client the way an older MCP client would (Dynamic Client
// Registration), run the authorize -> company -> consent -> token
// flow with PKCE, then call /mcp with the access token.

const BASE = "https://learn-mcp-step-07.khanfardan7792.workers.dev";
const REDIRECT = "http://127.0.0.1:9999/callback";
const run = Math.random().toString(36).slice(2, 8);

beforeAll(async () => {
	await env.DB.exec(migration);
	await env.DB.exec(tenantsMigration);
});

function call(path: string, init: RequestInit = {}): Promise<Response> {
	return exports.default.fetch(`${BASE}${path}`, {
		...init,
		headers: { origin: BASE, ...(init.headers ?? {}) },
		redirect: "manual",
	});
}

function cookieOf(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
}

async function signUp(name: string): Promise<{ cookie: string; email: string }> {
	const email = `${name.toLowerCase()}-${run}@example.com`;
	const response = await call("/api/auth/sign-up/email", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name, email, password: "test-password-123" }),
	});
	expect(response.status, await response.clone().text()).toBe(200);
	return { cookie: cookieOf(response), email };
}

async function registerClient(): Promise<string> {
	const response = await call("/api/auth/oauth2/register", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: "Step 07 test client",
			redirect_uris: [REDIRECT],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			application_type: "native",
			scope:
				"openid profile email offline_access sales:read sales:write members:read company:write",
		}),
	});
	expect(response.status, await response.clone().text()).toBeLessThan(300);
	const body = (await response.json()) as { client_id: string };
	return body.client_id;
}

function base64url(bytes: ArrayBuffer): string {
	return btoa(String.fromCharCode(...new Uint8Array(bytes)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");
}

// Runs the browser part of the flow the way the pages do: pick the
// company (when asked), approve consent (when asked), collect the code.
async function authorize(
	cookie: string,
	clientId: string,
	scope: string,
	pickOrgId?: string,
): Promise<string> {
	const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
	const challenge = base64url(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
	);
	const params = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope,
		state: "test-state",
		code_challenge: challenge,
		code_challenge_method: "S256",
		resource: `${BASE}/mcp`,
	});
	let response = await call(`/api/auth/oauth2/authorize?${params}`, {
		headers: { cookie },
	});
	for (let hop = 0; hop < 8; hop++) {
		// Better Auth answers some hops with { redirect, url } JSON
		// instead of a 302 when the request is not a browser navigation.
		let location = response.headers.get("location");
		if (!location && response.status === 200) {
			const body = (await response
				.clone()
				.json()
				.catch(() => ({}))) as {
				url?: string;
			};
			location = body.url ?? null;
		}
		expect(
			location,
			`hop ${hop} status ${response.status} body ${await response.clone().text()}`,
		).toBeTruthy();
		const url = new URL(location!, BASE);
		if (url.href.startsWith(REDIRECT)) {
			const code = url.searchParams.get("code");
			expect(code).toBeTruthy();
			const tokenResponse = await call("/api/auth/oauth2/token", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code: code!,
					redirect_uri: REDIRECT,
					client_id: clientId,
					code_verifier: verifier,
					resource: `${BASE}/mcp`,
				}),
			});
			expect(tokenResponse.status, await tokenResponse.clone().text()).toBe(200);
			const tokens = (await tokenResponse.json()) as { access_token: string };
			return tokens.access_token;
		}
		const oauthQuery = url.search.slice(1);
		if (url.pathname === "/select-organization") {
			const orgsResponse = await call("/api/auth/organization/list", {
				headers: { cookie },
			});
			const orgs = (await orgsResponse.json()) as Array<{ id: string }>;
			expect(orgs.length).toBeGreaterThan(0);
			const chosen = pickOrgId ?? orgs[0].id;
			const setActive = await call("/api/auth/organization/set-active", {
				method: "POST",
				headers: { "content-type": "application/json", cookie },
				body: JSON.stringify({ organizationId: chosen }),
			});
			expect(setActive.status, await setActive.clone().text()).toBe(200);
			response = await call("/api/auth/oauth2/continue", {
				method: "POST",
				headers: { "content-type": "application/json", cookie },
				body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
			});
		} else if (url.pathname === "/consent") {
			response = await call("/api/auth/oauth2/consent", {
				method: "POST",
				headers: { "content-type": "application/json", cookie },
				body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
			});
		} else {
			throw new Error(`Unexpected redirect to ${url.pathname}`);
		}
		const body = (await response
			.clone()
			.json()
			.catch(() => ({}))) as {
			url?: string;
		};
		expect(body.url, await response.clone().text()).toBeTruthy();
		// Continue the flow at the URL Better Auth hands back.
		const next = new URL(body.url!, BASE);
		if (
			next.href.startsWith(REDIRECT) ||
			next.pathname === "/consent" ||
			next.pathname === "/select-organization"
		) {
			response = new Response(null, {
				status: 302,
				headers: { location: next.href },
			});
		} else {
			response = await call(`${next.pathname}${next.search}`, {
				headers: { cookie },
			});
		}
	}
	throw new Error("Authorization flow did not finish");
}

async function mcp(
	token: string | null,
	method: string,
	params: Record<string, unknown>,
): Promise<Response> {
	return call("/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			host: new URL(BASE).host,
			...(token ? { authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
	});
}

async function tool(
	token: string,
	name: string,
	args: Record<string, unknown> = {},
): Promise<string> {
	const response = await mcp(token, "tools/call", { name, arguments: args });
	expect(response.status, await response.clone().text()).toBe(200);
	return response.text();
}

it("rejects unauthenticated /mcp with 401 and discovery info", async () => {
	const response = await mcp(null, "tools/list", {});
	expect(response.status).toBe(401);
	const challenge = response.headers.get("www-authenticate") ?? "";
	expect(challenge).toContain("resource_metadata");

	const prm = await call("/.well-known/oauth-protected-resource/mcp");
	expect(prm.status).toBe(200);
	const prmBody = await prm.text();
	expect(prmBody).toContain(`${BASE}/mcp`);
	expect(prmBody).toContain("authorization_servers");

	const as = await call("/.well-known/oauth-authorization-server");
	expect(as.status).toBe(200);
	const asBody = await as.text();
	expect(asBody).toContain("/oauth2/authorize");
	expect(asBody).toContain("registration_endpoint");
});

it("lists the sales tools and says plainly when Neon is not connected", async () => {
	const clientId = await registerClient();
	const alice = await signUp("Alice");
	const bob = await signUp("Bob");
	const scope = "openid profile email offline_access sales:read";
	const aliceToken = await authorize(alice.cookie, clientId, scope);
	const bobToken = await authorize(bob.cookie, clientId, scope);

	const listed = await mcp(aliceToken, "tools/list", {});
	expect(listed.status).toBe(200);
	const listedText = await listed.text();
	for (const name of [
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
	]) {
		expect(listedText).toContain(name);
	}
	expect(listedText).not.toContain("create_note");
	// Tenant isolation, at the schema level: no tool accepts a company
	// or user id as input. The company comes from the token only.
	for (const forbiddenInput of ['"org_id"', '"user_id"', '"orgId"', '"userId"', '"company_id"']) {
		expect(listedText).not.toContain(forbiddenInput);
	}
	// list_my_companies works without the sales database and marks the
	// connection's own company.
	const mine = await tool(aliceToken, "list_my_companies");
	expect(mine).toContain("Alice's company");
	expect(mine).toContain("this connection");
	expect(mine).not.toContain("Bob's company");

	// The test Worker has no Hyperdrive/DATABASE_URL, so every sales
	// tool must refuse honestly instead of inventing data. (The SQL
	// itself is verified against real Postgres by npm run test:db.)
	for (const token of [aliceToken, bobToken]) {
		expect(await tool(token, "describe_schema")).toContain("not connected yet");
		expect(
			await tool(token, "answer_business_question", { question: "monthly_revenue" }),
		).toContain("not connected yet");
		expect(await tool(token, "compare_designs", { comparison: "customer_cities" })).toContain(
			"not connected yet",
		);
		expect(await tool(token, "list_orders", {})).toContain("not connected yet");
		expect(await tool(token, "get_sales_summary", { group_by: "month" })).toContain(
			"not connected yet",
		);
	}
	// create_order needs sales:write: a read-only token steps up,
	// a write token reaches the tool and gets the honest refusal.
	const writeToken = await authorize(
		alice.cookie,
		clientId,
		"openid profile email offline_access sales:read sales:write",
	);
	expect(
		await tool(writeToken, "create_order", {
			customer_email: "ali@karachifoods.example",
			items: [{ product_name: "Basmati Rice 5kg", quantity: 1 }],
		}),
	).toContain("not connected yet");
	const denied = await mcp(aliceToken, "tools/call", {
		name: "create_order",
		arguments: {
			customer_email: "ali@karachifoods.example",
			items: [{ product_name: "Basmati Rice 5kg", quantity: 1 }],
		},
	});
	expect(denied.status).toBe(403);
	expect(denied.headers.get("www-authenticate") ?? "").toContain("insufficient_scope");
});

it("admin sees members, member gets 403, missing scope steps up", async () => {
	const clientId = await registerClient();
	const carol = await signUp("Carol");
	const dave = await signUp("Dave");

	// Put Dave in Carol's company as a plain member (as an invite would).
	const carolRow = await env.DB.prepare('SELECT "id" FROM "user" WHERE "email" = ?')
		.bind(carol.email)
		.first<{ id: string }>();
	const daveRow = await env.DB.prepare('SELECT "id" FROM "user" WHERE "email" = ?')
		.bind(dave.email)
		.first<{ id: string }>();
	const carolOrg = await env.DB.prepare('SELECT "organizationId" FROM "member" WHERE "userId" = ?')
		.bind(carolRow!.id)
		.first<{ organizationId: string }>();
	await env.DB.prepare(
		'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
	)
		.bind(
			crypto.randomUUID(),
			carolOrg!.organizationId,
			daveRow!.id,
			"member",
			new Date().toISOString(),
		)
		.run();

	const withMembers = "openid profile email offline_access sales:read members:read";
	// Carol is owner of her personal company: admin rights.
	const carolToken = await authorize(carol.cookie, clientId, withMembers);
	const members = await tool(carolToken, "list_company_members");
	expect(members).toContain(carol.email);
	expect(members).toContain(dave.email);

	// Dave connects picking Carol's company, where he is only a member.
	const daveToken = await authorize(dave.cookie, clientId, withMembers, carolOrg!.organizationId);
	const denied = await tool(daveToken, "list_company_members");
	expect(denied).toContain("403 Forbidden");

	// Without the members:read scope the server challenges for step-up
	// (403 + insufficient_scope) instead of running the tool.
	const daveBasic = await authorize(
		dave.cookie,
		clientId,
		"openid profile email offline_access sales:read",
		carolOrg!.organizationId,
	);
	const stepUp = await mcp(daveBasic, "tools/call", {
		name: "list_company_members",
		arguments: {},
	});
	expect(stepUp.status).toBe(403);
	expect(stepUp.headers.get("www-authenticate") ?? "").toContain("insufficient_scope");
});

it("CIMD fetcher refuses redirects but lets 304 through", async () => {
	for (const status of [301, 302, 303, 307, 308]) {
		const fetcher = createMetadataFetcher(
			async () =>
				new Response(null, {
					status,
					headers: { location: "https://elsewhere.example/client.json" },
				}),
		);
		await expect(fetcher("https://client.example/client.json")).rejects.toThrow(
			`Refusing redirect (${status})`,
		);
	}
	const notModified = createMetadataFetcher(async () => new Response(null, { status: 304 }));
	const response = await notModified("https://client.example/client.json", {
		headers: { "if-none-match": '"abc"' },
	});
	expect(response.status).toBe(304);

	const fetcher = createMetadataFetcher(async () => new Response("{}"));
	await expect(fetcher("http://client.example/client.json")).rejects.toThrow("non-HTTPS");
	await expect(fetcher("https://127.0.0.1/client.json")).rejects.toThrow("non-public");
	await expect(fetcher("https://localhost/client.json")).rejects.toThrow("non-public");
});

// The three pages a person sees while connecting an MCP client:
// /sign-in, /select-organization and /consent. Better Auth redirects
// here with the authorization request as a signed query; each page
// sends that query back untouched as `oauth_query` so the flow can
// resume. Plain HTML + fetch, no client bundle: these pages are small
// and must work in whatever browser the client opens.

function esc(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function page(title: string, body: string): Response {
	return new Response(
		`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Stockroom Sales</title>
<style>
	body { font-family: system-ui, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh; background: #0b0f0c; color: #e8f0e9; }
	main { width: min(92vw, 24rem); background: #121a13; border: 1px solid #27402c; border-radius: 1rem; padding: 1.5rem; }
	h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
	p { color: #a9bdaa; font-size: .92rem; line-height: 1.45; }
	label { display: block; font-size: .85rem; margin: .8rem 0 .3rem; }
	input { width: 100%; box-sizing: border-box; padding: .6rem; border-radius: .5rem; border: 1px solid #33523a; background: #0b0f0c; color: inherit; }
	button { width: 100%; margin-top: 1rem; padding: .65rem; border: 0; border-radius: .5rem; background: #1f9d55; color: #fff; font-weight: 600; cursor: pointer; }
	button.secondary { background: transparent; border: 1px solid #33523a; color: #e8f0e9; }
	button.org { text-align: left; background: #0b0f0c; border: 1px solid #33523a; color: #e8f0e9; }
	#msg { min-height: 1.2em; color: #ffb4a2; font-size: .9rem; }
	ul { color: #cfe3d2; font-size: .92rem; }
	code { color: #9fe8b4; word-break: break-all; }
</style>
</head>
<body><main>${body}</main></body>
</html>`,
		{ headers: { "content-type": "text/html; charset=utf-8" } },
	);
}

// Shared browser helper: POST JSON to Better Auth, carrying the signed
// authorization query, and follow its { redirect, url } answer.
const helper = `
const oauthQuery = location.search.slice(1);
async function post(path, body) {
	const res = await fetch(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(oauthQuery ? { ...body, oauth_query: oauthQuery } : body),
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(data.message || data.error || ("Request failed (" + res.status + ")"));
	if (data.redirect && data.url) { location.href = data.url; return null; }
	return data;
}
function showError(err) { document.getElementById("msg").textContent = err.message; }
`;

export function signInPage(): Response {
	return page(
		"Sign in",
		`<h1>Stockroom Sales</h1>
<p>Sign in to connect this sales server to your AI app. New here? Create an account — your personal company is made for you.</p>
<form id="form">
	<label id="name-label" hidden>Your name<input id="name" autocomplete="name"></label>
	<label>Email<input id="email" type="email" required autocomplete="email"></label>
	<label>Password<input id="password" type="password" required minlength="8" autocomplete="current-password"></label>
	<button id="submit" type="submit">Sign in</button>
	<button id="toggle" type="button" class="secondary">Create an account instead</button>
	<p id="msg" role="alert"></p>
</form>
<script>
${helper}
let creating = false;
document.getElementById("toggle").onclick = () => {
	creating = !creating;
	document.getElementById("name-label").hidden = !creating;
	document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
	document.getElementById("toggle").textContent = creating ? "Sign in instead" : "Create an account instead";
};
document.getElementById("form").onsubmit = async (event) => {
	event.preventDefault();
	try {
		const email = document.getElementById("email").value;
		const password = document.getElementById("password").value;
		const data = creating
			? await post("/api/auth/sign-up/email", { name: document.getElementById("name").value || email, email, password })
			: await post("/api/auth/sign-in/email", { email, password });
		if (data) document.getElementById("msg").textContent = "Signed in. You can close this tab, or reconnect the server in your AI app.";
	} catch (err) { showError(err); }
};
</script>`,
	);
}

export function selectOrganizationPage(): Response {
	return page(
		"Pick your company",
		`<h1>Which company?</h1>
<p>This connection will only see sales data for the company you pick here. To switch company later, reconnect the server.</p>
<div id="orgs"><p>Loading your companies…</p></div>
<p id="msg" role="alert"></p>
<script>
${helper}
async function pick(organizationId) {
	try {
		await post("/api/auth/organization/set-active", { organizationId });
		const data = await post("/api/auth/oauth2/continue", { postLogin: true });
		if (data) document.getElementById("msg").textContent = "Company selected. You can close this tab.";
	} catch (err) { showError(err); }
}
(async () => {
	try {
		const res = await fetch("/api/auth/organization/list");
		if (!res.ok) throw new Error("Please sign in first.");
		const orgs = await res.json();
		const box = document.getElementById("orgs");
		box.innerHTML = "";
		if (orgs.length === 1) { await pick(orgs[0].id); return; }
		for (const org of orgs) {
			const button = document.createElement("button");
			button.className = "org";
			button.textContent = org.name;
			button.onclick = () => pick(org.id);
			box.appendChild(button);
		}
	} catch (err) { showError(err); }
})();
</script>`,
	);
}

export interface ConsentInfo {
	clientId: string;
	clientName?: string;
	redirectUri?: string;
	scopes: Array<string>;
}

const SCOPE_TEXT: Record<string, string> = {
	openid: "Confirm who you are",
	profile: "See your name",
	email: "See your email address",
	offline_access: "Stay connected without asking again",
	"sales:read": "Read your company's sales data (read-only)",
	"members:read": "See your company's member list (admins only)",
	"company:write": "Administer your company: settings, invitations, members (admins only)",
};

export function consentPage(info: ConsentInfo | null): Response {
	if (!info) {
		return page(
			"Connection request expired",
			`<h1>This connection request is no longer valid</h1>
<p>Go back to your AI app and connect the server again.</p>`,
		);
	}
	let clientHost = "";
	try {
		clientHost = new URL(info.clientId).host;
	} catch {
		clientHost = "";
	}
	let redirectHost = info.redirectUri ?? "";
	try {
		redirectHost = new URL(info.redirectUri ?? "").host || redirectHost;
	} catch {
		// Private-use scheme (native app): show the whole URI.
	}
	const scopeItems = info.scopes
		.map((scope) => `<li>${esc(SCOPE_TEXT[scope] ?? scope)} (<code>${esc(scope)}</code>)</li>`)
		.join("");
	return page(
		"Approve connection",
		`<h1>Approve this connection?</h1>
<p>${info.clientName ? `An app calling itself <strong>${esc(info.clientName)}</strong>` : "An app"}${clientHost ? ` from <code>${esc(clientHost)}</code>` : ""} wants to connect to your Stockroom sales data${redirectHost ? ` and will send you back to <code>${esc(redirectHost)}</code>` : ""}. Only approve if you started this from that app.</p>
<p>It is asking to:</p>
<ul>${scopeItems}</ul>
<button id="approve" type="button">Approve</button>
<button id="deny" type="button" class="secondary">Deny</button>
<p id="msg" role="alert"></p>
<script>
${helper}
document.getElementById("approve").onclick = async () => {
	try { await post("/api/auth/oauth2/consent", { accept: true }); } catch (err) { showError(err); }
};
document.getElementById("deny").onclick = async () => {
	try { await post("/api/auth/oauth2/consent", { accept: false }); } catch (err) { showError(err); }
};
</script>`,
	);
}

// Step 07: a signed-in invitee accepts the invitation sent to their
// own email. No company is named here or in the request: the server
// matches the invitation by the session user's verified email.
export function acceptInvitationPage(): Response {
	return page(
		"Accept invitation",
		`<h1>Join a company</h1>
<p>Sign in first with the exact email address the invitation was sent to, then accept it here. No email is sent by this server, so the company admin must have told you themselves.</p>
<p><a href="/sign-in" style="color:#9fe8b4">Sign in</a></p>
<button id="accept" type="button">Accept my invitation</button>
<p id="msg" role="alert"></p>
<script>
document.getElementById("accept").onclick = async () => {
	try {
		const res = await fetch("/api/tenancy/accept-invitation", { method: "POST" });
		const data = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(data.message || ("Request failed (" + res.status + ")"));
		document.getElementById("msg").textContent = data.message;
	} catch (err) { document.getElementById("msg").textContent = err.message; }
};
</script>`,
	);
}

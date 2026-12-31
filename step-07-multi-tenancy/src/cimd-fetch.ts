// Transport for Client ID Metadata Documents (and discovery-owned
// resources such as a client's jwks_uri), injected into cimd().
//
// The Node transport Better Auth ships pins the DNS answer it checked.
// Workers gives us no socket-level control, so we cannot pin; what we
// can do here is refuse anything that is not a plain public HTTPS URL
// and refuse every redirect, so a metadata document can never bounce
// this Worker to a second address. Cloudflare's own fetch layer also
// refuses to fetch private/internal addresses. The remaining gap (a
// public hostname whose DNS answer changes between check and connect)
// is a platform limit, noted in NOTES.md.
//
// 304 Not Modified is not a redirect: the CIMD plugin revalidates a
// cached document with If-None-Match and needs the 304 back.

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isPrivateHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		host.endsWith(".home.arpa")
	) {
		return true;
	}
	// Any IP literal is refused outright: real MCP clients publish
	// their metadata document on a named HTTPS host.
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) {
		return true;
	}
	return false;
}

export function createMetadataFetcher(
	fetchImpl: typeof fetch = fetch,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
	return async (input, init) => {
		const url = new URL(
			typeof input === "string" || input instanceof URL ? input.toString() : input.url,
		);
		if (url.protocol !== "https:") {
			throw new Error(`Refusing non-HTTPS metadata URL: ${url.protocol}`);
		}
		if (url.username || url.password) {
			throw new Error("Refusing metadata URL with credentials");
		}
		if (isPrivateHost(url.hostname)) {
			throw new Error(`Refusing non-public metadata host: ${url.hostname}`);
		}
		const response = await fetchImpl(url, {
			...init,
			redirect: "manual",
			signal: init?.signal ?? AbortSignal.timeout(10_000),
		});
		if (REDIRECT_STATUSES.has(response.status)) {
			throw new Error(`Refusing redirect (${response.status}) from metadata URL ${url.hostname}`);
		}
		// 304 passes through untouched for cache revalidation.
		return response;
	};
}

export const fetchClientMetadataResource = createMetadataFetcher();

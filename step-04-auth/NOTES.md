Live MCP URL: https://learn-mcp-step-04.khanfardan7792.workers.dev/mcp

# Step 04 — Authorization with Better Auth and D1

The step 03 notes server, now behind sign-in. Only signed-in users
can call it, every tool call knows who is calling, every user belongs
to a company with a role, and each user sees only their own notes.

## How the server knows who is calling

1. A client calls `/mcp` with no token. It gets **401** with a
   `WWW-Authenticate` header pointing at
   `/.well-known/oauth-protected-resource/mcp`, which names the
   authorization server (`/api/auth`) and the resource the token must
   be bound to. The 401 challenge advertises
   `notes:read notes:write members:read offline_access` — every
   scope in the protected-resource metadata. (Fix 2027-01-01:
   ChatGPT requested `members:read` at connect time while dynamic
   registration defaults omitted it, so reconnect failed with
   "Requested scopes are not allowed for connector". Registration
   defaults now grant the full scope set; consent still shows the
   user exactly what is granted. Existing connectors registered
   before the fix must be deleted and re-added.)
2. The client discovers the authorization server from
   `/.well-known/oauth-authorization-server`, identifies itself —
   **Client ID Metadata Document** first (ChatGPT uses
   `https://chatgpt.com/oauth/client.json`; Claude likewise), with
   **Dynamic Client Registration** kept only as the fallback the spec
   still allows for older clients — and sends the user through three
   pages this Worker serves: `/sign-in` (email + password, or create
   an account), `/select-organization` (pick the company this
   connection is for), `/consent` (approve the scopes, showing the
   client's claimed name, its host when the client_id is a URL, and
   the redirect host).
3. The company picked is stored as the consent reference and copied
   into the access token as the **`org_id`** claim
   (`customAccessTokenClaims`). Tools read the company from the
   verified token, never from a tool argument — no tool takes a
   company or user id as input.
4. On **every** `/mcp` request the server verifies the token
   (signature, issuer, audience, expiry via `requireMcpAuth`), then
   re-checks membership and role in the D1 `member` table, so removal
   or demotion takes effect on the next call.

## What I built

- **Better Auth 1.7.32** (`better-auth`, `@better-auth/mcp`,
  `@better-auth/cimd`, `@better-auth/oauth-provider` — `mcp()` is the
  OAuth server, no separate `oauthProvider()`), with `jwt()`
  (its `/token` route disabled and `set-auth-jwt` header off, so
  browser sessions never get JWTs signed with the access-token key)
  and the **organization plugin** for companies and roles.
- **D1** `learn-mcp-step-04-auth` holds only auth data. Schema
  generated with `npx auth generate` (the `auth` package) against an
  in-memory SQLite stand-in (`schema.config.ts`, because the CLI
  cannot open D1), committed as `migrations/0001_auth.sql`, applied
  with `cf d1 migrations apply <id> --local` first, then remote.
- **Personal company on first sign-in**: a `databaseHooks.user.create`
  hook inserts the organization + an `owner` membership (owner counts
  as admin; the other roles are `admin` and `member`), and a session
  hook sets it active. `postLogin.shouldRedirect` re-checks on every
  authorization and asks again when the user belongs to several
  companies.
- **Per-user notes in KV** (`learn-mcp-step-04-notes`, this step's own
  namespace): every key is
  `org:<orgId>:user:<userId>:note:<noteId>`, listing reads only that
  prefix, and get/delete build the key from the caller's own prefix —
  another user's note id simply does not exist under it. Resources
  (`note://{id}`) and the `summarize_notes` prompt are scoped the
  same way.
- **`list_company_members`** (admin-only): a member gets a clear
  `403 Forbidden` tool error naming who can help, not a
  re-authorization challenge — no consent can change a role.
- **Scopes per tool**: `notes:read`, `notes:write`, `members:read`.
  First consent asks only for the notes scopes; `members:read` is
  registrable but not default, and a token without a tool's scope
  gets a 403 `insufficient_scope` challenge (step-up) via
  `createInsufficientScopeError`.
- **CIMD fetcher** (`src/cimd-fetch.ts`): Workers cannot pin DNS the
  way Better Auth's Node transport does, so this transport refuses
  non-HTTPS URLs, credentials, IP-literal and private/local hosts,
  and every redirect (301/302/303/307/308), while letting
  **304 Not Modified** through for cache revalidation. Cloudflare's
  fetch layer also refuses private addresses; the remaining
  DNS-rebinding gap is a platform limit, stated here honestly.
- **Secrets**: `BETTER_AUTH_SECRET` is a Worker secret
  (`cf workers secrets update BETTER_AUTH_SECRET --worker
  learn-mcp-step-04 --type secret_text`; the first deploy used
  `cf deploy --secrets-file` because the Worker did not exist yet).
  Locally it lives in git-ignored `.dev.vars`; only
  `.dev.vars.example` is committed. No secret is in the code or repo.
- Zod alias in `vite.config.ts` (`zod/v4` → `zod`) so the bundle
  carries one copy of Zod.

## Security review (instruction 8)

- Token validation: signature/issuer/audience/expiry by
  `requireMcpAuth`; audience is this server's `/mcp` URL, so a token
  minted for another server is refused. Opaque tokens are rejected.
- Redirect URIs: exact match (Better Auth), PKCE S256 required,
  signed authorization query through sign-in/company/consent pages —
  tampering fails signature verification.
- Consent page treats client name/logo/URIs as self-claimed: shows
  the client_id host and redirect host, no logo image, no verified
  mark.
- CORS: no credentialed CORS anywhere; discovery metadata is public,
  `WWW-Authenticate` is exposed for browser clients.
- Rate limiting stored in D1; DCR is open (anyone can register a
  client) but default scopes are the smallest useful set and a
  registered client still needs a signed-in user + consent.
- Known limits: CIMD DNS pinning (above); email/password only (no
  email verification or password reset mail yet); SSO plugin not
  added — see below.

## SSO and Enterprise-Managed Authorization (optional, not built)

Not built in this step. SSO (`@better-auth/sso`, OIDC/SAML) would let
a client company's staff sign in with their company account at the
`/sign-in` step; it proves who they are, and this server would still
decide company, role and scopes exactly as now. Enterprise-Managed
Authorization differs: the company's identity provider authorizes the
server once for all staff and issues an ID-JAG that our auth server
would verify (signature against the IdP's published keys, issuer,
audience, expiry), map its subject/email to a user and company, then
issue our own token — no per-person consent click. Better Auth
support for accepting ID-JAGs was not verified as built-in, so it is
recorded here as future work rather than half-built.

## How to run, test and deploy

```bash
npm ci
cp .dev.vars.example .dev.vars   # put a fresh secret in it
npm run typecheck                # cf workers types && tsc
npm test                         # Vitest with Cloudflare's plugin
npx cf d1 migrations apply <d1-id> --local   # then without --local
npx cf deploy                    # deploys Worker learn-mcp-step-04
```

Tests (4/4 pass, typecheck pass) run the real flow against local
D1/KV: unauthenticated `/mcp` returns 401 + `resource_metadata` and
discovery documents answer; two signed-up users register a client
(DCR), authorize with PKCE through company-pick + consent, and one
cannot list/read/delete the other's note by tool or resource; an
owner lists company members, a plain member of the same company gets
`403 Forbidden`, and a token without `members:read` gets the 403
`insufficient_scope` step-up challenge; the CIMD fetcher refuses
301/302/303/307/308 and non-public hosts but passes 304.

## Evidence

- Live, unauthenticated: `POST /mcp` → `401` with
  `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-04.khanfardan7792.workers.dev/.well-known/oauth-protected-resource/mcp", scope="notes:read notes:write"`.
- Live discovery: protected-resource metadata names resource
  `…/mcp` and authorization server `…/api/auth`; authorization-server
  metadata advertises `client_id_metadata_document_supported: true`
  and a `registration_endpoint`.
- Live CIMD: an authorize request with
  `client_id=https://chatgpt.com/oauth/client.json` was accepted
  (metadata fetched and validated by the deployed Worker) and
  redirected to `/sign-in` with the signed query.
- Live full flow with a throwaway test account (deleted afterwards,
  with its company and note): sign-up → personal company created →
  DCR client → authorize → company pick → consent → token →
  `tools/list` (incl. `list_company_members`), `create_note`
  (Karachi Foods), `list_notes`, `list_company_members` (owner) all
  returned 200 with the expected data.
- Signed-in evidence 2027-01-01 (phone): `claude.jpg` — Claude
  created Karachi Foods order note b9b07e8a, listed notes and company
  members (owner). `chatgpt.jpg` — after the scope fix and
  re-adding the connector, ChatGPT listed the same note and member.

## Defence

<!-- TODO (Fardan, in your own voice): link to the up-to-five-minute
     defence recording — it works, one tool end to end, one
     tenant-isolation decision, one change you made. -->

## Reflection

<!-- TODO (Fardan, in your own words — three lines):
     - What I learned:
     - What was hard and how I got past it:
     - What I will learn next on my own: -->

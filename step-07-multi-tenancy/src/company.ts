// Company life, inside the tenant context: list my companies, invite
// a member, remove a member, accept an invitation.
//
// Better Auth's organization endpoints expect a signed-in browser
// session, not the connector's OAuth token, so the MCP tools write
// through the same D1 tables the plugin uses ("member", "invitation")
// inside the tenant context, checking the caller's current admin role
// themselves (tenant.ts re-read it for this request). The invitee
// accepts on a signed-in page of this server. The server sends no
// email: an invitation can only be accepted by a signed-in user whose
// verified email matches it, and the admin must tell the invitee
// themselves. That limit is written down in TENANCY.md.
//
// No function here takes a company id from the caller: the company is
// always ctx.orgId. People are named by email, never by user id.

import { ensureTenantRow, forbidden, isAdmin, requireAdmin, TenantError } from "./tenant.ts";
import type { TenantContext, TenantTier } from "./tenant.ts";

export interface MyCompany {
	name: string;
	role: string;
	tier: TenantTier;
	current: boolean;
}

/** The companies the caller belongs to — and only those. Working in
 * another one means reconnecting and picking it there; no tool can
 * change which company a token speaks for. */
export async function listMyCompanies(
	db: D1Database,
	ctx: TenantContext,
): Promise<Array<MyCompany>> {
	const { results } = await db
		.prepare(
			`SELECT "organization"."id" AS orgId, "organization"."name" AS name,
			        "member"."role" AS role, "tenants"."tier" AS tier
			 FROM "member"
			 JOIN "organization" ON "organization"."id" = "member"."organizationId"
			 LEFT JOIN "tenants" ON "tenants"."orgId" = "member"."organizationId"
			 WHERE "member"."userId" = ?
			 ORDER BY "member"."createdAt"`,
		)
		.bind(ctx.userId)
		.all<{ orgId: string; name: string; role: string; tier: string | null }>();
	return results.map((row) => ({
		name: row.name,
		role: row.role,
		tier: row.tier === "dedicated" ? "dedicated" : "shared",
		current: row.orgId === ctx.orgId,
	}));
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(email: string): string {
	const normalized = email.trim().toLowerCase();
	if (!EMAIL.test(normalized) || normalized.length > 200) {
		throw new TenantError(
			400,
			"invalid_email",
			`That does not look like an email address: ${email}`,
		);
	}
	return normalized;
}

export interface InviteResult {
	email: string;
	role: string;
	status: "pending";
	expiresAt: string;
	alreadyPending: boolean;
}

export async function inviteMember(
	db: D1Database,
	ctx: TenantContext,
	input: { email: string; role?: "member" | "admin" },
): Promise<InviteResult> {
	requireAdmin(ctx, "invite members");
	const email = normalizeEmail(input.email);
	const role = input.role ?? "member";

	const existingMember = await db
		.prepare(
			`SELECT "member"."role" AS role FROM "member"
			 JOIN "user" ON "user"."id" = "member"."userId"
			 WHERE "member"."organizationId" = ? AND lower("user"."email") = ?`,
		)
		.bind(ctx.orgId, email)
		.first<{ role: string }>();
	if (existingMember) {
		throw new TenantError(
			409,
			"already_member",
			`${email} is already a member of this company (role: ${existingMember.role}).`,
		);
	}

	const pending = await db
		.prepare(
			`SELECT "role", "expiresAt" FROM "invitation"
			 WHERE "organizationId" = ? AND lower("email") = ? AND "status" = 'pending'
			   AND "expiresAt" > ?`,
		)
		.bind(ctx.orgId, email, new Date().toISOString())
		.first<{ role: string | null; expiresAt: string }>();
	if (pending) {
		return {
			email,
			role: pending.role ?? "member",
			status: "pending",
			expiresAt: pending.expiresAt,
			alreadyPending: true,
		};
	}

	const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	await db
		.prepare(
			`INSERT INTO "invitation"
			   ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId")
			 VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
		)
		.bind(
			crypto.randomUUID(),
			ctx.orgId,
			email,
			role,
			expiresAt,
			new Date().toISOString(),
			ctx.userId,
		)
		.run();
	await ensureTenantRow(db, ctx.orgId);
	return { email, role, status: "pending", expiresAt, alreadyPending: false };
}

export interface RemoveResult {
	email: string;
	role: string;
}

/**
 * Remove a member by email. Guards: admins only; nobody removes
 * themselves (that is leaving, a different flow); the owner can never
 * be removed; only the owner can remove another admin. Membership is
 * re-checked on every request, so the removed person's existing token
 * fails on its next call; their OAuth tokens for this company are
 * also revoked here so a refresh cannot mint a new one.
 */
export async function removeMember(
	db: D1Database,
	ctx: TenantContext,
	input: { email: string },
): Promise<RemoveResult> {
	requireAdmin(ctx, "remove members");
	const email = normalizeEmail(input.email);

	const target = await db
		.prepare(
			`SELECT "member"."id" AS memberId, "member"."userId" AS userId,
			        "member"."role" AS role, "user"."email" AS email
			 FROM "member"
			 JOIN "user" ON "user"."id" = "member"."userId"
			 WHERE "member"."organizationId" = ? AND lower("user"."email") = ?`,
		)
		.bind(ctx.orgId, email)
		.first<{ memberId: string; userId: string; role: string; email: string }>();
	if (!target) {
		throw new TenantError(
			404,
			"not_a_member",
			`No member of this company has the email ${email}. Nothing was removed.`,
		);
	}
	if (target.userId === ctx.userId) {
		throw forbidden("you cannot remove yourself with this tool.");
	}
	if (target.role === "owner") {
		throw forbidden("the company owner cannot be removed.");
	}
	if (target.role === "admin" && ctx.role !== "owner") {
		throw forbidden("only the company owner can remove another admin.");
	}

	await db.batch([
		db.prepare('DELETE FROM "member" WHERE "id" = ?').bind(target.memberId),
		// Revoke this company's tokens for the removed user. referenceId
		// is the company the consent (and so the token) speaks for.
		db
			.prepare('DELETE FROM "oauthAccessToken" WHERE "userId" = ? AND "referenceId" = ?')
			.bind(target.userId, ctx.orgId),
		db
			.prepare('DELETE FROM "oauthRefreshToken" WHERE "userId" = ? AND "referenceId" = ?')
			.bind(target.userId, ctx.orgId),
	]);
	return { email: target.email, role: target.role };
}

export interface AcceptResult {
	companyName: string;
	role: string;
}

/**
 * Accept a pending invitation as the signed-in user. The invitation
 * is found by the signed-in user's own verified email — the caller
 * never names a company — so an invitation can only ever land its
 * intended person in its intended company.
 */
export async function acceptInvitation(
	db: D1Database,
	user: { id: string; email: string; emailVerified: boolean },
): Promise<AcceptResult> {
	if (!user.emailVerified) {
		throw forbidden(
			"your email address is not verified yet, so an invitation cannot be matched to you safely.",
		);
	}
	const email = normalizeEmail(user.email);
	const invitation = await db
		.prepare(
			`SELECT "invitation"."id" AS id, "invitation"."organizationId" AS organizationId,
			        "invitation"."role" AS role, "organization"."name" AS companyName
			 FROM "invitation"
			 JOIN "organization" ON "organization"."id" = "invitation"."organizationId"
			 WHERE lower("invitation"."email") = ? AND "invitation"."status" = 'pending'
			   AND "invitation"."expiresAt" > ?
			 ORDER BY "invitation"."createdAt" DESC LIMIT 1`,
		)
		.bind(email, new Date().toISOString())
		.first<{ id: string; organizationId: string; role: string | null; companyName: string }>();
	if (!invitation) {
		throw new TenantError(
			404,
			"no_pending_invitation",
			`There is no pending invitation for ${email}. Ask the company admin to invite this exact email address.`,
		);
	}
	const role = invitation.role === "admin" ? "admin" : "member";
	const already = await db
		.prepare('SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?')
		.bind(invitation.organizationId, user.id)
		.first<{ id: string }>();
	const now = new Date().toISOString();
	const statements = [
		db
			.prepare('UPDATE "invitation" SET "status" = \'accepted\' WHERE "id" = ?')
			.bind(invitation.id),
	];
	if (!already) {
		statements.push(
			db
				.prepare(
					'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
				)
				.bind(crypto.randomUUID(), invitation.organizationId, user.id, role, now),
		);
	}
	await db.batch(statements);
	await ensureTenantRow(db, invitation.organizationId);
	return { companyName: invitation.companyName, role };
}

export { isAdmin };

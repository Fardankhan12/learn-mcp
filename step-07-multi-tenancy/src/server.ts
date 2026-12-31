import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { inviteMember, listMyCompanies, removeMember } from "./company.ts";
import { forTenant } from "./db.ts";
import {
	createOrder,
	getSalesSummary,
	listOrders,
	NotFoundError,
	ValidationError,
} from "./orders.ts";
import { getCompanySettings, updateCompanySettings } from "./company-settings.ts";
import type { Env } from "./env.ts";
import {
	COMPARE_NAMES,
	COMPARES,
	QUESTION_NAMES,
	QUESTIONS,
	SCHEMA_COLUMNS_SQL,
	SCHEMA_COUNTS_SQL,
} from "./questions.ts";
import type { CompareName, QuestionName, Row, SalesDb } from "./questions.ts";

import { TenantError } from "./tenant.ts";
import type { ResolvedTenant, TenantContext } from "./tenant.ts";
import { routeTenantDb } from "./tenant-router.ts";

// Stockroom Step 07: sales tools over Neon Postgres (including the
// step-06 orders tools), plus company tools, all inside one tenant
// context per request. The company comes from the verified token
// (tenant.ts re-checks membership and role in D1 on every request);
// no tool takes a company or user id, and no tool accepts SQL. The
// tenant router has already chosen the shared or dedicated
// database: tools below are tier-agnostic and cannot tell which
// one they are using. Every business query runs inside forTenant
// (db.ts), so row-level security and the org_id filter in the SQL
// both scope it to the tenant context's company.

export type Identity = TenantContext;

const rowSchema = z.record(z.string(), z.unknown());

function rowsText(title: string, rows: Array<Row>): string {
	if (rows.length === 0) {
		return `${title}: no rows.`;
	}
	return `${title} (${rows.length} row${rows.length === 1 ? "" : "s"}):\n${rows
		.map((row) => JSON.stringify(row))
		.join("\n")}`;
}

function notConnected(bindingName: string) {
	return {
		isError: true,
		content: [
			{
				type: "text" as const,
				text: `The sales database is not connected yet for your company: the Hyperdrive binding ${bindingName} is not configured on this Worker, so there is no real data to answer from. Configure Hyperdrive (hyperdrive.json, query caching off), apply db/migrations to every tenant database with \`npm run db:migrate:all\`, seed this company with \`npm run db:seed\`, then ask again.`,
			},
		],
		structuredContent: { error: "database_not_connected", rows: [], count: 0 },
	};
}

/** TenantError -> a clear, recoverable tool error (403 for members
 * calling admin tools, 404/409 for invite/remove mismatches). */
function tenantToolError(error: unknown, extra: Record<string, unknown> = {}) {
	if (error instanceof TenantError) {
		return {
			isError: true,
			content: [{ type: "text" as const, text: error.message }],
			structuredContent: { error: error.code, status: error.status, ...extra },
		};
	}
	throw error;
}

function queryFailed(error: unknown) {
	// Recoverable, named errors from orders.ts (not found,
	// validation) are written for the model and safe to show.
	// Anything else is a database failure: report it plainly
	// without the driver message, which can carry row values, and
	// keep rows out of the log too (step 06).
	if (error instanceof NotFoundError || error instanceof ValidationError) {
		return {
			isError: true,
			content: [{ type: "text" as const, text: error.message }],
			structuredContent: { error: error.code, rows: [], count: 0 },
		};
	}
	console.error("Sales query failed");
	return {
		isError: true,
		content: [
			{
				type: "text" as const,
				text: "The sales database query failed. This usually means the migrations have not been applied to this company's Neon database yet (npm run db:migrate:all) or the branch is unreachable. No answer was invented; try again, and tell the user if it keeps failing.",
			},
		],
		structuredContent: { error: "query_failed", rows: [], count: 0 },
	};
}

export function createServer(
	env: Env,
	tenant: ResolvedTenant,
	// Injectable for tests; in production the router picks shared vs
	// dedicated from the tenant context and registry binding name.
	routed: { db: SalesDb | null; bindingName: string } = routeTenantDb(env, tenant),
): McpServer {
	const ctx = tenant.context;
	const salesDb = routed.db;
	const server = new McpServer({ name: "stockroom-sales", version: "1.0.0" });

	server.registerTool(
		"describe_schema",
		{
			description:
				"Describe the sales database design: the normalized tables (customers, categories, products, orders, order_items), their columns, how they relate, and how many rows your company has in each. Use this when the user asks how the data is organized, what tables exist, or why the design looks the way it does, before answering business questions.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				columns: z.array(rowSchema),
				counts: z.array(rowSchema),
				error: z.string().optional(),
				rows: z.array(rowSchema).optional(),
				count: z.number().optional(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async () => {
			if (!salesDb) {
				return notConnected(routed.bindingName);
			}
			try {
				const columns = await salesDb.query(SCHEMA_COLUMNS_SQL, []);
				const counts = await forTenant(ctx, salesDb, (tx) =>
					tx.query(SCHEMA_COUNTS_SQL, [ctx.orgId]),
				);
				const design = [
					"Design (3NF, every row owned by org_id, the company):",
					"- categories(org_id, category_id, name): one row per category.",
					"- products(org_id, product_id, category_id -> categories, name, catalog_price): the price now.",
					"- customers(org_id, customer_id, name, email, city): each fact once.",
					"- orders(org_id, order_id, customer_id -> customers, order_date).",
					"- order_items(org_id, order_id -> orders, line_no, product_id -> products, quantity, unit_price): unit_price is the price charged on that sale, kept on purpose.",
					"- company_settings(org_id, currency, fiscal_year_start_month, sales_threshold): per-company settings (step 07).",
					"- staging.flat_sales: the original messy spreadsheet, kept so compare_designs can show its anomalies.",
					"Every primary and foreign key includes org_id, so a row can never point at another company's row.",
				].join("\n");
				return {
					content: [
						{
							type: "text" as const,
							text: `${design}\n\n${rowsText("Rows for your company", counts)}\n\n${rowsText("Columns (from information_schema)", columns)}`,
						},
					],
					structuredContent: { columns, counts },
				};
			} catch (error) {
				return queryFailed(error);
			}
		},
	);

	server.registerTool(
		"answer_business_question",
		{
			description: `Answer one named business question about your company's sales from the Neon database. Use this for questions like who bought the most, monthly revenue, top products, or revenue by city. Pick the closest question name; never invent SQL. Questions: ${QUESTION_NAMES.map(
				(name) => `${name} (${QUESTIONS[name].answers})`,
			).join("; ")}.`,
			inputSchema: z.object({
				question: z
					.enum(QUESTION_NAMES as [QuestionName, ...Array<QuestionName>])
					.describe("Which named question to answer"),
				year: z
					.number()
					.int()
					.min(2000)
					.max(2100)
					.optional()
					.describe("Only for monthly_revenue and average_order_value: one calendar year"),
				limit: z
					.number()
					.int()
					.min(1)
					.max(50)
					.optional()
					.describe("Only for ranked questions (top/slowest/best/repeat): how many rows"),
				customer_email: z
					.string()
					.trim()
					.email()
					.max(200)
					.optional()
					.describe("Only for customer_history: the customer's email address"),
			}),
			outputSchema: z.object({
				question: z.string().optional(),
				rows: z.array(rowSchema),
				count: z.number(),
				error: z.string().optional(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ question, year, limit, customer_email }) => {
			if (!salesDb) {
				return notConnected(routed.bindingName);
			}
			if (question === "customer_history" && !customer_email) {
				return {
					isError: true,
					content: [
						{
							type: "text" as const,
							text: "customer_history needs customer_email. Ask the user which customer, or use best_customers first to see the customers and their emails.",
						},
					],
					structuredContent: { error: "missing_customer_email", rows: [], count: 0 },
				};
			}
			const def = QUESTIONS[question];
			try {
				const rows = await forTenant(ctx, salesDb, (tx) =>
					tx.query(def.sql, def.params(ctx.orgId, { year, limit, customer_email })),
				);
				const empty =
					rows.length === 0
						? `No rows for your company for ${question}. If this company was just created, its sales data may not be seeded yet (npm run db:seed copies the demo year into a company); a month or customer with no orders also legitimately returns zero.`
						: rowsText(`${question} — ${def.answers}`, rows);
				return {
					content: [{ type: "text" as const, text: empty }],
					structuredContent: { question, rows, count: rows.length },
				};
			} catch (error) {
				return queryFailed(error);
			}
		},
	);

	server.registerTool(
		"compare_designs",
		{
			description: `Run the same question against the old flat spreadsheet table (staging.flat_sales) and the normalized tables, and show the anomalies the flat design causes. Use this when the user asks why normalization matters, why a customer had two cities, or what was wrong with the spreadsheet. Comparisons: ${COMPARE_NAMES.map(
				(name) => `${name} (${COMPARES[name].answers})`,
			).join("; ")}.`,
			inputSchema: z.object({
				comparison: z
					.enum(COMPARE_NAMES as [CompareName, ...Array<CompareName>])
					.describe("Which flat-vs-normalized comparison to run"),
			}),
			outputSchema: z.object({
				comparison: z.string().optional(),
				flat: z.array(rowSchema).optional(),
				normalized: z.array(rowSchema).optional(),
				lesson: z.string().optional(),
				rows: z.array(rowSchema).optional(),
				count: z.number().optional(),
				error: z.string().optional(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ comparison }) => {
			if (!salesDb) {
				return notConnected(routed.bindingName);
			}
			const def = COMPARES[comparison];
			try {
				const { flat, normalized } = await forTenant(ctx, salesDb, async (tx) => ({
					flat: await tx.query(def.flatSql, [ctx.orgId]),
					normalized: await tx.query(def.normalizedSql, [ctx.orgId]),
				}));
				return {
					content: [
						{
							type: "text" as const,
							text: [
								`${comparison} — ${def.answers}`,
								rowsText("Flat spreadsheet (staging.flat_sales)", flat),
								rowsText("Normalized tables", normalized),
								`Why: ${def.lesson}`,
							].join("\n\n"),
						},
					],
					structuredContent: { comparison, flat, normalized, lesson: def.lesson },
				};
			} catch (error) {
				return queryFailed(error);
			}
		},
	);

	// --- Step 06 orders tools, on the step-07 tenant context ------
	// list_orders / get_sales_summary need sales:read, create_order
	// sales:write (index.ts challenges for step-up). The company is
	// ctx, from the verified token; no input names a company.

	const dateString = z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date as YYYY-MM-DD")
		.refine((value) => !Number.isNaN(Date.parse(value)), "That is not a real date");

	server.registerTool(
		"list_orders",
		{
			description:
				"List your company's orders, newest first, one page at a time. Filter by date range (date_from/date_to), customer_email and/or product_name (orders containing that product). Returns at most 50 orders per page (default 20); when next_cursor is not null there are more orders, so call again with cursor set to next_cursor and the same filters to get the next page. Use this to page through orders; use get_sales_summary for totals instead of adding up pages.",
			inputSchema: z.object({
				date_from: dateString.optional().describe("Only orders on or after this date (YYYY-MM-DD)"),
				date_to: dateString.optional().describe("Only orders on or before this date (YYYY-MM-DD)"),
				customer_email: z
					.string()
					.trim()
					.email()
					.max(200)
					.optional()
					.describe("Only this customer's orders"),
				product_name: z
					.string()
					.trim()
					.min(1)
					.max(200)
					.optional()
					.describe("Only orders containing this product (exact name, any case)"),
				limit: z
					.number()
					.int()
					.min(1)
					.max(50)
					.optional()
					.describe("Orders per page, default 20, maximum 50"),
				cursor: z
					.string()
					.min(1)
					.max(500)
					.optional()
					.describe("next_cursor from the previous page, unchanged"),
			}),
			outputSchema: z.object({
				orders: z.array(rowSchema),
				count: z.number(),
				next_cursor: z.string().nullable().optional(),
				error: z.string().optional(),
				rows: z.array(rowSchema).optional(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async (args) => {
			if (!salesDb) {
				return notConnected(routed.bindingName);
			}
			try {
				const { orders, next_cursor } = await forTenant(ctx, salesDb, (tx) =>
					listOrders(tx, ctx, args),
				);
				const more = next_cursor
					? "\nMore orders follow: call list_orders again with cursor set to next_cursor and the same filters."
					: "\nThat is the last page for these filters.";
				return {
					content: [
						{
							type: "text" as const,
							text:
								orders.length === 0
									? "No orders match those filters for your company."
									: `${rowsText("Orders (newest first)", orders)}${more}`,
						},
					],
					structuredContent: { orders, count: orders.length, next_cursor },
				};
			} catch (error) {
				return queryFailed(error);
			}
		},
	);

	server.registerTool(
		"get_sales_summary",
		{
			description:
				"Sales totals for your company grouped by month, product or customer, computed by the database. Use this for revenue questions (monthly revenue, best products, best customers) instead of paging through orders and adding them up. Optionally limit to a date range; product and customer groups return the top rows by revenue (default 20, maximum 50).",
			inputSchema: z.object({
				group_by: z.enum(["month", "product", "customer"]).describe("How to group the totals"),
				date_from: dateString.optional().describe("Only orders on or after this date (YYYY-MM-DD)"),
				date_to: dateString.optional().describe("Only orders on or before this date (YYYY-MM-DD)"),
				limit: z
					.number()
					.int()
					.min(1)
					.max(50)
					.optional()
					.describe("Rows to return, default 20, maximum 50"),
			}),
			outputSchema: z.object({
				group_by: z.string().optional(),
				rows: z.array(rowSchema),
				count: z.number(),
				error: z.string().optional(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async (args) => {
			if (!salesDb) {
				return notConnected(routed.bindingName);
			}
			try {
				const rows = await forTenant(ctx, salesDb, (tx) => getSalesSummary(tx, ctx, args));
				return {
					content: [
						{
							type: "text" as const,
							text:
								rows.length === 0
									? `No sales for your company in that range (grouped by ${args.group_by}).`
									: rowsText(`Sales summary by ${args.group_by}`, rows),
						},
					],
					structuredContent: { group_by: args.group_by, rows, count: rows.length },
				};
			} catch (error) {
				return queryFailed(error);
			}
		},
	);

	server.registerTool(
		"create_order",
		{
			description:
				"Record a new order for one of your company's customers. Give the customer's email and the items (product name and quantity); the price charged is copied from the product catalog at order time, so never supply a price. The order and all its lines are saved together in one transaction: if any customer or product is not found in your company, nothing is saved and the error says what to fix. order_date defaults to today. Confirm the customer, items and quantities with the user before calling, because this writes real sales data.",
			inputSchema: z.object({
				customer_email: z
					.string()
					.trim()
					.email()
					.max(200)
					.describe("The customer's email address in your company"),
				order_date: dateString.optional().describe("Order date as YYYY-MM-DD; defaults to today"),
				items: z
					.array(
						z.object({
							product_name: z
								.string()
								.trim()
								.min(1)
								.max(200)
								.describe("Exact product name in your catalog, any case"),
							quantity: z.number().int().min(1).max(10000).describe("How many units"),
						}),
					)
					.min(1)
					.max(50)
					.describe("The order lines; the same product twice is merged into one line"),
			}),
			outputSchema: z.object({
				order: rowSchema.optional(),
				error: z.string().optional(),
				rows: z.array(rowSchema).optional(),
				count: z.number().optional(),
			}),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async (args) => {
			if (!salesDb) {
				return notConnected(routed.bindingName);
			}
			try {
				const order = await forTenant(ctx, salesDb, (tx) => createOrder(tx, ctx, args));
				return {
					content: [
						{
							type: "text" as const,
							text: `Order ${order.order_id} saved for ${order.customer} <${order.customer_email}> on ${order.order_date}, total ${order.order_total.toFixed(2)}:\n${order.lines.map((line) => `- ${line.quantity} x ${line.product} @ ${line.unit_price.toFixed(2)} = ${line.line_total.toFixed(2)}`).join("\n")}`,
						},
					],
					structuredContent: { order: order as unknown as Row },
				};
			} catch (error) {
				return queryFailed(error);
			}
		},
	);

	// Admin-only, kept from step 04: the role was looked up in the
	// membership table for this request (index.ts), so a demotion
	// takes effect on the very next call. A member gets a clear
	// 403-style error, not a re-authorization challenge.
	server.registerTool(
		"list_company_members",
		{
			description:
				"List the members of the company you connected with, with their roles. Admins only. Use this when the user asks who is in their company or team.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				members: z.array(
					z.object({
						name: z.string(),
						email: z.string(),
						role: z.string(),
					}),
				),
				count: z.number(),
				error: z.string().optional(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async () => {
			if (ctx.role !== "owner" && ctx.role !== "admin") {
				return {
					isError: true,
					content: [
						{
							type: "text" as const,
							text: "403 Forbidden: only a company admin can see the member list. Ask an admin of your company.",
						},
					],
					structuredContent: {
						error: "forbidden",
						members: [],
						count: 0,
					},
				};
			}
			const { results } = await env.DB.prepare(
				`SELECT "user"."name" AS name, "user"."email" AS email, "member"."role" AS role
				 FROM "member" JOIN "user" ON "user"."id" = "member"."userId"
				 WHERE "member"."organizationId" = ?
				 ORDER BY "member"."createdAt"`,
			)
				.bind(ctx.orgId)
				.all<{ name: string; email: string; role: string }>();
			return {
				content: [
					{
						type: "text" as const,
						text: results.map((m) => `${m.name} <${m.email}> — ${m.role}`).join("\n"),
					},
				],
				structuredContent: { members: results, count: results.length },
			};
		},
	);

	// --- Step 07 company tools -------------------------------------
	// None of these accepts a company or user id: the company is the
	// tenant context, people are named by email. Admin-only tools
	// return a clear 403 for members (role re-read this request).

	server.registerTool(
		"list_my_companies",
		{
			description:
				"List the companies you belong to, your role in each, and which one this connection is speaking for. Use this when the user asks which companies they are in or wants to work in another company: there is no switch tool, they reconnect the server and pick the other company when signing in.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				companies: z.array(
					z.object({
						name: z.string(),
						role: z.string(),
						tier: z.enum(["shared", "dedicated"]),
						current: z.boolean(),
					}),
				),
				count: z.number(),
				error: z.string().optional(),
				status: z.number().optional(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async () => {
			const companies = await listMyCompanies(env.DB, ctx);
			const lines = companies.map(
				(company) =>
					`${company.name} — ${company.role}, ${company.tier} tier${company.current ? " (this connection)" : ""}`,
			);
			return {
				content: [
					{
						type: "text" as const,
						text: `${lines.join("\n")}\n\nTo work in another company, reconnect this server and pick that company when you sign in. This connection always speaks for the company marked above.`,
					},
				],
				structuredContent: { companies, count: companies.length },
			};
		},
	);

	const settingsSchema = z.object({
		currency: z.string(),
		fiscalYearStartMonth: z.number(),
		salesThreshold: z.number(),
	});

	server.registerTool(
		"get_company_settings",
		{
			description:
				"Get this company's settings: currency, fiscal year start month and sales threshold. Use this when the user asks how their company is configured.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				settings: settingsSchema.optional(),
				source: z.enum(["cache", "database", "defaults"]).optional(),
				error: z.string().optional(),
				status: z.number().optional(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async () => {
			try {
				const { settings, source } = await getCompanySettings(
					ctx,
					salesDb,
					env.SETTINGS_CACHE,
					routed.bindingName,
				);
				return {
					content: [
						{
							type: "text" as const,
							text: `Company settings: currency ${settings.currency}, fiscal year starts in month ${settings.fiscalYearStartMonth}, sales threshold ${settings.salesThreshold}.`,
						},
					],
					structuredContent: { settings, source },
				};
			} catch (error) {
				return tenantToolError(error);
			}
		},
	);

	server.registerTool(
		"update_company_settings",
		{
			description:
				"Update this company's settings (currency, fiscal year start month, sales threshold). Admins only; members get a 403. Pass only the fields to change.",
			inputSchema: z.object({
				currency: z
					.string()
					.trim()
					.toUpperCase()
					.regex(/^[A-Z]{3}$/, "a 3-letter currency code, e.g. PKR or USD")
					.optional()
					.describe("3-letter currency code, e.g. PKR or USD"),
				fiscal_year_start_month: z
					.number()
					.int()
					.min(1)
					.max(12)
					.optional()
					.describe("Month the fiscal year starts, 1-12"),
				sales_threshold: z
					.number()
					.min(0)
					.max(1_000_000_000)
					.optional()
					.describe("Sales threshold amount; 0 means no threshold"),
			}),
			outputSchema: z.object({
				settings: settingsSchema.optional(),
				error: z.string().optional(),
				status: z.number().optional(),
			}),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ currency, fiscal_year_start_month, sales_threshold }) => {
			try {
				const settings = await updateCompanySettings(
					ctx,
					salesDb,
					env.SETTINGS_CACHE,
					routed.bindingName,
					{
						currency,
						fiscalYearStartMonth: fiscal_year_start_month,
						salesThreshold: sales_threshold,
					},
				);
				return {
					content: [
						{
							type: "text" as const,
							text: `Company settings updated: currency ${settings.currency}, fiscal year starts in month ${settings.fiscalYearStartMonth}, sales threshold ${settings.salesThreshold}.`,
						},
					],
					structuredContent: { settings },
				};
			} catch (error) {
				return tenantToolError(error);
			}
		},
	);

	server.registerTool(
		"invite_member",
		{
			description:
				"Invite a person to this company by email, as a member or admin. Admins only; members get a 403. No email is sent: tell the person to sign in to this server with that exact email address and accept the invitation on the accept-invitation page. The invitation expires in 7 days.",
			inputSchema: z.object({
				email: z.string().trim().email().max(200).describe("The invitee's email address"),
				role: z
					.enum(["member", "admin"])
					.optional()
					.describe("Role to grant on acceptance (default member)"),
			}),
			outputSchema: z.object({
				email: z.string().optional(),
				role: z.string().optional(),
				status: z.union([z.literal("pending"), z.number()]).optional(),
				expiresAt: z.string().optional(),
				alreadyPending: z.boolean().optional(),
				error: z.string().optional(),
			}),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ email, role }) => {
			try {
				const result = await inviteMember(env.DB, ctx, { email, role });
				return {
					content: [
						{
							type: "text" as const,
							text: result.alreadyPending
								? `${result.email} already has a pending invitation to this company as ${result.role} (expires ${result.expiresAt}).`
								: `Invited ${result.email} to this company as ${result.role}. No email was sent: ask them to sign in with that email and accept at /accept-invitation before ${result.expiresAt}.`,
						},
					],
					structuredContent: { ...result },
				};
			} catch (error) {
				return tenantToolError(error);
			}
		},
	);

	server.registerTool(
		"remove_member",
		{
			description:
				"Remove a member from this company by email. Admins only; members get a 403, the owner can never be removed, and only the owner can remove another admin. The removed person loses access on their next call, even with an unexpired token.",
			inputSchema: z.object({
				email: z.string().trim().email().max(200).describe("The member's email address"),
			}),
			outputSchema: z.object({
				email: z.string().optional(),
				role: z.string().optional(),
				error: z.string().optional(),
				status: z.number().optional(),
			}),
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ email }) => {
			try {
				const result = await removeMember(env.DB, ctx, { email });
				return {
					content: [
						{
							type: "text" as const,
							text: `Removed ${result.email} (${result.role}) from this company. Their connection stops working on its next call.`,
						},
					],
					structuredContent: { ...result },
				};
			} catch (error) {
				return tenantToolError(error);
			}
		},
	);

	return server;
}

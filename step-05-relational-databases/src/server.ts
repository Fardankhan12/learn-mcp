import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createSalesDb } from "./db.ts";
import type { Env } from "./env.ts";
import {
	COMPARE_NAMES,
	COMPARES,
	QUESTION_NAMES,
	QUESTIONS,
	SCHEMA_COLUMNS_SQL,
	SCHEMA_COUNTS_SQL,
	type CompareName,
	type QuestionName,
	type Row,
	type SalesDb,
} from "./questions.ts";

// Stockroom Step 05: read-only sales tools over Neon Postgres.
// The company comes from the verified token (index.ts re-checks
// membership in D1 on every request); no tool takes a company or
// user id, and no tool accepts SQL. The model picks a named
// question, the fixed parameterized query in questions.ts runs
// scoped to that company.

export interface Identity {
	userId: string;
	orgId: string;
	role: string;
	scopes: ReadonlySet<string>;
}

const rowSchema = z.record(z.string(), z.unknown());

function rowsText(title: string, rows: Row[]): string {
	if (rows.length === 0) return `${title}: no rows.`;
	return `${title} (${rows.length} row${rows.length === 1 ? "" : "s"}):\n${rows
		.map((row) => JSON.stringify(row))
		.join("\n")}`;
}

const NOT_CONNECTED =
	"The sales database is not connected yet: the DATABASE_URL secret (the Neon connection string for the step-05 branch) is not set on this Worker, so there is no real data to answer from. Set it with `cf workers secrets update DATABASE_URL --worker learn-mcp-step-05`, apply db/migrations with `npm run db:migrate`, seed this company with `npm run db:seed`, then ask again.";

function notConnected() {
	return {
		isError: true,
		content: [{ type: "text" as const, text: NOT_CONNECTED }],
		structuredContent: { error: "database_not_connected", rows: [], count: 0 },
	};
}

function queryFailed(error: unknown) {
	const message = error instanceof Error ? error.message : String(error);
	console.error("Sales query failed:", message);
	return {
		isError: true,
		content: [
			{
				type: "text" as const,
				text: `The sales database query failed (${message}). This usually means the migrations have not been applied to the Neon branch yet (npm run db:migrate) or the branch is unreachable. No answer was invented.`,
			},
		],
		structuredContent: { error: "query_failed", rows: [], count: 0 },
	};
}

export function createServer(
	env: Env,
	identity: Identity,
	salesDb: SalesDb | null = createSalesDb(env),
): McpServer {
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
			if (!salesDb) return notConnected();
			try {
				const columns = await salesDb.query(SCHEMA_COLUMNS_SQL, []);
				const counts = await salesDb.query(SCHEMA_COUNTS_SQL, [identity.orgId]);
				const design = [
					"Design (3NF, every row owned by org_id, the company):",
					"- categories(org_id, category_id, name): one row per category.",
					"- products(org_id, product_id, category_id -> categories, name, catalog_price): the price now.",
					"- customers(org_id, customer_id, name, email, city): each fact once.",
					"- orders(org_id, order_id, customer_id -> customers, order_date).",
					"- order_items(org_id, order_id -> orders, line_no, product_id -> products, quantity, unit_price): unit_price is the price charged on that sale, kept on purpose.",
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
					.enum(QUESTION_NAMES as [QuestionName, ...QuestionName[]])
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
			if (!salesDb) return notConnected();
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
				const rows = await salesDb.query(
					def.sql,
					def.params(identity.orgId, { year, limit, customer_email }),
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
					.enum(COMPARE_NAMES as [CompareName, ...CompareName[]])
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
			if (!salesDb) return notConnected();
			const def = COMPARES[comparison];
			try {
				const flat = await salesDb.query(def.flatSql, [identity.orgId]);
				const normalized = await salesDb.query(def.normalizedSql, [identity.orgId]);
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
			if (identity.role !== "owner" && identity.role !== "admin") {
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
				.bind(identity.orgId)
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

	return server;
}

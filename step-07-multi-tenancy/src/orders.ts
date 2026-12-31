import type { Row, Tx } from "./questions.ts";
import type { TenantContext } from "./tenant.ts";

// Step 06 production data tools, carried into step 07 unchanged in
// behaviour: list_orders (filters + cursor pagination),
// get_sales_summary (totals by month/product/customer) and
// create_order (validated, one transaction, price copied from the
// catalog). Every function here takes the step-07 TenantContext
// (resolved from the verified token, tenant.ts) and runs inside
// forTenant (db.ts), so row-level security already scopes it to
// the caller's company; every query ALSO carries org_id = $1 with
// ctx.orgId, so the query check (running these as a role that
// bypasses RLS, scripts/verify-local.ts) can prove the SQL itself
// never reaches another company's rows. No tool input names a
// company: ctx is the only source of org_id here.
//
// Not-found errors are identical whether the row does not exist or
// belongs to another company: the answer must not confirm that
// another company's customer or product exists.

export class NotFoundError extends Error {
	readonly code = "not_found";
}

export class ValidationError extends Error {
	readonly code = "validation_failed";
}

const customerNotFound = () =>
	new NotFoundError(
		"Not found: no customer with that email in your company. Check the email, or ask for best_customers to see your customers.",
	);

const productNotFound = (name: string) =>
	new NotFoundError(
		`Not found: no product named "${name}" in your company. Check the name, or ask for top_products to see your products.`,
	);

// --- list_orders -------------------------------------------------

export interface ListOrdersArgs {
	date_from?: string;
	date_to?: string;
	customer_email?: string;
	product_name?: string;
	limit?: number;
	cursor?: string;
}

interface Cursor {
	d: string; // order_date, YYYY-MM-DD
	o: number; // order_id
}

// The cursor is the last row of the page just returned; the next
// page is everything strictly after it in (order_date, order_id)
// descending order. Keyset pagination, not OFFSET: pages stay
// correct and fast however many orders there are, and a new order
// inserted between pages cannot shift rows across a page boundary.
export function encodeCursor(cursor: Cursor): string {
	const bytes = new TextEncoder().encode(JSON.stringify(cursor));
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function decodeCursor(raw: string): Cursor {
	try {
		const binary = atob(raw.replaceAll("-", "+").replaceAll("_", "/"));
		const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
		const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Cursor>;
		if (
			typeof parsed.d !== "string" ||
			!/^\d{4}-\d{2}-\d{2}$/.test(parsed.d) ||
			typeof parsed.o !== "number" ||
			!Number.isInteger(parsed.o)
		) {
			throw new Error("bad cursor shape");
		}
		return { d: parsed.d, o: parsed.o };
	} catch {
		throw new ValidationError(
			"That cursor is not one this server issued. Start again without a cursor, then pass next_cursor from the previous page unchanged.",
		);
	}
}

export const LIST_ORDERS_SQL = `SELECT o.order_id, o.order_date::text AS order_date,
		cu.name AS customer, cu.email AS customer_email,
		count(oi.line_no)::int AS lines,
		coalesce(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 AS order_total
	FROM orders o
	JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
	LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
	WHERE o.org_id = $1
		AND ($2::date IS NULL OR o.order_date >= $2)
		AND ($3::date IS NULL OR o.order_date <= $3)
		AND ($4::text IS NULL OR cu.email = $4)
		AND ($5::text IS NULL OR EXISTS (
			SELECT 1 FROM order_items f
			JOIN products p ON p.org_id = f.org_id AND p.product_id = f.product_id
			WHERE f.org_id = o.org_id AND f.order_id = o.order_id
				AND lower(p.name) = lower($5)))
		AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6, $7))
	GROUP BY o.order_id, o.order_date, cu.name, cu.email
	ORDER BY o.order_date DESC, o.order_id DESC
	LIMIT $8`;

export async function listOrders(
	tx: Tx,
	ctx: TenantContext,
	args: ListOrdersArgs,
): Promise<{ orders: Row[]; next_cursor: string | null }> {
	const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
	const cursor = args.cursor ? decodeCursor(args.cursor) : null;
	// One row past the page tells us whether another page exists.
	const rows = await tx.query(LIST_ORDERS_SQL, [
		ctx.orgId,
		args.date_from ?? null,
		args.date_to ?? null,
		args.customer_email ?? null,
		args.product_name ?? null,
		cursor?.d ?? null,
		cursor?.o ?? null,
		limit + 1,
	]);
	const page = rows.slice(0, limit);
	const last = page.at(-1);
	const next_cursor =
		rows.length > limit && last
			? encodeCursor({
					d: String(last.order_date),
					o: Number(last.order_id),
				})
			: null;
	return { orders: page, next_cursor };
}

// --- get_sales_summary -------------------------------------------

export type SummaryGroup = "month" | "product" | "customer";

export interface SalesSummaryArgs {
	group_by: SummaryGroup;
	date_from?: string;
	date_to?: string;
	limit?: number;
}

// One fixed query per grouping; the model picks the grouping, it
// never writes SQL. Totals are computed by the database, so the
// answer fits the model's context however large the tables grow.
export const SUMMARY_SQL: Record<SummaryGroup, string> = {
	month: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
			count(DISTINCT o.order_id)::int AS orders,
			sum(oi.quantity)::int AS units,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
		FROM orders o
		JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1
			AND ($2::date IS NULL OR o.order_date >= $2)
			AND ($3::date IS NULL OR o.order_date <= $3)
		GROUP BY 1 ORDER BY 1 LIMIT $4`,
	product: `SELECT p.name AS product, c.name AS category,
			count(DISTINCT oi.order_id)::int AS orders,
			sum(oi.quantity)::int AS units,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
		FROM order_items oi
		JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
		JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
		JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE oi.org_id = $1
			AND ($2::date IS NULL OR o.order_date >= $2)
			AND ($3::date IS NULL OR o.order_date <= $3)
		GROUP BY p.name, c.name ORDER BY revenue DESC LIMIT $4`,
	customer: `SELECT cu.name AS customer, cu.email AS customer_email, cu.city,
			count(DISTINCT o.order_id)::int AS orders,
			sum(oi.quantity)::int AS units,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
		FROM customers cu
		JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
		JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE cu.org_id = $1
			AND ($2::date IS NULL OR o.order_date >= $2)
			AND ($3::date IS NULL OR o.order_date <= $3)
		GROUP BY cu.name, cu.email, cu.city ORDER BY revenue DESC LIMIT $4`,
};

export async function getSalesSummary(
	tx: Tx,
	ctx: TenantContext,
	args: SalesSummaryArgs,
): Promise<Row[]> {
	const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
	return tx.query(SUMMARY_SQL[args.group_by], [
		ctx.orgId,
		args.date_from ?? null,
		args.date_to ?? null,
		limit,
	]);
}

// --- create_order ------------------------------------------------

export interface CreateOrderItem {
	product_name: string;
	quantity: number;
}

export interface CreateOrderArgs {
	customer_email: string;
	order_date?: string;
	items: CreateOrderItem[];
}

export interface CreatedOrder {
	order_id: number;
	order_date: string;
	customer: string;
	customer_email: string;
	lines: Array<{
		line_no: number;
		product: string;
		quantity: number;
		unit_price: number;
		line_total: number;
	}>;
	order_total: number;
}

// Runs inside forTenant's transaction: the order and its lines are
// inserted together or not at all. The unit price is copied from
// products.catalog_price at order time (the price charged on this
// sale); the caller cannot supply a price. Validation failures are
// recoverable errors that name what to fix, and a failure on any
// line rolls the whole order back.
export async function createOrder(
	tx: Tx,
	ctx: TenantContext,
	args: CreateOrderArgs,
): Promise<CreatedOrder> {
	if (args.items.length === 0) {
		throw new ValidationError("An order needs at least one item.");
	}
	// Same product twice in one order is one line with the
	// quantities added, not two lines.
	const merged = new Map<string, CreateOrderItem>();
	for (const item of args.items) {
		const key = item.product_name.trim().toLowerCase();
		const existing = merged.get(key);
		if (existing) {
			existing.quantity += item.quantity;
		} else {
			merged.set(key, { product_name: item.product_name.trim(), quantity: item.quantity });
		}
	}
	const items = [...merged.values()];

	const customers = await tx.query(
		`SELECT customer_id, name, email FROM customers
		 WHERE org_id = $1 AND email = $2`,
		[ctx.orgId, args.customer_email],
	);
	if (customers.length === 0) {
		throw customerNotFound();
	}
	const customer = customers[0];

	const lines: CreatedOrder["lines"] = [];
	const productIds: number[] = [];
	for (const [index, item] of items.entries()) {
		const products = await tx.query(
			`SELECT product_id, name, catalog_price::float8 AS catalog_price
			 FROM products
			 WHERE org_id = $1 AND lower(name) = lower($2)`,
			[ctx.orgId, item.product_name],
		);
		if (products.length === 0) {
			throw productNotFound(item.product_name);
		}
		const product = products[0];
		const unitPrice = Number(product.catalog_price);
		productIds.push(Number(product.product_id));
		lines.push({
			line_no: index + 1,
			product: String(product.name),
			quantity: item.quantity,
			unit_price: unitPrice,
			line_total: Math.round(item.quantity * unitPrice * 100) / 100,
		});
	}

	// order_id is per company (the primary key is org_id+order_id),
	// so the next id is max+1 within the company. The advisory lock
	// is per company and transaction-scoped: two orders created at
	// the same moment for one company take turns instead of
	// colliding on the primary key; other companies never wait.
	await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ctx.orgId]);
	const next = await tx.query(
		`SELECT coalesce(max(order_id), 0) + 1 AS next_id
		 FROM orders WHERE org_id = $1`,
		[ctx.orgId],
	);
	const orderId = Number(next[0].next_id);

	const inserted = await tx.query(
		`INSERT INTO orders (org_id, order_id, customer_id, order_date)
		 VALUES ($1, $2, $3, coalesce($4::date, CURRENT_DATE))
		 RETURNING order_date::text AS order_date`,
		[ctx.orgId, orderId, Number(customer.customer_id), args.order_date ?? null],
	);

	for (const [index, line] of lines.entries()) {
		await tx.query(
			`INSERT INTO order_items
				(org_id, order_id, line_no, product_id, quantity, unit_price)
			 VALUES ($1, $2, $3, $4, $5, $6)`,
			[ctx.orgId, orderId, line.line_no, productIds[index], line.quantity, line.unit_price],
		);
	}

	return {
		order_id: orderId,
		order_date: String(inserted[0].order_date),
		customer: String(customer.name),
		customer_email: String(customer.email),
		lines,
		order_total: Math.round(lines.reduce((sum, line) => sum + line.line_total, 0) * 100) / 100,
	};
}

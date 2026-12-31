// Fixed SQL behind the read-only sales tools.
//
// The model never writes SQL. It picks one named question and fills
// in a few typed parameters; every query below was written and
// reviewed here, takes the company (org_id) as $1 from the verified
// token, and sends every other value as a parameter beside the SQL
// text, never inside it. That is what stops a customer named
// O'Brien (or a prompt injection) from changing the query.
//
// Money is numeric(12,2) in the tables; sums are cast to float8 only
// at the edge so JSON numbers come back, after round(..., 2).

export type Row = Record<string, unknown>;

/** One transaction already scoped to a company (see db.ts). */
export interface Tx {
	query(sql: string, params: unknown[]): Promise<Row[]>;
}

/** A database client already bound to one tenant context by the
 * tenant router: the company is never a parameter a tool supplies. */
export interface SalesDb {
	/** The company this client is bound to (from the tenant context). */
	readonly orgId: string;
	/** One query in its own tenant-scoped transaction. */
	query(sql: string, params: unknown[]): Promise<Row[]>;
	/** BEGIN, set_config('app.tenant_id', <tenant>, true), fn, COMMIT.
	 * Multi-query tools (create_order) run here so they are atomic. */
	forTenant<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

export interface QuestionArgs {
	year?: number;
	limit?: number;
	customer_email?: string;
}

export interface QuestionDef {
	/** One line for the model: what this question answers. */
	answers: string;
	sql: string;
	params(orgId: string, args: QuestionArgs): unknown[];
}

const limit = (args: QuestionArgs, fallback: number) =>
	Math.min(Math.max(args.limit ?? fallback, 1), 50);

export const QUESTIONS = {
	monthly_revenue: {
		answers: "Revenue and order count per month (optionally one year)",
		sql: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
			count(DISTINCT o.order_id)::int AS orders,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
		FROM orders o
		JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE o.org_id = $1
			AND ($2::int IS NULL OR extract(year FROM o.order_date) = $2)
		GROUP BY 1 ORDER BY 1`,
		params: (orgId, args) => [orgId, args.year ?? null],
	},
	top_products: {
		answers: "Best-selling products by revenue (limit, default 5)",
		sql: `SELECT p.name AS product, c.name AS category,
			sum(oi.quantity)::int AS units,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
		FROM order_items oi
		JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
		JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE oi.org_id = $1
		GROUP BY p.name, c.name ORDER BY revenue DESC LIMIT $2`,
		params: (orgId, args) => [orgId, limit(args, 5)],
	},
	slowest_products: {
		answers: "Weakest-selling products by revenue (limit, default 5)",
		sql: `SELECT p.name AS product, c.name AS category,
			sum(oi.quantity)::int AS units,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
		FROM order_items oi
		JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
		JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE oi.org_id = $1
		GROUP BY p.name, c.name ORDER BY revenue ASC LIMIT $2`,
		params: (orgId, args) => [orgId, limit(args, 5)],
	},
	best_customers: {
		answers: "Customers who spent the most (limit, default 5)",
		sql: `SELECT cu.name AS customer, cu.email, cu.city,
			count(DISTINCT o.order_id)::int AS orders,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS spent
		FROM customers cu
		JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
		JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE cu.org_id = $1
		GROUP BY cu.name, cu.email, cu.city ORDER BY spent DESC LIMIT $2`,
		params: (orgId, args) => [orgId, limit(args, 5)],
	},
	revenue_by_category: {
		answers: "Revenue and units per product category",
		sql: `SELECT c.name AS category,
			sum(oi.quantity)::int AS units,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
		FROM order_items oi
		JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
		JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE oi.org_id = $1
		GROUP BY c.name ORDER BY revenue DESC`,
		params: (orgId) => [orgId],
	},
	revenue_by_city: {
		answers: "Revenue and customer count per customer city",
		sql: `SELECT cu.city,
			count(DISTINCT cu.customer_id)::int AS customers,
			count(DISTINCT o.order_id)::int AS orders,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
		FROM customers cu
		JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
		JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE cu.org_id = $1
		GROUP BY cu.city ORDER BY revenue DESC`,
		params: (orgId) => [orgId],
	},
	average_order_value: {
		answers: "Average order value per month (optionally one year)",
		sql: `SELECT month, count(*)::int AS orders,
			round(avg(order_total), 2)::float8 AS average_order_value
		FROM (
			SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
				o.order_id, sum(oi.quantity * oi.unit_price) AS order_total
			FROM orders o
			JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
				AND ($2::int IS NULL OR extract(year FROM o.order_date) = $2)
			GROUP BY 1, o.order_id
		) totals
		GROUP BY month ORDER BY month`,
		params: (orgId, args) => [orgId, args.year ?? null],
	},
	repeat_customers: {
		answers: "Customers with more than one order, most orders first",
		sql: `SELECT cu.name AS customer, cu.email,
			count(DISTINCT o.order_id)::int AS orders,
			max(o.order_date)::text AS last_order,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS spent
		FROM customers cu
		JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
		JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE cu.org_id = $1
		GROUP BY cu.name, cu.email
		HAVING count(DISTINCT o.order_id) > 1
		ORDER BY orders DESC, spent DESC LIMIT $2`,
		params: (orgId, args) => [orgId, limit(args, 10)],
	},
	customer_history: {
		answers: "One customer's orders (needs customer_email)",
		sql: `SELECT o.order_id, o.order_date::text AS order_date,
			count(oi.line_no)::int AS lines,
			round(sum(oi.quantity * oi.unit_price), 2)::float8 AS order_total
		FROM customers cu
		JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
		JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		WHERE cu.org_id = $1 AND cu.email = $2
		GROUP BY o.order_id, o.order_date ORDER BY o.order_date, o.order_id`,
		params: (orgId, args) => [orgId, args.customer_email ?? ""],
	},
	sales_summary: {
		answers: "Totals for the company: revenue, orders, customers, products, date range",
		sql: `SELECT
			(SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers,
			(SELECT count(*)::int FROM products WHERE org_id = $1) AS products,
			(SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
			(SELECT min(order_date)::text FROM orders WHERE org_id = $1) AS first_order,
			(SELECT max(order_date)::text FROM orders WHERE org_id = $1) AS last_order,
			coalesce((SELECT round(sum(quantity * unit_price), 2)::float8
				FROM order_items WHERE org_id = $1), 0) AS total_revenue`,
		params: (orgId) => [orgId],
	},
} satisfies Record<string, QuestionDef>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as QuestionName[];

// compare_designs: the same question against the flat spreadsheet
// table and the normalized tables, so the anomalies are visible in
// numbers, not just described.
export interface CompareDef {
	answers: string;
	flatSql: string;
	normalizedSql: string;
	/** What the difference teaches, in one or two plain sentences. */
	lesson: string;
}

export const COMPARES = {
	customer_cities: {
		answers: "Customers whose city differs between spreadsheet rows",
		flatSql: `SELECT customer_email,
			count(DISTINCT customer_city)::int AS cities_in_spreadsheet,
			string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS city_list
		FROM staging.flat_sales WHERE org_id = $1
		GROUP BY customer_email
		HAVING count(DISTINCT customer_city) > 1
		ORDER BY customer_email`,
		normalizedSql: `SELECT email, city AS the_one_city
		FROM customers
		WHERE org_id = $1 AND email IN (
			SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
			GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1
		)
		ORDER BY email`,
		lesson:
			"In the spreadsheet the city is copied onto every order line, so one customer can have two cities (an update anomaly: someone fixed one row, not all). In the normalized design the city lives once, on the customer, and the migration kept the city from the customer's most recent order.",
	},
	customer_names: {
		answers: "Customers whose name is spelled differently between rows",
		flatSql: `SELECT customer_email,
			count(DISTINCT customer_name)::int AS spellings_in_spreadsheet,
			string_agg(DISTINCT customer_name, ' / ' ORDER BY customer_name) AS name_list
		FROM staging.flat_sales WHERE org_id = $1
		GROUP BY customer_email
		HAVING count(DISTINCT customer_name) > 1
		ORDER BY customer_email`,
		normalizedSql: `SELECT email, name AS the_one_name
		FROM customers
		WHERE org_id = $1 AND email IN (
			SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
			GROUP BY customer_email HAVING count(DISTINCT customer_name) > 1
		)
		ORDER BY email`,
		lesson:
			"The name is a fact about the customer, not about each order line. Stored once on customers, it cannot disagree with itself; the migration kept the spelling from the most recent order.",
	},
	product_prices: {
		answers: "Products sold at more than one price in the spreadsheet",
		flatSql: `SELECT product_name,
			count(DISTINCT unit_price)::int AS prices_in_spreadsheet,
			min(unit_price)::float8 AS lowest, max(unit_price)::float8 AS highest
		FROM staging.flat_sales
		WHERE org_id = $1 AND unit_price IS NOT NULL
		GROUP BY product_name
		HAVING count(DISTINCT unit_price) > 1
		ORDER BY product_name`,
		normalizedSql: `SELECT p.name AS product, p.catalog_price::float8 AS catalog_price_now,
			(SELECT count(DISTINCT oi.unit_price)::int FROM order_items oi
				WHERE oi.org_id = p.org_id AND oi.product_id = p.product_id)
				AS sale_prices_kept_on_order_lines
		FROM products p
		WHERE p.org_id = $1 AND p.name IN (
			SELECT product_name FROM staging.flat_sales
			WHERE org_id = $1 AND unit_price IS NOT NULL
			GROUP BY product_name HAVING count(DISTINCT unit_price) > 1
		)
		ORDER BY p.name`,
		lesson:
			"Two different facts were hiding in one column: the catalog price now (one value, on products) and the price charged on each sale (kept on order_items on purpose, so an old order never changes when the catalog price does).",
	},
	category_spellings: {
		answers: "Products whose category is spelled differently between rows",
		flatSql: `SELECT product_name,
			count(DISTINCT category_name)::int AS spellings_in_spreadsheet,
			string_agg(DISTINCT category_name, ' / ' ORDER BY category_name) AS category_list
		FROM staging.flat_sales
		WHERE org_id = $1 AND category_name IS NOT NULL
		GROUP BY product_name
		HAVING count(DISTINCT category_name) > 1
		ORDER BY product_name`,
		normalizedSql: `SELECT p.name AS product, c.name AS the_one_category
		FROM products p
		JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
		WHERE p.org_id = $1 AND p.name IN (
			SELECT product_name FROM staging.flat_sales
			WHERE org_id = $1 AND category_name IS NOT NULL
			GROUP BY product_name HAVING count(DISTINCT category_name) > 1
		)
		ORDER BY p.name`,
		lesson:
			"The category is a fact about the product (and its name a fact about the category), so repeating both on every line let one product sit in 'Grocery' and 'Groceries' at once. Now products points at one categories row.",
	},
	total_revenue: {
		answers: "Total revenue in the spreadsheet vs the normalized tables",
		flatSql: `SELECT count(*)::int AS spreadsheet_rows,
			round(sum(line_total), 2)::float8 AS spreadsheet_revenue
		FROM staging.flat_sales WHERE org_id = $1`,
		normalizedSql: `SELECT count(*)::int AS order_lines,
			round(sum(quantity * unit_price), 2)::float8 AS normalized_revenue
		FROM order_items WHERE org_id = $1`,
		lesson:
			"The totals match: normalizing moved facts to one home each and split the multi-product cells into separate lines, but no sale was lost or double-counted on the way.",
	},
} satisfies Record<string, CompareDef>;

export type CompareName = keyof typeof COMPARES;
export const COMPARE_NAMES = Object.keys(COMPARES) as CompareName[];

// describe_schema reads the real catalog, so it can never describe a
// schema the database does not have.
export const SCHEMA_COLUMNS_SQL = `SELECT table_schema, table_name, column_name,
	data_type, is_nullable, ordinal_position
FROM information_schema.columns
WHERE table_schema IN ('public', 'staging')
	AND table_name IN ('customers', 'categories', 'products', 'orders',
		'order_items', 'flat_sales', 'sales_1nf', 'sales_orders', 'order_lines_2nf')
ORDER BY table_schema, table_name, ordinal_position`;

export const SCHEMA_COUNTS_SQL = `SELECT 'customers' AS table_name, count(*)::int AS rows_for_your_company FROM customers WHERE org_id = $1
UNION ALL SELECT 'categories', count(*)::int FROM categories WHERE org_id = $1
UNION ALL SELECT 'products', count(*)::int FROM products WHERE org_id = $1
UNION ALL SELECT 'orders', count(*)::int FROM orders WHERE org_id = $1
UNION ALL SELECT 'order_items', count(*)::int FROM order_items WHERE org_id = $1
UNION ALL SELECT 'staging.flat_sales', count(*)::int FROM staging.flat_sales WHERE org_id = $1`;

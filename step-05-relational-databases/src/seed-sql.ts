// Copy the demo company's year of sales into another company, so a
// signed-in user's own company has data to ask about. $1 is the
// target org_id, $2 the source (the demo company from the
// migrations). Idempotent: the target's existing sales rows are
// deleted first, in foreign-key order, inside the caller's
// transaction. The $2 <> $1 guard on deletes makes it
// impossible to seed over the demo company itself. The staging spreadsheet is copied too, so
// compare_designs works for the seeded company.
export const DEMO_ORG_ID = "demo-company";

export const SEED_STATEMENTS: string[] = [
	"DELETE FROM order_items WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM orders WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM products WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM customers WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM categories WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM staging.order_lines_2nf WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM staging.sales_orders WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM staging.sales_1nf WHERE org_id = $1 AND $2 <> $1",
	"DELETE FROM staging.flat_sales WHERE org_id = $1 AND $2 <> $1",
	`INSERT INTO staging.flat_sales
		SELECT $1, order_id, order_date, customer_name, customer_email,
			customer_city, product_name, category_name, quantity, unit_price, line_total
		FROM staging.flat_sales WHERE org_id = $2`,
	`INSERT INTO staging.sales_1nf
		SELECT $1, order_id, line_no, order_date, customer_name, customer_email,
			customer_city, product_name, category_name, quantity, unit_price
		FROM staging.sales_1nf WHERE org_id = $2`,
	`INSERT INTO staging.sales_orders
		SELECT $1, order_id, order_date, customer_name, customer_email, customer_city
		FROM staging.sales_orders WHERE org_id = $2`,
	`INSERT INTO staging.order_lines_2nf
		SELECT $1, order_id, line_no, product_name, category_name, quantity, unit_price
		FROM staging.order_lines_2nf WHERE org_id = $2`,
	`INSERT INTO categories SELECT $1, category_id, name FROM categories WHERE org_id = $2`,
	`INSERT INTO customers SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2`,
	`INSERT INTO products SELECT $1, product_id, category_id, name, catalog_price FROM products WHERE org_id = $2`,
	`INSERT INTO orders SELECT $1, order_id, customer_id, order_date FROM orders WHERE org_id = $2`,
	`INSERT INTO order_items SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = $2`,
];

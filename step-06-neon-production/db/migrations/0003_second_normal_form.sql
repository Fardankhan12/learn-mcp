-- 0003: second normal form (2NF).
--
-- Rule: in a table with a composite key, every other column depends
-- on the whole key, not part of it.
-- What breaks it in sales_1nf, whose key is (org_id, order_id,
-- line_no): order_date and the customer columns depend only on
-- (org_id, order_id) — they repeat on every line of the order and
-- can disagree between lines. product_name, quantity and unit_price
-- genuinely belong to the line, so they stay.
--
-- Fix: orders facts move to sales_orders, one row per order; the
-- lines keep only line facts. category_name still rides along on
-- the line here — it depends on the product, not the line, which is
-- the transitive dependency 3NF removes next.

CREATE TABLE staging.sales_orders (
	org_id text NOT NULL,
	order_id integer NOT NULL,
	order_date date NOT NULL,
	customer_name text NOT NULL,
	customer_email text NOT NULL,
	customer_city text NOT NULL,
	PRIMARY KEY (org_id, order_id)
);

INSERT INTO staging.sales_orders (
	org_id, order_id, order_date, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
	org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, line_no;

CREATE TABLE staging.order_lines_2nf (
	org_id text NOT NULL,
	order_id integer NOT NULL,
	line_no integer NOT NULL,
	product_name text NOT NULL,
	category_name text NOT NULL,
	quantity integer NOT NULL CHECK (quantity > 0),
	unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
	PRIMARY KEY (org_id, order_id, line_no),
	FOREIGN KEY (org_id, order_id)
		REFERENCES staging.sales_orders (org_id, order_id)
);

INSERT INTO staging.order_lines_2nf (
	org_id, order_id, line_no, product_name, category_name, quantity, unit_price
)
SELECT org_id, order_id, line_no, product_name, category_name, quantity, unit_price
FROM staging.sales_1nf;

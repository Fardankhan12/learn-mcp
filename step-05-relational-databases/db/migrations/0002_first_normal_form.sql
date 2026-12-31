-- 0002: first normal form (1NF).
--
-- Rule: every cell holds one value; no repeating groups.
-- What breaks it in flat_sales: product_name cells like
-- 'Basmati Rice 5kg (2 x 1450.00) + Cooking Oil 3L (1 x 2100.00)'
-- hold two products, two quantities and two prices in one cell, so
-- no query can count rice sales without parsing text.
--
-- Fix: one row per product per order line, with a line_no so the
-- key (org_id, order_id, line_no) identifies each line even when
-- the same product appears twice on one order. The category for a
-- split product is looked up from the rows where it appears alone
-- (its most common spelling there).

CREATE TABLE staging.sales_1nf (
	org_id text NOT NULL,
	order_id integer NOT NULL,
	line_no integer NOT NULL,
	order_date date NOT NULL,
	customer_name text NOT NULL,
	customer_email text NOT NULL,
	customer_city text NOT NULL,
	product_name text NOT NULL,
	category_name text NOT NULL,
	quantity integer NOT NULL CHECK (quantity > 0),
	unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
	PRIMARY KEY (org_id, order_id, line_no)
);

-- Rows that were already atomic.
INSERT INTO staging.sales_1nf (
	org_id, order_id, line_no, order_date, customer_name, customer_email,
	customer_city, product_name, category_name, quantity, unit_price
)
SELECT
	org_id,
	order_id,
	row_number() OVER (PARTITION BY org_id, order_id ORDER BY product_name),
	order_date,
	customer_name,
	customer_email,
	customer_city,
	product_name,
	category_name,
	quantity,
	unit_price
FROM staging.flat_sales
WHERE unit_price IS NOT NULL;

-- Rows with several products in one cell, split into one row each.
-- line_no continues after any atomic lines on the same order.
INSERT INTO staging.sales_1nf (
	org_id, order_id, line_no, order_date, customer_name, customer_email,
	customer_city, product_name, category_name, quantity, unit_price
)
SELECT
	f.org_id,
	f.order_id,
	(SELECT count(*) FROM staging.sales_1nf s
		WHERE s.org_id = f.org_id AND s.order_id = f.order_id)
		+ part.ordinality,
	f.order_date,
	f.customer_name,
	f.customer_email,
	f.customer_city,
	parsed[1],
	(SELECT category_name FROM staging.flat_sales known
		WHERE known.org_id = f.org_id
			AND known.product_name = parsed[1]
			AND known.category_name IS NOT NULL
		GROUP BY category_name
		ORDER BY count(*) DESC, category_name
		LIMIT 1),
	parsed[2]::integer,
	parsed[3]::numeric(12, 2)
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ' + '))
	WITH ORDINALITY AS part (cell, ordinality)
CROSS JOIN LATERAL (
	SELECT regexp_match(part.cell, '^(.*) \((\d+) x ([0-9]+\.[0-9]{2})\)$') AS parsed
) m
WHERE f.unit_price IS NULL;

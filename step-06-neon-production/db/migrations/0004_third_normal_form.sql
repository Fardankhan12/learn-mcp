-- 0004: third normal form (3NF), the design the tools answer from.
--
-- Rule: no column depends on another non-key column; each fact is
-- stored once, in the table it describes.
-- What still breaks it after 2NF:
--   * sales_orders: customer_name and customer_city depend on
--     customer_email, not on the order — the same customer can be
--     "Karachi Food" in "Clifton, Karachi" on one order and
--     "Karachi Foods" in "Karachi" on another.
--   * order_lines_2nf: category_name depends on product_name, not
--     on the line — one product can be "Grocery" and "Groceries".
--
-- Fix: customers, categories and products get their own tables;
-- orders and order_items point at them. Identity in the spreadsheet
-- is the email for a customer and the name for a product/category,
-- so those become UNIQUE per company. Where the spreadsheet
-- disagrees with itself, the most recent order wins for customer
-- name/city and catalog price, and the most common spelling wins
-- for a product's category — a stated rule, applied once here,
-- instead of every query guessing.
--
-- The copy kept on purpose: order_items.unit_price. It looks like
-- products.catalog_price repeated, but it is a different fact — the
-- price charged on that sale. When the catalog price rises in July,
-- June's orders must not change.
--
-- Every primary and foreign key includes org_id, so a row can never
-- point at another company's row, even by accident.

CREATE TABLE categories (
	org_id text NOT NULL,
	category_id integer NOT NULL,
	name text NOT NULL,
	PRIMARY KEY (org_id, category_id),
	UNIQUE (org_id, name)
);

CREATE TABLE customers (
	org_id text NOT NULL,
	customer_id integer NOT NULL,
	name text NOT NULL,
	email text NOT NULL,
	city text NOT NULL,
	PRIMARY KEY (org_id, customer_id),
	UNIQUE (org_id, email)
);

CREATE TABLE products (
	org_id text NOT NULL,
	product_id integer NOT NULL,
	category_id integer NOT NULL,
	name text NOT NULL,
	catalog_price numeric(12, 2) NOT NULL CHECK (catalog_price > 0),
	PRIMARY KEY (org_id, product_id),
	UNIQUE (org_id, name),
	FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
	org_id text NOT NULL,
	order_id integer NOT NULL,
	customer_id integer NOT NULL,
	order_date date NOT NULL,
	PRIMARY KEY (org_id, order_id),
	FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
	org_id text NOT NULL,
	order_id integer NOT NULL,
	line_no integer NOT NULL,
	product_id integer NOT NULL,
	quantity integer NOT NULL CHECK (quantity > 0),
	-- The price charged on this sale: a copy on purpose (see above).
	unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
	PRIMARY KEY (org_id, order_id, line_no),
	FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
	FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE INDEX orders_org_date_idx ON orders (org_id, order_date);
CREATE INDEX order_items_org_product_idx ON order_items (org_id, product_id);
CREATE INDEX customers_org_city_idx ON customers (org_id, city);

-- Categories: each product's most common category spelling, then
-- the distinct set of those (the misspelled variant disappears
-- because no product's most common spelling is the misspelling).
WITH product_category AS (
	SELECT org_id, product_name, category_name,
		row_number() OVER (
			PARTITION BY org_id, product_name
			ORDER BY count(*) DESC, category_name
		) AS rank
	FROM staging.order_lines_2nf
	GROUP BY org_id, product_name, category_name
),
chosen AS (
	SELECT DISTINCT org_id, category_name
	FROM product_category WHERE rank = 1
)
INSERT INTO categories (org_id, category_id, name)
SELECT org_id,
	row_number() OVER (PARTITION BY org_id ORDER BY category_name),
	category_name
FROM chosen;

-- Customers: one row per email; name and city from the most
-- recent order, where the spreadsheet last told the truth.
WITH latest AS (
	SELECT DISTINCT ON (org_id, customer_email)
		org_id, customer_email, customer_name, customer_city
	FROM staging.sales_orders
	ORDER BY org_id, customer_email, order_date DESC, order_id DESC
)
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT org_id,
	row_number() OVER (PARTITION BY org_id ORDER BY customer_email),
	customer_name, customer_email, customer_city
FROM latest;

-- Products: one row per name; category by most common spelling,
-- catalog price from the most recent sale.
WITH product_category AS (
	SELECT org_id, product_name, category_name,
		row_number() OVER (
			PARTITION BY org_id, product_name
			ORDER BY count(*) DESC, category_name
		) AS rank
	FROM staging.order_lines_2nf
	GROUP BY org_id, product_name, category_name
),
latest_price AS (
	SELECT DISTINCT ON (l.org_id, l.product_name)
		l.org_id, l.product_name, l.unit_price
	FROM staging.order_lines_2nf l
	JOIN staging.sales_orders o
		ON o.org_id = l.org_id AND o.order_id = l.order_id
	ORDER BY l.org_id, l.product_name, o.order_date DESC, l.order_id DESC
)
INSERT INTO products (org_id, product_id, category_id, name, catalog_price)
SELECT pc.org_id,
	row_number() OVER (PARTITION BY pc.org_id ORDER BY pc.product_name),
	c.category_id,
	pc.product_name,
	lp.unit_price
FROM product_category pc
JOIN categories c ON c.org_id = pc.org_id AND c.name = pc.category_name
JOIN latest_price lp
	ON lp.org_id = pc.org_id AND lp.product_name = pc.product_name
WHERE pc.rank = 1;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT so.org_id, so.order_id, cu.customer_id, so.order_date
FROM staging.sales_orders so
JOIN customers cu
	ON cu.org_id = so.org_id AND cu.email = so.customer_email;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT l.org_id, l.order_id, l.line_no, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN products p ON p.org_id = l.org_id AND p.name = l.product_name;

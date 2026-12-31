-- 0001: the messy spreadsheet, as it arrived.
--
-- One row per order line, with the customer's name, email and city
-- and the product's name, category and price repeated on every row.
-- A few rows put several products in one cell. There is no primary
-- key: a spreadsheet does not have one, which is part of the problem.
--
-- The anomalies this design causes (shown live by compare_designs):
--   update:  Karachi Foods is in "Clifton, Karachi" on old rows and
--            "Karachi" on new ones; fixing the city means finding
--            every row, and someone missed some.
--   insert:  a new customer or product cannot be recorded until
--            they appear on a sale.
--   delete:  deleting a customer's last order deletes the customer.
--   spelling: one product sits in both "Grocery" and "Groceries",
--            and one customer's name is spelled two ways.
--
-- org_id is the company that owns the row (the tenant from step 04).
-- The sample year belongs to the demo company; scripts/seed-company
-- copies it into a signed-in user's own company.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
	org_id text NOT NULL,
	order_id integer NOT NULL,
	order_date date NOT NULL,
	customer_name text NOT NULL,
	customer_email text NOT NULL,
	customer_city text NOT NULL,
	-- Usually one product. On a few rows, several, written the way a
	-- person writes them in a cell: 'Rice (2 x 1450.00) + Oil (1 x 2100.00)'.
	product_name text NOT NULL,
	category_name text,
	quantity integer,
	unit_price numeric(12, 2),
	line_total numeric(12, 2) NOT NULL
);

CREATE INDEX flat_sales_org_idx ON staging.flat_sales (org_id);

-- A year of realistic sales, generated deterministically so every
-- fresh branch gets exactly the same spreadsheet: 96 orders across
-- 2025, 1-3 lines each, prices rising 8% from July (which is why
-- the same product legitimately has two sale prices).
WITH customers (n, name, email, city) AS (
	VALUES
		(1, 'Karachi Foods', 'ali@karachifoods.example', 'Karachi'),
		(2, 'Lahore Mart', 'sana@lahoremart.example', 'Lahore'),
		(3, 'Islamabad Grocers', 'omar@isbgrocers.example', 'Islamabad'),
		(4, 'Faisalabad Stores', 'rabia@fsdstores.example', 'Faisalabad'),
		(5, 'Multan Wholesale', 'bilal@multanwholesale.example', 'Multan'),
		(6, 'Peshawar Traders', 'usman@peshawartraders.example', 'Peshawar'),
		(7, 'Rawalpindi Retail', 'hira@rwp-retail.example', 'Rawalpindi'),
		(8, 'Hyderabad Supplies', 'kamran@hydsupplies.example', 'Hyderabad'),
		(9, 'Clifton Corner Shop', 'zainab@cliftoncorner.example', 'Karachi'),
		(10, 'Gulberg General Store', 'ahmed@gulbergstore.example', 'Lahore'),
		(11, 'DHA Daily Needs', 'fatima@dhadaily.example', 'Karachi'),
		(12, 'Bahria Mini Mart', 'hassan@bahriamart.example', 'Islamabad')
),
products (n, name, category, base_price) AS (
	VALUES
		(1, 'Basmati Rice 5kg', 'Grocery', 1450.00),
		(2, 'Cooking Oil 3L', 'Grocery', 2100.00),
		(3, 'Sugar 5kg', 'Grocery', 650.00),
		(4, 'Tea Leaves 500g', 'Grocery', 890.00),
		(5, 'Flour 10kg', 'Grocery', 1250.00),
		(6, 'Cola 1.5L (pack of 6)', 'Beverages', 780.00),
		(7, 'Mineral Water 19L', 'Beverages', 350.00),
		(8, 'Orange Juice 1L', 'Beverages', 420.00),
		(9, 'Potato Chips (box of 24)', 'Snacks', 960.00),
		(10, 'Biscuits (carton)', 'Snacks', 720.00),
		(11, 'Chocolate Bar (box of 30)', 'Snacks', 1350.00),
		(12, 'Dish Soap 1L', 'Cleaning', 380.00),
		(13, 'Floor Cleaner 3L', 'Cleaning', 640.00),
		(14, 'Detergent 4kg', 'Cleaning', 1580.00),
		(15, 'Shampoo 400ml', 'Personal Care', 720.00),
		(16, 'Soap (pack of 12)', 'Personal Care', 540.00)
),
orders AS (
	SELECT
		i AS order_id,
		DATE '2025-01-03' + ((i * 37) % 360) AS order_date,
		1 + ((i * 7) % 12) AS customer_n,
		1 + (i % 3) AS line_count
	FROM generate_series(1, 96) AS i
),
lines AS (
	SELECT
		o.order_id,
		o.order_date,
		o.customer_n,
		1 + ((o.order_id * 5 + line * 3) % 16) AS product_n,
		1 + ((o.order_id + line) % 6) AS quantity
	FROM orders o
	CROSS JOIN LATERAL generate_series(1, o.line_count) AS line
)
INSERT INTO staging.flat_sales (
	org_id, order_id, order_date, customer_name, customer_email,
	customer_city, product_name, category_name, quantity, unit_price, line_total
)
SELECT
	'demo-company',
	l.order_id,
	l.order_date,
	c.name,
	c.email,
	c.city,
	p.name,
	p.category,
	l.quantity,
	round(p.base_price * CASE WHEN l.order_date >= DATE '2025-07-01' THEN 1.08 ELSE 1 END, 2),
	round(l.quantity * p.base_price * CASE WHEN l.order_date >= DATE '2025-07-01' THEN 1.08 ELSE 1 END, 2)
FROM lines l
JOIN customers c ON c.n = l.customer_n
JOIN products p ON p.n = l.product_n;

-- The messy rows a real spreadsheet accumulates. Same customer, old
-- city and old name spelling; one product under a misspelled
-- category; and orders where several products share one cell.
INSERT INTO staging.flat_sales (
	org_id, order_id, order_date, customer_name, customer_email,
	customer_city, product_name, category_name, quantity, unit_price, line_total
) VALUES
	('demo-company', 9001, '2025-02-10', 'Karachi Food', 'ali@karachifoods.example', 'Clifton, Karachi', 'Basmati Rice 5kg', 'Grocery', 4, 1450.00, 5800.00),
	('demo-company', 9001, '2025-02-10', 'Karachi Food', 'ali@karachifoods.example', 'Clifton, Karachi', 'Cooking Oil 3L', 'Groceries', 2, 2100.00, 4200.00),
	('demo-company', 9002, '2025-03-15', 'Karachi Foods', 'ali@karachifoods.example', 'Clifton, Karachi', 'Cooking Oil 3L', 'Groceries', 3, 2100.00, 6300.00),
	('demo-company', 9003, '2025-09-20', 'Karachi Foods', 'ali@karachifoods.example', 'Karachi', 'Basmati Rice 5kg', 'Grocery', 5, 1566.00, 7830.00),
	('demo-company', 9101, '2025-04-05', 'Lahore Mart', 'sana@lahoremart.example', 'Lahore', 'Basmati Rice 5kg (2 x 1450.00) + Cooking Oil 3L (1 x 2100.00)', NULL, 3, NULL, 5000.00),
	('demo-company', 9102, '2025-08-12', 'Islamabad Grocers', 'omar@isbgrocers.example', 'Islamabad', 'Tea Leaves 500g (3 x 961.20) + Sugar 5kg (2 x 702.00)', NULL, 5, NULL, 4287.60),
	('demo-company', 9103, '2025-11-02', 'Karachi Foods', 'ali@karachifoods.example', 'Karachi', 'Detergent 4kg (1 x 1706.40) + Dish Soap 1L (4 x 410.40)', NULL, 5, NULL, 3348.00);

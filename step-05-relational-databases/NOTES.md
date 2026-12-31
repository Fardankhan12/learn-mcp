Live MCP URL: https://learn-mcp-step-05.khanfardan7792.workers.dev/mcp

# Step 05 — Relational Databases and Normal Forms with Neon

The step 04 server with the KV notes replaced by a real sales
database design: a messy flat spreadsheet normalized step by step
to 3NF, with read-only tools over it. Auth stays in D1
(`learn-mcp-step-05-auth`); business data belongs in Neon Postgres.

## Design walkthrough

- `db/migrations/0001_staging_flat_sales.sql` — `staging.flat_sales`:
  one row per order line, repeating customer name/email/city and
  product name/category/price, including multi-product cells. This
  is where update/insert/delete anomalies live (one customer, two
  city spellings; one product, two prices).
- `0002_first_normal_form.sql` — one value per cell, no repeating
  groups: multi-product cells split into separate lines.
- `0003_second_normal_form.sql` — facts that depend on part of the
  key move out: customer facts to `customers`, product facts to
  `products`, order facts to `orders`, line facts stay in
  `order_items`.
- `0004_third_normal_form.sql` — no fact depends on another non-key
  column: category name moves to `categories`, city lives once on
  the customer. Final tables: `customers`, `categories`,
  `products`, `orders`, `order_items`, every row owned by `org_id`
  (the company from step 04) with the company inside every key and
  foreign key, plus NOT NULL / CHECK / UNIQUE constraints.
- Copy kept on purpose: `unit_price` on `order_items` — the price
  at the time of sale must not change when the catalog price does.

```mermaid
erDiagram
  customers ||--o{ orders : places
  orders ||--|{ order_items : contains
  products ||--o{ order_items : "sold as"
  categories ||--o{ products : groups
```

## Tools (all read-only, fixed SQL, company-scoped)

- `describe_schema` — tables, columns, keys, row counts for the
  signed-in user's company.
- `answer_business_question` — enum of ten named questions
  (monthly_revenue, top_products, best_customers, ...), each a
  fixed parameterized query. The model never writes SQL.
- `compare_designs` — same question against `staging.flat_sales`
  and the normalized tables, showing the anomalies.
- `list_company_members` — carried over from step 04.

## Verified 2026-12-31

- Typecheck pass; Vitest 4/4; `npm run test:db` (PGlite, real
  Postgres locally) applied all four migrations and verified all
  ten questions and five comparisons. Demo company: 12 customers,
  16 products, 102 orders, 202 order items, total revenue
  682,719.2 — flat and normalized totals match.
- Worker deployed: https://learn-mcp-step-05.khanfardan7792.workers.dev
  Unauthenticated `POST /mcp` returns 401 with discovery metadata.

## Still pending (honest status)

- Neon project `stockroom-step-05`, branch `step-05` (never
  auto-delete) created 2027-01-01; `DATABASE_URL` set as Worker
  secret; all four migrations applied to Neon (demo company:
  102 orders, 12 customers, 202 order items). Seeding a signed-in
  user's own company (`db:seed` with their org id) happens after
  first sign-in, before the screenshots.
- `claude.png` / `chatgpt.png` screenshots (logged-in browser).
- Reflection in my own words.

## Reflection

<!-- TODO (Fardan, in your own words — three lines) -->

## Evidence (2027-01-01)
- claude.png: Claude connector, schema (12 customers, 102 orders, 202 order items) + monthly_revenue.
- chatgpt.png: ChatGPT connector, same schema and revenue.
- Org seeded from demo year (102 orders, 12 customers) before screenshots.

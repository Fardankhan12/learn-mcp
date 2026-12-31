import { expect, it } from "vite-plus/test";
import { decodeCursor, encodeCursor, ValidationError } from "../src/orders.ts";

// Cursor round-trip and refusal of cursors this server never
// issued. The SQL behind list_orders / get_sales_summary /
// create_order, row-level security and the data matrix are
// verified against real Postgres by npm run test:db
// (scripts/verify-local.ts).

it("round-trips a pagination cursor", () => {
	const cursor = { d: "2025-12-25", o: 9102 };
	expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
});

it("rejects a cursor it did not issue with a recoverable error", () => {
	for (const bad of ["not-a-cursor", "", "eyJ4IjoxfQ"]) {
		expect(() => decodeCursor(bad)).toThrow(ValidationError);
		expect(() => decodeCursor(bad)).toThrow(/Start again without a cursor/);
	}
});

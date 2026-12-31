import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

async function callTool(
	name: string,
	args: Record<string, unknown>,
): Promise<string> {
	const response = await exports.default.fetch("https://example.com/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: name,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
	expect(response.status).toBe(200);
	return response.text();
}

it("creates, lists, gets and deletes a note", async () => {
	const created = await callTool("create_note", {
		account: "Karachi Foods",
		text: "Called Ali, wants a price list on Friday",
		tag: "call",
	});
	expect(created).toContain("Karachi Foods");
	const idMatch = created.match(/Note ([a-f0-9]{8}) for/);
	expect(idMatch).not.toBeNull();
	const id = idMatch![1];

	const listed = await callTool("list_notes", { account: "Karachi Foods" });
	expect(listed).toContain(id);

	const got = await callTool("get_note", { id });
	expect(got).toContain("price list on Friday");

	const deleted = await callTool("delete_note", { id });
	expect(deleted).toContain(`Deleted note ${id}`);

	const missing = await callTool("get_note", { id });
	expect(missing).toContain("list_notes");
});

it("returns a recoverable error for an unknown id", async () => {
	const body = await callTool("get_note", { id: "nope1234" });
	expect(body).toContain("No note with id");
	expect(body).toContain("list_notes");
});

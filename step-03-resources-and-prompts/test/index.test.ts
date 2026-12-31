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

async function rpc(method: string, params: Record<string, unknown>): Promise<string> {
	const response = await exports.default.fetch("https://example.com/mcp", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }),
	});
	expect(response.status).toBe(200);
	return response.text();
}

it("publishes notes as resources and offers summarize_notes", async () => {
	const templates = await rpc("resources/templates/list", {});
	expect(templates).toContain("note://{id}");

	const created = await callTool("create_note", {
		account: "Lahore Traders",
		text: "Visited the warehouse, wants a weekly summary",
		tag: "visit",
	});
	const id = created.match(/Note ([a-f0-9]{8}) for/)![1];

	const listed = await rpc("resources/list", {});
	expect(listed).toContain(`note://${id}`);
	expect(listed).toContain("Lahore Traders");

	const read = await rpc("resources/read", { uri: `note://${id}` });
	expect(read).toContain("weekly summary");

	const missing = await rpc("resources/read", { uri: "note://nope1234" });
	expect(missing).toContain("nope1234");

	const prompts = await rpc("prompts/list", {});
	expect(prompts).toContain("summarize_notes");

	const withTag = await rpc("prompts/get", {
		name: "summarize_notes",
		arguments: { tag: "visit" },
	});
	expect(withTag).toContain('tagged \\"visit\\"');
	expect(withTag).toContain("list_notes");

	const withoutTag = await rpc("prompts/get", {
		name: "summarize_notes",
		arguments: {},
	});
	expect(withoutTag).toContain("Summarize my Stockroom account notes.");

	await callTool("delete_note", { id });
	const afterDelete = await rpc("resources/list", {});
	expect(afterDelete).not.toContain(`note://${id}`);
});

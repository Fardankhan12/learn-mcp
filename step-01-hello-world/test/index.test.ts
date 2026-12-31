import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

async function callGreet(name: string): Promise<string> {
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
			params: { name: "greet", arguments: { name } },
		}),
	});
	expect(response.status).toBe(200);
	return response.text();
}

it("answers greet with the caller's own name", async () => {
	const body = await callGreet("Fardan");
	expect(body).toContain("Hello, Fardan!");
});

it("keeps no state between 20 concurrent greet calls", async () => {
	const names = Array.from({ length: 20 }, (_, i) => `Person${i}`);
	const bodies = await Promise.all(names.map((name) => callGreet(name)));
	bodies.forEach((body, i) => {
		expect(body).toContain(`Hello, Person${i}!`);
	});
});

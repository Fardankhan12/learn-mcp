import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Stockroom Step 01: proof that a customer can reach our server
// from Claude and ChatGPT. Two small tools, no auth yet, no state.

function createServer(): McpServer {
	const server = new McpServer({
		name: "stockroom-hello",
		version: "1.0.0",
	});

	server.registerTool(
		"greet",
		{
			description:
				"Greet a person by name. Use this when the user asks to be greeted or wants a hello message for someone.",
			inputSchema: z.object({
				name: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.describe("The name of the person to greet"),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ name }) => ({
			content: [
				{
					type: "text" as const,
					text: `Hello, ${name}! Stockroom's remote MCP server is live and reachable.`,
				},
			],
		}),
	);

	server.registerTool(
		"get_time",
		{
			description:
				"Return the current date and time, optionally in a given IANA timezone such as Asia/Karachi. Use this when the user asks what time it is now.",
			inputSchema: z.object({
				timezone: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.optional()
					.describe("Optional IANA timezone, for example Asia/Karachi"),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ timezone }) => {
			const zone = timezone ?? "UTC";
			try {
				const formatted = new Intl.DateTimeFormat("en-GB", {
					timeZone: zone,
					dateStyle: "full",
					timeStyle: "long",
				}).format(new Date());
				return {
					content: [
						{
							type: "text" as const,
							text: `Current time in ${zone}: ${formatted}`,
						},
					],
				};
			} catch {
				return {
					isError: true,
					content: [
						{
							type: "text" as const,
							text: `Unknown timezone "${zone}". Try an IANA name such as Asia/Karachi or Europe/London.`,
						},
					],
				};
			}
		},
	);

	return server;
}

// Handler created once at module level; it holds no request data.
// The factory builds a fresh McpServer for every request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
	async fetch(
		request: Request,
		env: unknown,
		ctx: ExecutionContext,
	): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/") {
			return Response.json({
				service: "stockroom-hello",
				mcp: "/mcp",
				tools: ["greet", "get_time"],
			});
		}
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler;

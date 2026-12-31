import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Stockroom Step 02: account notes for sales reps.
// Tools are designed so the model picks the right one: names use the
// words reps use, descriptions say when to use each tool, schemas are
// tight, reads and writes are separate tools with honest annotations.
// Notes live in Workers KV (binding NOTES), never in Worker memory,
// because Cloudflare may run many copies of this Worker and a note
// written by one copy must be readable by the next.

interface Note {
	id: string;
	account: string;
	text: string;
	tag: string;
	createdAt: string;
}

const noteSchema = z.object({
	id: z.string(),
	account: z.string(),
	text: z.string(),
	tag: z.string(),
	createdAt: z.string(),
});

function noteText(note: Note): string {
	return `Note ${note.id} for ${note.account} [${note.tag}] (${note.createdAt}): ${note.text}`;
}

function notFound(id: string) {
	return {
		isError: true,
		content: [
			{
				type: "text" as const,
				text: `No note with id "${id}" exists. Call list_notes to see the notes and their ids, then try again with an id from that list.`,
			},
		],
		structuredContent: { error: "note_not_found", id },
	};
}

function createServer(env: { NOTES: KVNamespace }): McpServer {
	const server = new McpServer({
		name: "stockroom-notes",
		version: "1.0.0",
	});

	server.registerTool(
		"list_notes",
		{
			description:
				"List account notes for Stockroom customers, newest first. Use this when the user asks what notes exist, what was said about an account, or wants an overview before reading one note in full. Optionally filter to one account name.",
			inputSchema: z.object({
				account: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.optional()
					.describe(
						"Optional exact account name to filter by, for example Karachi Foods",
					),
				limit: z
					.number()
					.int()
					.min(1)
					.max(50)
					.optional()
					.describe("Maximum notes to return, 1 to 50, default 20"),
			}),
			outputSchema: z.object({
				notes: z.array(noteSchema),
				count: z.number(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ account, limit }) => {
			const listed = await env.NOTES.list({ prefix: "note:" });
			const notes: Note[] = [];
			for (const key of listed.keys) {
				const raw = await env.NOTES.get(key.name);
				if (!raw) continue;
				const note = JSON.parse(raw) as Note;
				if (account && note.account !== account) continue;
				notes.push(note);
			}
			notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
			const page = notes.slice(0, limit ?? 20);
			return {
				content: [
					{
						type: "text" as const,
						text:
							page.length === 0
								? account
									? `No notes for account "${account}" yet. Use create_note to add the first one.`
									: "No notes yet. Use create_note to add the first one."
								: page.map(noteText).join("\n"),
					},
				],
				structuredContent: { notes: page, count: page.length },
			};
		},
	);

	server.registerTool(
		"get_note",
		{
			description:
				"Get one account note by its id, with its full text. Use this when the user asks about a specific note and you already have its id from list_notes or create_note.",
			inputSchema: z.object({
				id: z
					.string()
					.trim()
					.min(1)
					.max(64)
					.describe("The note id, as returned by list_notes or create_note"),
			}),
			outputSchema: z.object({ note: noteSchema }),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ id }) => {
			const raw = await env.NOTES.get(`note:${id}`);
			if (!raw) return notFound(id);
			const note = JSON.parse(raw) as Note;
			return {
				content: [{ type: "text" as const, text: noteText(note) }],
				structuredContent: { note },
			};
		},
	);

	server.registerTool(
		"create_note",
		{
			description:
				"Create a new account note for a Stockroom customer, for example after a sales call. Use this when the user wants to save, add or record a note about an account. Returns the new note with its id.",
			inputSchema: z.object({
				account: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.describe("Customer account name, for example Karachi Foods"),
				text: z
					.string()
					.trim()
					.min(1)
					.max(1000)
					.describe(
						"The note itself, one or two lines, for example: Called Ali, wants a price list on Friday",
					),
				tag: z
					.enum(["call", "visit", "order", "complaint", "other"])
					.optional()
					.describe("Kind of note, default other"),
			}),
			outputSchema: z.object({ note: noteSchema }),
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ account, text, tag }) => {
			const note: Note = {
				id: crypto.randomUUID().slice(0, 8),
				account,
				text,
				tag: tag ?? "other",
				createdAt: new Date().toISOString(),
			};
			await env.NOTES.put(`note:${note.id}`, JSON.stringify(note));
			return {
				content: [
					{
						type: "text" as const,
						text: `Saved. ${noteText(note)}`,
					},
				],
				structuredContent: { note },
			};
		},
	);

	server.registerTool(
		"delete_note",
		{
			description:
				"Delete one account note permanently by its id. Use this only when the user explicitly asks to delete or remove a note. This cannot be undone.",
			inputSchema: z.object({
				id: z
					.string()
					.trim()
					.min(1)
					.max(64)
					.describe("The note id to delete, as returned by list_notes"),
			}),
			outputSchema: z.object({ deleted: z.string() }),
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ id }) => {
			const raw = await env.NOTES.get(`note:${id}`);
			if (!raw) return notFound(id);
			await env.NOTES.delete(`note:${id}`);
			return {
				content: [
					{ type: "text" as const, text: `Deleted note ${id}.` },
				],
				structuredContent: { deleted: id },
			};
		},
	);

	return server;
}


export default {
	async fetch(
		request: Request,
		env: { NOTES: KVNamespace },
		ctx: ExecutionContext,
	): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/") {
			return Response.json({
				service: "stockroom-notes",
				mcp: "/mcp",
				tools: ["list_notes", "get_note", "create_note", "delete_note"],
			});
		}
		const handler = createMcpHandler(() => createServer(env), {
			route: "/mcp",
		});
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<{ NOTES: KVNamespace }>;

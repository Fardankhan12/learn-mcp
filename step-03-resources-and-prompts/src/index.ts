import {
	McpServer,
	ResourceNotFoundError,
	ResourceTemplate,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Stockroom Step 03: account notes for sales reps, reachable all
// three MCP ways. Tools (step 02) are chosen by the model, each note
// is also a resource at note://{id} that the app or user can attach,
// and summarize_notes is a prompt the user picks. Same KV data
// behind all three, so they can never disagree.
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

async function allNotes(env: { NOTES: KVNamespace }): Promise<Note[]> {
	const listed = await env.NOTES.list({ prefix: "note:" });
	const notes: Note[] = [];
	for (const key of listed.keys) {
		const raw = await env.NOTES.get(key.name);
		if (raw) notes.push(JSON.parse(raw) as Note);
	}
	notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	return notes;
}

function createServer(
	env: { NOTES: KVNamespace },
	onResourcesChanged?: () => void,
): McpServer {
	const server = new McpServer(
		{ name: "stockroom-notes", version: "1.1.0" },
		{
			capabilities: {
				resources: { listChanged: true },
				prompts: { listChanged: true },
			},
		},
	);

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
			const notes = (await allNotes(env)).filter(
				(note) => !account || note.account === account,
			);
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
			onResourcesChanged?.();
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
			onResourcesChanged?.();
			return {
				content: [
					{ type: "text" as const, text: `Deleted note ${id}.` },
				],
				structuredContent: { deleted: id },
			};
		},
	);

	// Resources: the app or user chooses to attach a note, so each
	// note gets a stable address. The template covers every note;
	// its list callback enumerates the notes that exist right now.
	server.registerResource(
		"note",
		new ResourceTemplate("note://{id}", {
			list: async () => ({
				resources: (await allNotes(env)).map((note) => ({
					uri: `note://${note.id}`,
					name: `note-${note.id}`,
					title: `${note.account} note [${note.tag}]`,
					description: note.text,
					mimeType: "text/plain",
				})),
			}),
		}),
		{
			title: "Account note",
			description:
				"One Stockroom account note by id, for example note://a1b2c3d4. Attach it to a chat when the user wants that note in context.",
			mimeType: "text/plain",
		},
		async (uri, variables) => {
			const id = String(variables.id);
			const raw = await env.NOTES.get(`note:${id}`);
			if (!raw) {
				throw new ResourceNotFoundError(
					uri.href,
					`No note with id "${id}" exists. List resources or call list_notes to see valid note ids.`,
				);
			}
			const note = JSON.parse(raw) as Note;
			return {
				contents: [
					{ uri: uri.href, mimeType: "text/plain", text: noteText(note) },
				],
			};
		},
	);

	// Prompt: the user picks this ready-made request. It returns
	// messages, not a summary: the model in the host app does the
	// summarizing, using the tools and resources above.
	server.registerPrompt(
		"summarize_notes",
		{
			title: "Summarize my notes",
			description:
				"Summarize Stockroom account notes, optionally only notes with one tag (call, visit, order, complaint or other).",
			argsSchema: z.object({
				tag: z
					.enum(["call", "visit", "order", "complaint", "other"])
					.optional()
					.describe("Optional tag to summarize only notes of this kind"),
			}),
		},
		({ tag }) => ({
			messages: [
				{
					role: "user" as const,
					content: {
						type: "text" as const,
						text: [
							tag
								? `Summarize my Stockroom account notes tagged "${tag}".`
								: "Summarize my Stockroom account notes.",
							"First call the list_notes tool to see the notes" +
								(tag
									? `, keep only the ones tagged "${tag}",`
									: "") +
								" and read any note you need in full with get_note or its note://{id} resource.",
							"Group the summary by account, keep it short, and cite each note by its id (note://{id}).",
							"Use only what the notes say: do not invent accounts, dates or promises.",
							"If there are no matching notes, say so plainly.",
						].join("\n"),
					},
				},
			],
		}),
	);

	return server;
}


// One handler for the life of this Worker isolate. Its notify
// controls publish resources/list_changed only to clients holding
// an open subscriptions/listen stream on this same handler, so a
// fresh handler per request (as in step 02) would notify nobody.
// Clients without an open stream simply list resources again,
// which is fine here. The KV binding is the same on every request,
// so capturing the first request's env is safe.
let handler: ReturnType<typeof createMcpHandler> | undefined;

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
				resources: ["note://{id}"],
				prompts: ["summarize_notes"],
			});
		}
		handler ??= createMcpHandler(
			() => createServer(env, () => handler?.notify.resourcesChanged()),
			{ route: "/mcp" },
		);
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<{ NOTES: KVNamespace }>;

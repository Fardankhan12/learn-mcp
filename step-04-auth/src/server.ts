import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env } from "./env.ts";

// The step 03 notes server, now per-user. Every KV key is prefixed
// with the company and the owner taken from the verified token:
//   org:<orgId>:user:<userId>:note:<noteId>
// Listing reads only that prefix, and get/delete build the key from
// the caller's own prefix, so another user's note id simply does not
// exist under it. No tool takes a company or user id as an argument.

export interface Identity {
	userId: string;
	orgId: string;
	role: string;
	scopes: ReadonlySet<string>;
}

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
				text: `No note with id "${id}" exists in your notes. Call list_notes to see your notes and their ids, then try again with an id from that list.`,
			},
		],
		structuredContent: { error: "note_not_found", id },
	};
}

export function createServer(env: Env, identity: Identity): McpServer {
	const prefix = `org:${identity.orgId}:user:${identity.userId}:note:`;
	const keyFor = (id: string) => `${prefix}${id}`;

	async function ownNotes(): Promise<Note[]> {
		const listed = await env.NOTES.list({ prefix });
		const notes: Note[] = [];
		for (const key of listed.keys) {
			const raw = await env.NOTES.get(key.name);
			if (raw) notes.push(JSON.parse(raw) as Note);
		}
		notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
		return notes;
	}

	const server = new McpServer(
		{ name: "stockroom-notes", version: "1.2.0" },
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
				"List your own account notes for Stockroom customers, newest first. Use this when the user asks what notes exist, what was said about an account, or wants an overview before reading one note in full. Optionally filter to one account name. You only ever see notes you created in the company you connected with.",
			inputSchema: z.object({
				account: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.optional()
					.describe("Optional exact account name to filter by, for example Karachi Foods"),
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
			const notes = (await ownNotes()).filter((note) => !account || note.account === account);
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
				"Get one of your own account notes by its id, with its full text. Use this when the user asks about a specific note and you already have its id from list_notes or create_note.",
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
			const raw = await env.NOTES.get(keyFor(id));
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
				"Create a new account note for a Stockroom customer, for example after a sales call. Use this when the user wants to save, add or record a note about an account. The note belongs to the signed-in user in the company they connected with. Returns the new note with its id.",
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
			await env.NOTES.put(keyFor(note.id), JSON.stringify(note));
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
				"Delete one of your own account notes permanently by its id. Use this only when the user explicitly asks to delete or remove a note. This cannot be undone.",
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
			const raw = await env.NOTES.get(keyFor(id));
			if (!raw) return notFound(id);
			await env.NOTES.delete(keyFor(id));
			return {
				content: [{ type: "text" as const, text: `Deleted note ${id}.` }],
				structuredContent: { deleted: id },
			};
		},
	);

	// Admin-only: shows the role check at work. The role was looked up
	// in the membership table for this request (index.ts), so a demotion
	// takes effect on the very next call. A member gets a clear
	// 403-style error, not a re-authorization challenge: no consent can
	// change their role, so asking again would loop.
	server.registerTool(
		"list_company_members",
		{
			description:
				"List the members of the company you connected with, with their roles. Admins only. Use this when the user asks who is in their company or team.",
			inputSchema: z.object({}),
			outputSchema: z.object({
				members: z.array(
					z.object({
						name: z.string(),
						email: z.string(),
						role: z.string(),
					}),
				),
				count: z.number(),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async () => {
			if (identity.role !== "owner" && identity.role !== "admin") {
				return {
					isError: true,
					content: [
						{
							type: "text" as const,
							text: "403 Forbidden: only a company admin can see the member list. Ask an admin of your company.",
						},
					],
					structuredContent: {
						error: "forbidden",
						members: [],
						count: 0,
					},
				};
			}
			const { results } = await env.DB.prepare(
				`SELECT "user"."name" AS name, "user"."email" AS email, "member"."role" AS role
				 FROM "member" JOIN "user" ON "user"."id" = "member"."userId"
				 WHERE "member"."organizationId" = ?
				 ORDER BY "member"."createdAt"`,
			)
				.bind(identity.orgId)
				.all<{ name: string; email: string; role: string }>();
			return {
				content: [
					{
						type: "text" as const,
						text: results.map((m) => `${m.name} <${m.email}> — ${m.role}`).join("\n"),
					},
				],
				structuredContent: { members: results, count: results.length },
			};
		},
	);

	server.registerResource(
		"note",
		new ResourceTemplate("note://{id}", {
			list: async () => ({
				resources: (await ownNotes()).map((note) => ({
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
				"One of your own Stockroom account notes by id, for example note://a1b2c3d4. Attach it to a chat when the user wants that note in context.",
			mimeType: "text/plain",
		},
		async (uri, variables) => {
			const id = String(variables.id);
			const raw = await env.NOTES.get(keyFor(id));
			if (!raw) {
				throw new ResourceNotFoundError(
					uri.href,
					`No note with id "${id}" exists in your notes. List resources or call list_notes to see valid note ids.`,
				);
			}
			const note = JSON.parse(raw) as Note;
			return {
				contents: [{ uri: uri.href, mimeType: "text/plain", text: noteText(note) }],
			};
		},
	);

	server.registerPrompt(
		"summarize_notes",
		{
			title: "Summarize my notes",
			description:
				"Summarize your own Stockroom account notes, optionally only notes with one tag (call, visit, order, complaint or other).",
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
								(tag ? `, keep only the ones tagged "${tag}",` : "") +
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

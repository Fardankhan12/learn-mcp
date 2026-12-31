Live MCP URL: https://learn-mcp-step-02.khanfardan7792.workers.dev/mcp

# Step 02 — Designing Good Tools

Stockroom's first feature is account notes for its customers' sales
reps. This step replaces the step 01 demo tools with a notes
toolset the model calls correctly: names reps use, descriptions
that say when to use each tool, tight schemas, structured output,
honest annotations and recoverable errors.

## What I built

- `list_notes` — list account notes, newest first, optional exact
  account filter and limit. Read-only.
- `get_note` — one note by id, full text. Read-only.
- `create_note` — save a note for an account, with a tag enum
  (`call`, `visit`, `order`, `complaint`, `other`). Not read-only,
  not destructive, not idempotent: each call adds a new note.
- `delete_note` — delete one note permanently by id.
  `destructiveHint: true`, so the host can confirm first.

Notes are stored in Workers KV (namespace
`learn-mcp-step-02-notes`, binding `NOTES`), not in Worker memory:
Cloudflare may run many copies of the Worker, and a note written
by one copy must be readable by the next. KV is eventually
consistent, which is fine for notes; business data moves to
Postgres in step 05.

Each tool returns structured content beside a short text summary.
Errors are recoverable: an unknown id returns "No note with id X.
Call list_notes to see the notes and their ids, then try again",
instead of throwing.

`BAD-VS-GOOD.md` compares a deliberately bad `manage` tool
(`src/bad-design-example.ts`, not registered) with this design.

## How to run, test and deploy

```bash
npm ci
npm run typecheck   # cf workers types && tsc
npm test            # Vitest with Cloudflare's plugin
npx cf deploy       # deploys Worker learn-mcp-step-02
```

Tests create, list, get and delete a note through the MCP
endpoint, and check the unknown-id error tells the model to call
`list_notes`. Typecheck passes, tests 2/2 pass.

## Evidence

- Live check: `tools/list` returns the four notes tools with
  schemas and annotations; `create_note` saved a Karachi Foods
  note to KV and returned it as structured content.
- `claude.jpg` — Claude screenshot (1 Jan 2027): created Karachi
  Foods call note 1463e771 and listed 2 notes.
- `chatgpt.jpg` — ChatGPT screenshot (1 Jan 2027): listed the
  same 2 Karachi Foods notes via the connector.

Selection prompts to try, without naming any tool:

1. Save a note: called Ali at Karachi Foods, wants a price list
   on Friday.
2. What notes do we have about Karachi Foods?
3. Show me that note in full.
4. Delete that note.
5. What have the reps recorded lately?

## Reflection

- What I learned: the model chooses tools from names,
  descriptions and schemas only, so tool design is the interface;
  separate read and write tools let hosts confirm only what is
  destructive.
- What was hard: the stateless handler factory does not receive
  the Worker env, so the handler is created in `fetch` where the
  KV binding is in scope, while still building a fresh server per
  request.
- What I will learn next on my own: resources and prompts, the
  other two MCP primitives (step 03).

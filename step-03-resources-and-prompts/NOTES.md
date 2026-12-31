Live MCP URL: https://learn-mcp-step-03.khanfardan7792.workers.dev/mcp

# Step 03 — Resources and Prompts

The step 02 notes server, now reachable all three MCP ways: the
same KV notes behind tools, resources and one prompt, so the three
can never disagree.

## The three primitives, and who controls each

- **Tools** — the **model** chooses. `list_notes`, `get_note`,
  `create_note`, `delete_note` from step 02, unchanged.
- **Resources** — the **app or user** chooses to attach data at a
  fixed address. Each note is `note://{id}`.
- **Prompts** — the **user** picks a ready-made request from a
  menu. `summarize_notes`, with an optional `tag` argument.

## What I built

- `note://{id}` resource template (`registerResource` +
  `ResourceTemplate`): `resources/templates/list` shows the
  template, `resources/list` enumerates every note in KV (title
  "Karachi Foods note [call]", description is the note text),
  `resources/read` returns the note text as `text/plain`. An
  unknown id throws `ResourceNotFoundError` naming the id and
  pointing at `list_notes`.
- `summarize_notes` prompt: optional `tag`
  (`call`/`visit`/`order`/`complaint`/`other`). It returns
  messages, not a summary — the host app's model writes the
  summary. The messages tell it to call `list_notes`, keep only
  the requested tag, read full notes with `get_note` or their
  `note://{id}` resource, group by account, cite note ids, and
  invent nothing.
- List-changed notification: `create_note`/`delete_note` call the
  handler's `notify.resourcesChanged()`. That only reaches
  clients holding an open `subscriptions/listen` stream on the
  same handler instance, which is why the handler is now created
  once per Worker isolate instead of per request (step 02 made a
  fresh one each time, which would notify nobody). A client
  without an open stream just lists resources again — fine for
  this step. To watch it locally: hold one curl open on
  `subscriptions/listen` against `npm run dev`, then create a
  note with a second curl and see
  `notifications/resources/list_changed` arrive on the first.
- Own resources for this step, per "Copying a step": Worker
  `learn-mcp-step-03`, KV namespace `learn-mcp-step-03-notes`
  (binding `NOTES`). Step 02 keeps its own Worker and namespace.

## Tool, resource or prompt? (review of the whole server)

- Create/delete a note: **tool**. They change state and the model
  should act when the user asks in their own words; a resource
  is read-only data and a prompt is only a starting message.
- List/get notes: **tool** stays, because the model needs to
  fetch notes mid-conversation without the user attaching
  anything first.
- One note to attach to a chat: **resource**. The rep decides
  "this account's note goes in this chat"; that choice should
  not be left to the model, and the fixed `note://{id}` address
  can be re-read when the chat is reopened.
- Weekly summary request: **prompt** for now — a person starts
  it deliberately and can pass a tag. Nothing needs to move;
  the only overlap (get_note tool vs note resource) is
  deliberate, because who chooses differs.

## Why prompts are rarely used today, and skills (step 10)

Prompts are still in the MCP spec, but few clients surface them
well and the user must remember to open a menu and pick one. A
skill served over MCP (`skill://`, step 10) differs in who picks
it and when it loads: the model loads the skill when the task
needs it, guided by its description, so the procedure travels
with the server and works in clients that never show a prompt
menu. Prompts remain the right shape only when a person must
deliberately start the task themselves.

## How to run, test and deploy

```bash
npm ci
npm run typecheck   # cf workers types && tsc
npm test            # Vitest with Cloudflare's plugin
npx cf deploy       # deploys Worker learn-mcp-step-03
```

Tests cover the step 02 tool flow plus: template listed, note
appears in `resources/list`, `resources/read` returns its text,
unknown resource id errors, `summarize_notes` listed and gotten
with and without a tag, and the note leaves `resources/list`
after deletion. Typecheck passes, tests 3/3 pass.

## Evidence

- Live check against the deployed `/mcp`: `tools/list` returns
  the four notes tools; `resources/templates/list` returns
  `note://{id}`; `create_note` saved Karachi Foods note
  `db7dd6df`; `resources/list` shows `note://db7dd6df`;
  `resources/read` returns its text; `prompts/list` shows
  `summarize_notes` with optional `tag`; `prompts/get` with
  `tag: "call"` and with no tag both return the summary
  messages.
- To try it: in claude.ai / Claude Desktop add the live URL as a
  custom connector, attach the Karachi Foods note resource to a
  chat and ask about it, then run the `summarize_notes` prompt.
  In ChatGPT add it as a custom MCP server and do the same; if a
  client does not show resources or prompts yet, check with the
  MCP Inspector (`resources/list`, `prompts/get`) — the server
  side is verified above.
- `claude.png` / `chatgpt.png` — screenshots of a note attached
  as a resource and the prompt run in Claude and ChatGPT are
  still pending (they need the logged-in browser); they will be
  added with the evidence commit before tagging `step-03-done`.

## Reflection

- What I learned: tools, resources and prompts are the same data
  offered to three different choosers — model, app/user and
  user — and matching the feature to the chooser is the design.
- What was hard: the list-changed notification only reaches
  clients listening on the same handler, so the per-request
  handler from step 02 had to become one handler per isolate.
- What I will learn next on my own: authorization with Better
  Auth and D1 (step 04), so notes become per-user.

## Evidence
- claude.png: Claude connected to Stockroom Step 03, listed and summarized the Karachi Foods note (2027-01-01 PKT).
- chatgpt.png: ChatGPT connected to Stockroom Step 03, listed 1 note and summarized it (2027-01-01 PKT).

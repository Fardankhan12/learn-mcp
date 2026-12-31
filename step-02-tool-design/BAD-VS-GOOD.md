# Bad design vs good design: the notes tools

Bad version (`src/bad-design-example.ts`, not registered): one tool
called `manage` with a free-text `action` and untyped `data`, no
description, no annotations, and errors that just throw.

Good version (`src/index.ts`): four tools named the way reps talk —
`list_notes`, `get_note`, `create_note`, `delete_note` — each
description opens with what it does and when to use it, each input is
a tight Zod schema (required fields, length limits, a tag enum),
reads are separate from writes, and annotations say which tools are
read-only and which one is destructive.

Why the good version gets called correctly more often:

- The model chooses tools from names, descriptions and schemas only.
  `manage` matches no words in "save a note about Karachi Foods";
  `create_note` matches all of them.
- A tight schema fails bad calls early with a clear message the
  model can fix, instead of storing junk or crashing.
- Separate tools let the host allow reads without asking and still
  confirm a delete. One `manage` tool forces asking every time, so
  users learn to click yes without reading.
- Structured content beside a short text summary serves both the
  model and future widgets; a paragraph alone serves neither well.
- A recoverable error ("No note with id X. Call list_notes...")
  tells the model its next step. A thrown "failed" does not.

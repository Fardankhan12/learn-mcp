// Deliberately badly designed version of the notes tool, kept only
// for the comparison in BAD-VS-GOOD.md. It is not registered on the
// server. Problems: vague name the model cannot search for, no
// description saying when to use it, one loose input for every
// action, no annotations, and errors that say nothing recoverable.
//
// server.registerTool(
//   "manage",
//   { inputSchema: z.object({ action: z.string(), data: z.any() }) },
//   async () => { throw new Error("failed"); },
// );
export {};

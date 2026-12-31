Live MCP URL: https://learn-mcp-step-01.khanfardan7792.workers.dev/mcp

# Step 01 — Hello World Remote MCP Server

Stockroom asked for proof that its customers can reach my server from
Claude and ChatGPT. This step is that proof: a small TypeScript MCP
server on Cloudflare Workers with two tools and no sign-in yet.

## What I built

- `greet` — takes a required `name` string and returns a greeting.
- `get_time` — takes an optional IANA `timezone` (for example
  `Asia/Karachi`) and returns the current time there. An unknown
  timezone returns a clear error instead of crashing.
- The server is served at `/mcp` with Cloudflare's stateless
  `createMcpHandler` (from `agents/mcp/server`) and MCP SDK v2
  (`@modelcontextprotocol/server`). The handler is created once at
  module level and its factory builds a fresh `McpServer` for every
  request, so nothing about one request is kept for the next.

## How to run, test and deploy

```bash
npm ci
npm run typecheck   # cf workers types && tsc
npm test            # Vitest with Cloudflare's plugin
npx cf deploy       # deploys Worker learn-mcp-step-01
```

The test sends 20 concurrent `greet` calls with different names and
checks that each response carries its own name. That is how I know
the server keeps no state between requests: if one shared server
instance held request data, names would leak across responses.

## Evidence

- `claude.png` — Claude calling `greet` and `get_time` through the
  Stockroom Step 01 custom connector.
- `chatgpt.png` — ChatGPT calling the same tools through the custom
  MCP server plugin.

## Reflection

- What I learned: a remote MCP server is just HTTPS JSON at one URL;
  Claude and ChatGPT are hosts that connect to it, and each tool
  needs a clear name, description and typed input schema so the
  model can choose it.
- What was hard: deploying from my Windows VM failed because the
  vite-plus native binding could not load there. I deployed from
  Linux instead, authorizing the Cloudflare CLI in the browser,
  and the same code went live unchanged.
- What I will learn next on my own: how to design tools well
  (step 02) — names, descriptions, annotations and errors a model
  can recover from.

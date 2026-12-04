# ADR 0020 — Agent tools written once, offered through WebMCP and an MCP endpoint

**Status:** accepted. **Date:** 2026-12-04.

## Context
A site or application built with Fellow talks to agents in two places: in the browser, where a page can register
tools through WebMCP, and from outside, where an agent connects to an MCP server over HTTP. fellow.run did both by
hand: the home page declared its tools in a plain script, and its Worker answered JSON-RPC itself, with a test to
keep the two lists from drifting. Each application that wanted the same would have written it again.

## Decision
- **One tool format, `AgentTool`**, in the root of `@fellowframework/ask`: name, description, a JSON Schema for the
  arguments, annotations, and a `run` function that returns text or a JSON object. It is plain data, so the same
  module ships to the browser and to the server.
- **Two ways to offer it.** `registerTools(tools)` registers them through WebMCP where the browser has it.
  `createMcpEndpoint({ name, version, tools })` from `@fellowframework/ask/mcp` serves them over Streamable HTTP,
  as a `fetch(request)` handler for Cloudflare Workers, Bun or Deno. An object result goes out as text and as
  `structuredContent`.
- **The endpoint uses the official MCP TypeScript SDK v2** (`createMcpHandler`), as `fellow mcp` does. The SDK
  validates arguments against the JSON Schema (`fromJsonSchema`), negotiates the protocol revision with each client
  and keeps the endpoint stateless. The endpoint adds CORS, since a read-only public server is called from browsers.
- **JSON Schema, not Zod, for these tools.** Zod stays the default for contracts ([ADR 0019](0019-standard-schema-compiled-zod.md)),
  but a tool definition that ships to the browser should not carry a schema library; JSON Schema is what both
  WebMCP and MCP list anyway.
- `searchTool(index)` builds the common case, a search over the sections of a Markdown text; `<fellow-ask>` uses it
  for its own WebMCP tool.

## Consequences
- `@fellowframework/ask` gains a dependency, `@modelcontextprotocol/server`, used only by the `/mcp` entry. The
  element and the root entry still have no dependencies and do not grow by it; the compiled `dist/mcp.js` leaves the
  SDK external, so each runtime resolves its own build of it; in Cloudflare's workerd the SDK validates arguments
  from the JSON Schema without extra configuration (no `nodejs_compat`).
- Clients of the 2025 protocol revisions get each answer as a one-event stream (`text/event-stream`) and must accept
  both `application/json` and `text/event-stream`, as the protocol requires.
- The endpoint does no authentication and no rate limiting: put it behind the platform's limiter (fellow.run uses a
  Cloudflare rate-limit binding) and serve only what is public.
- fellow.run is the reference: one module of site tools, registered on its pages and served at
  https://fellow.run/mcp.

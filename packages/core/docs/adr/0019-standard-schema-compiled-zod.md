# ADR 0019 — Standard Schema contracts, compiled Zod by default

**Status:** accepted. **Date:** 2026-12-04. **Amends:** [ADR 0003](0003-zod-contracts-json-schema.md) (contracts
were coupled to Zod).

## Context
ArkType 3 and Valibot 1 are faster than Zod's runtime parser in published benchmarks, and Valibot ships far less code
to the browser. The question was whether Fellow should replace Zod. Zod 4.6 added `z.compile`, a generated fast path
with the same API that falls back to the runtime parser for anything it cannot model.

## Decision
- **Zod stays the default.** Generators, docs, skills and examples write Zod.
- **Zod schemas are compiled on the server.** `validate()` compiles a Zod schema on its first use (`z.compile`,
  cached per schema), so boot stays cheap. Results are identical to the runtime parser (tested). Compilation uses
  `new Function`, so the browser keeps the runtime parser. `FELLOW_ZOD_COMPILE=0` or `setZodCompile(false)` turns
  it off.
- **Route and page contracts accept any Standard Schema** (`input.params`, `input.query`, `input.body`, route
  `output`): Zod, ArkType, Valibot and others. Page `props` stay a Zod object, because partial reloads validate a
  subset of it (`.partial()`). Events, jobs, workflows, notifications and module config stay Zod.
- **`useForm` accepts any Standard Schema** (or the former `safeParse` shape).
- **JSON Schema** (OpenAPI, MCP tools, agent context) comes from Zod's `toJSONSchema`, or from the Standard JSON
  Schema extension (`~standard.jsonSchema`, built into ArkType; Valibot through `toStandardJsonSchema` from
  `@valibot/to-json-schema`). A schema without it, or one its library cannot represent, becomes `{}`.
- Validation stays synchronous: an asynchronous schema is refused with a clear error.

## Evidence
`bun benchmarks/schemas/run.ts` (results in `benchmarks/schemas/results/`, every round kept), Bun 1.4.4, Zod 4.6.7,
ArkType 3.0.2, Valibot 1.6.0, one Fellow-shaped schema (8 fields, nested object, array, email, uuid, enum). Each
library runs in its own process, in 5 interleaved rounds; each figure is the median. Single 4-core machine: single
route rounds varied by up to ±40%, which is why the median is reported.

| | Zod | Zod compiled | ArkType | Valibot |
|---|---|---|---|---|
| Valid input, validations/s | 0.82 M | 5.2 M | 7.4 M | 1.4 M |
| Invalid input + issues, validations/s | 0.19 M | 0.21 M | 0.49 M | 0.54 M |
| Fellow route (`executeRoute`), valid body, requests/s | 75 k | 99 k | 115 k | 87 k |
| Fellow route, invalid body (422), requests/s | 52 k | 47 k | 60 k | 75 k |
| Define 300 schemas / first validation of each | 47 / 182 ms | 43 / 156 ms | 13 / 81 ms | 7 / 6 ms |
| Browser bundle, gzip | 24.7 KB | 24.7 KB | 123 KB | 1.9 KB |
| `tsc` check, 150 schemas / type instantiations | 0.3 s / 30 k | 0.3 s / 30 k | 1.4 s / 413 k | 0.9 s / 150 k |

- Compiling Zod makes valid-input validation about 6× faster and a whole Fellow route about 33% faster. Invalid
  input gains nothing: building the issues dominates, and the compiled path falls back to the runtime parser.
- Inside a route, the four libraries are within about 50% of each other: the pipeline (request, JSON, context,
  output) dominates, and a real request adds the database, which costs far more than any of them.
- ArkType and Valibot are faster on invalid input and at boot. Valibot is much smaller in the browser; ArkType
  without its build-time precompilation (`@ark/aot`) is much larger.
- ArkType costs about 4× Zod's type-check time and 13× its type instantiations; Valibot about 3× and 5×.

## Why Zod stays the default
Two reasons, performance and compatibility with AI tooling, each measured where it could be.

**Performance where Fellow pays for it.**
- In a route, compiled Zod serves 99 k requests/s with a valid body: ahead of Valibot (87 k) and about 14% behind
  ArkType (115 k). Once the database is part of the request, that gap is noise.
- In the type checker, Zod is the cheapest of the three: 0.3 s for 150 schemas, against 1.4 s for ArkType and 0.9 s
  for Valibot. `fellow check` runs `tsc` on every agent iteration, so this is the cost an agent pays on each
  change, not once per deploy.
- Where Zod loses, it loses openly: ArkType and Valibot are faster on invalid input and at boot, and Valibot ships
  far less to the browser. An application that needs that can switch per route without forking Fellow.

**Compatibility with AI tooling.**
- **Adoption.** On npm, Zod had 438 M downloads in the week of 2026-11-26 to 2026-12-02, against 34.5 M for Valibot
  and 3.1 M for ArkType. Coding agents have seen far more Zod in training and in the docs they read, so Zod is
  what they write by default. Fellow has not measured agent error rates per library; the agent benchmark
  (`benchmarks/agent`) can measure them.
- **MCP.** `fellow mcp` uses the official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`). Its tools take
  any Standard Schema that also implements Standard JSON Schema: Zod 4 and ArkType natively, Valibot through
  `@valibot/to-json-schema`. The SDK itself depends on Zod 4, so with Zod the CLI installs one schema library, not
  two, and the schemas of a contract and of an MCP tool are written the same way. A convenience, not a lock-in.
- **JSON Schema without extra packages.** OpenAPI, MCP tools and agent context consume JSON Schema. Zod 4 emits it
  natively (`z.toJSONSchema`), and so does ArkType; Valibot needs `@valibot/to-json-schema`.

## Consequences
- An application can use ArkType or Valibot for its routes and forms without forking Fellow, and Zod applications
  get faster without changing code.
- `Schema`, `StandardSchemaV1`, `InferInput`, `InferOutput`, `validate` and `ValidationIssue` are exported from
  `@fellowframework/core`. Issue codes from other libraries are their own (`minLength`, `min_length`...).
- The first request to each route pays its compilation once (about 0.5 ms per schema in the benchmark, first validation included).
- ArkType and Valibot are development dependencies of `@fellowframework/core`, for tests only.

## Conditions for reassessment
Profiling a real application shows validation as a significant share of CPU; ArkType's precompilation becomes a
plain Bun plugin without a Node.js CLI; or Zod's compiled path diverges from its runtime parser.

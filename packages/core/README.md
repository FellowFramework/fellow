# @fellowframework/core

> **Save the date — Fellow Framework 1.0.0 Stable launches on March 13, 2027!**
> The countdown is officially on. Jump into the pre-release today, build alongside your AI agents, and help shape the final 1.0.0 contracts — see the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md).

Core of [Fellow Framework](https://fellow.run): contract routes and pages (with opt-in SSR hydration), the request
pipeline, tenant context, PostgreSQL 19 through Bun.SQL with forced row-level security, migrations, queues, workflows,
the auth-protected Web Operations Dashboard (`/__fellow/ops`), Stack Advisor (`@fellowframework/core/stack`),
`FELLOW_MANIFEST` (`@fellowframework/core/manifest`), and the architecture validator. It also carries the framework's
documentation, so agents read the docs of the exact version installed.

```bash
bunx @fellowframework/cli new my-app
```

```ts
import { defineRoute, z } from '@fellowframework/core'

export default defineRoute({
  id: 'records.documents.create',
  method: 'POST',
  path: '/api/records/documents',
  input: { body: z.object({ title: z.string().min(1).max(200) }) },
  output: z.object({ id: z.uuid(), title: z.string() }),
  status: 201,
  access: { permission: 'records.document.create' },
  tenant: 'required',
  handler: ({ input }) => createDocument(input.body),
})
```

The pipeline checks authentication, the permission and the tenant, validates input and output, and runs the
handler inside the tenant's context. The same contract becomes OpenAPI 3.2.1, the typed client and agent context.

## FAQ

### Does it run on Node.js?
No. It needs Bun >= 1.4.4: the package ships TypeScript and uses Bun.SQL and other Bun APIs.

### Do I have to use Zod?
Zod is the default, compiled on the server with `z.compile`. Route contracts also accept any
[Standard Schema](https://standardschema.dev), such as ArkType or Valibot. Why Zod stays the default:
[ADR 0019](https://fellow.run/docs/adr/0019-standard-schema-compiled-zod).

### How are tenants kept apart?
Twice: queries are scoped by the tenant of the verified identity, and PostgreSQL row-level security is forced on
every tenant table, so a forgotten filter still returns nothing from another tenant
([tenancy guide](https://fellow.run/docs/tenancy)).

### Where is the documentation?
At https://fellow.run/docs, and inside this package under `docs/`, where `fellow docs <topic>` and
`fellow context` read it. Both are the same text.

### Does it include server-side rendering and an operations dashboard?
Yes. Set `ssr: true` in `app.ts` to render Vue 3 or React 19 pages on the server with client hydration in Bun/Nitro 3
(`fellow docs pages`), and `opsDashboard: true` to serve the auth-protected Web Operations Dashboard at
`/__fellow/ops` and `/__fellow/ops.json` (`fellow docs operations`).

## Version and source

**Fellow Framework 1.0.0 Stable launches on March 13, 2027!** Currently in pre-release (`1.0.0-alpha.N`) on the road
through beta and release candidates — APIs may still evolve before 1.0.0. All `@fellowframework/*` packages share one
version, tracked in the [Roadmap](https://github.com/FellowFramework/fellow/blob/main/ROADMAP.md) and
[CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/core](https://github.com/FellowFramework/fellow/tree/main/packages/core). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.

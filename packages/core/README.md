# @fellowframework/core

Core of [Fellow Framework](https://fellow.run): contract routes and pages, the request pipeline, tenant context,
PostgreSQL through Bun.SQL with row-level security, migrations, queues, workflows and the architecture validator.
It also carries the framework's documentation, so agents read the docs of the exact version installed.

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
handler inside the tenant's context. The same contract becomes OpenAPI 3.1, the typed client and agent context.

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

## Version and source

Pre-release (`1.0.0-alpha.N`): APIs may change before 1.0.0. All `@fellowframework/*` packages share one version,
listed in the [CHANGELOG](https://github.com/FellowFramework/fellow/blob/main/CHANGELOG.md). Source:
[packages/core](https://github.com/FellowFramework/fellow/tree/main/packages/core). Issues:
https://github.com/FellowFramework/fellow/issues. MIT.

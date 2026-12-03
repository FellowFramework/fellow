# Pages and Vue

Fellow speaks the [Inertia](https://inertiajs.com) protocol: a page is a server contract that renders a Vue
component with typed props. There is no separate API for screens, and no client-side router to keep in sync.

```ts
// modules/records/routes/documents.index.page.ts
export default definePage({
  id: 'records.documents.index',
  path: '/records/documents',
  component: 'records/documents/Index',      // modules/records/pages/documents/Index.vue
  props: z.object({ documents: z.array(documentSchema), stats: statsSchema }),
  access: { permission: 'records.document.read' },
  tenant: 'required',
  handler: async () => ({ documents: await listDocuments(), stats: defer(() => documentStats()) }),
})
```

- Props are parsed through `props`: fields outside the schema never reach the browser.
- `defer(fn, group?)` props load after the first paint, in a second request.
- Partial reloads (`router.reload({ only: ['stats'] })`) run only the requested props.
- Every page receives `auth` (subject, name, tenant, permissions, roles), `csrfToken`, `errors` and what `app.ts`'s `share()` returns.
- Unauthenticated visits redirect to `loginPath` (set in `app.ts`) with `?redirect=`.
- Other errors render the `fellow/Error` component with the status.
- The page object is embedded as JSON in `<script type="application/json">`, escaped against injection.
- A changed `version` in `app.ts` forces a full reload (409 + `X-Inertia-Location`).

## Vue side: `@fellowframework/vue`

```ts
// src/main.ts — `pages` comes from the generated src/fellow.gen.ts (one lazy import per page component)
import { pages } from './fellow.gen'
createFellowApp({ pages, title: (t) => `${t} · App` })
```

```vue
<script setup lang="ts">
import { useForm, usePagination, useAuth, Head } from '@fellowframework/vue'
import { api } from '~/src/fellow.gen'
import { documentSchema } from '~/modules/records/entities/document'

const { can } = useAuth()
const list = usePagination(api, 'records.documents.list', { limit: 20 })
const form = useForm(api, 'records.documents.create', { title: '' }, { schema: documentSchema.pick({ title: true }), onSuccess: () => list.refresh() })
</script>
```

- `src/fellow.gen.ts` (`fellow types`, also run by `dev`/`build`, checked by `fellow check` as FW-GEN-003)
  types every route's params, query, body and response from the server contracts.
- `useForm` validates with the same Zod schema as the server and maps server 422 issues to fields.
- `api.call(id, args)` throws `ApiError` with `code`, `status`, `requestId` and `fieldErrors`.
- Components may import schemas from `@fellowframework/core/contracts` (browser-safe) and never server code (FW-ARCH-004).

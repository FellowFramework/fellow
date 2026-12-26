# ADR 0057: The browser side is checked too

- Status: accepted (*Preview*)
- Date: 2026-12-25
- Changes: [ADR 0042](0042-typescript-7-1-as-the-type-checker.md) (what it left out: `.vue` files)

## Context

`fellow check` followed a request from the route to the table and stopped at the screen. Four things were not seen:

1. **Nothing inside a `.vue` file was type checked,** neither the script nor the template. Vue's content mapper for TypeScript 7.1 failed
   on Bun, and Fellow does not run Node.js.
2. **Nobody compared a page with its component.** `component: 'records/documents/Index'` is a text, and each side is right by itself.
3. **The types of the browser were those of the server.** A `z.date()` was a `Date` in the types of `api` and of the props, and a text in the
   browser: `item.created_at.getTime()` compiled and broke on the screen. With SSR the component did get a `Date`, only on the server.
4. **`form.data` accepted any name.** A misspelt field was `any`, and a number that a person clears is `''`.

Read in six applications in production (407 `.vue` files) with the mapper on: 31 errors. Among them a function that does not exist any more,
a value the page never sends, a comparison that is never true and a constant that was renamed; about half are numbers that a
cleared field leaves empty. Nothing had said them.

## Decision

1. **Vue's own mapper, run by Bun.** The compiler starts a mapper with `node`; Fellow puts Bun in its place, as it already did for Astro.
   What failed is that TypeScript's synchronous API writes to the pipes of its process by their descriptor, which Bun does not give. A file
   loaded before the mapper opens two named pipes and hands their descriptors over; they are removed when the process ends. The
   mapper is an alpha: new projects have the exact version that was tested, and `fellow upgrade` raises it.
2. **FW-PAGE-004 compares each page with its component,** with the compiler's own rule of what fits where. It walks to the first difference and says
   the path (`items[].author.email`). It knows what every page has, what `share()` gives, and a page that only redirects.
3. **`AppTypes.datesAsText`** makes the types of what arrives say what arrives. It is a choice of the application because it turns code
   that compiled into errors: new projects have it, and the others keep their types. The server renderer gets the page as JSON too, for
   everybody: a component that ran on one side only was broken already.
   Without it, FW-PAGE-004 accepts a date asked for as `Date` or as text: the first is what the types of that application say, and the second is right.
4. **`AppTypes.strictForms`: the fields of a form are those of the body of its route,** and the ones it starts from. What starts empty as `null` may
   be `null` or `''` while it is filled. It is a choice too: a form that kept a field of its own, or that set any field by its name, compiled and works.

## Consequences

- A mistake in a template is told with its file and line in the check and in the CI, and before a file is written (`fellow_types` with `proposed`).
- The rule of the page is a warning, and `fellow:allow` answers it (`fellow docs diagnostics`).
- 215 pages of seven applications were compared without a false finding. With `datesAsText` on, two of them had 35 components that ask for a
  `Date` they never get.
- Vue's types do not know some of HTML yet (`popover`, `<search>`, `webkitdirectory`). `@fellowframework/vue` adds them in a `.d.ts`, which stops
  mattering when Vue has its own.
- A machine without named pipes (Windows) runs the mapper with whatever `node` it has, as before.

## Alternatives

- **`vue-tsc`.** It needs Node.js and TypeScript 6: a second compiler, with other errors than those of the check.
- **A mapper of our own.** It would follow the syntax of Vue forever, and the official one works.
- **Dates revived in the browser.** The client would have to know the schema of each route, and a page already has them as text in the document.

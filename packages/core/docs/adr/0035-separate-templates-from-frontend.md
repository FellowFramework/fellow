# ADR 0035 — Separate application `--template` from Inertia `--frontend`

**Status:** accepted. **Date:** 2026-12-09.

## Context

- `fellow new --template` mixed two orthogonal axes: the application shape (`web`, `saas`, `api`, `module`) and the
  front-end framework (`react`, `astro`), while Vue 3 was implicit inside `web`, `saas` and `module`.
- That asymmetry caused three concrete issues:
  1. `/docs/react` opened with `fellow new studio --template react`, while `/docs/vue` had no `--template vue`
     (`Unknown template "vue"`) and `/docs/astro` did not highlight `fellow new portal --template astro`.
  2. Multi-tenant `saas` and `module` scaffolding could only produce Vue apps from the CLI (`--template saas` and
     `--template module` hardcoded Vue).
  3. In the Stack Advisor (`packages/core/src/stack.ts`), `chooseTemplate` and `buildBlueprint` inferred Vue vs React
     from `template` instead of `answers.frontend`, so `kind: 'module'` with `frontend: 'react'` silently picked Vue
     and `kind: 'saas'` with `frontend: 'react'` fell back to `template: 'react'`.

## Decision

- **Five canonical templates (`--template`)** describe the application shape in `TEMPLATES`, `STACK_TEMPLATES` and
  `FELLOW_MANIFEST.templates`: `web` (default), `saas`, `astro`, `api` and `module`.
- **Front-end choice (`--frontend vue|react`)** selects the Inertia v3 adapter for templates that render pages
  (`web`, `saas` and `module`), defaulting to `vue`. Passing `--frontend` with `api` or `astro` fails with a clear
  usage error (exit 2).
- **Ergonomic shorthands stay accepted:** `fellow new <name> --template react` and `--template vue` resolve to
  `--template web --frontend react|vue` (failing with exit 2 if combined with a conflicting `--frontend`), and
  `quickstartCommands` accepts `'react'`/`'vue'` as shorthands too.
- **`stack.ts` reads `answers.frontend` directly** for Vue vs React package selection, instruction files and blueprint
  generation, so `saas` and `module` blueprints work identically for both Vue 3 and React 19.
- **`vue.md`, `react.md` and `astro.md`** open symmetrically with the matching `fellow new` command (`--frontend vue`,
  `--frontend react`, `--template astro`).

## Consequences

- `fellow new my-saas --template saas --frontend react` and `fellow new billing --template module --frontend react` now
  scaffold React 19 + `@fellowframework/react` apps with `Login.tsx`, `moduleActivation: true` and `DATABASE_URL` /
  `FELLOW_SECRET` in `.env.example`.
- In Stack Advisor JSON output (`fellow stack --json`, `fellow_plan_stack`), a React web app now reports
  `blueprint.template: 'web'` with `blueprint.answers.frontend: 'react'` (and a React SaaS reports `'saas'` +
  `'react'`). Existing CLI scripts using `--template react` keep working unchanged.

## Evidence

- `packages/core/tests/manifest.test.ts` (`quickstartCommands` with `frontend` and `'react'`/`'vue'` shorthands).
- `packages/core/tests/stack.test.ts` (`web-app`, `saas` and `module` with `frontend: 'react'`).
- `packages/cli/tests/templates.test.ts` (`--frontend vue|react`, `--template saas --frontend react`,
  `--template module --frontend react`, `--template vue|react` shorthands, and conflicting/invalid option rejections).

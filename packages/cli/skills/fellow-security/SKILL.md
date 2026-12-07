---
name: fellow-security
description: Audits a Fellow application for authorization, PostgreSQL 19 RLS tenant isolation, SQL parameterization, OAuth/CSRF, XSS, SSRF, and secrets hygiene. Don't use for routine lint/type fixes or new feature scaffolding (use fellow-fix or fellow-feature instead).
version: 1.0.0
fellow: ^1.0.0-alpha.0
---

# Audit security and tenant isolation

Use this skill before releasing, after changing authentication, OAuth, sessions, cookies, permissions, policies, SQL migrations, file uploads, or outbound HTTP.

## 1. Run automated checks first

```bash
bun fellow doctor --json
bun fellow check --strict --tests --json
bun fellow schema --json
bun fellow agent:check --json
```

Confirm:
- The PostgreSQL 19 role is `NOSUPERUSER NOBYPASSRLS` (`fellow doctor` and `/__fellow/ready`).
- Zero `FW-ROUTE-007` (missing auth), `FW-ROUTE-009` (missing tenant), `FW-MIG-003` (missing forced RLS), or `FW-ARCH-004` (server code imported in browser) findings exist.

## 2. Audit critical security boundaries

1. **Routes & pages:** Every endpoint declares explicit `access` and `tenant`. Per-record ownership is enforced server-side via policies (`authorize`), never just hidden UI controls.
2. **PostgreSQL 19 & SQL:** Every query uses parameterized `sql` tagged templates (`Bun.SQL`). Every tenant table has `ENABLE` and `FORCE ROW LEVEL SECURITY`; shared tables carry `-- fellow:global <table>` with justification.
3. **Sessions, OAuth & CSRF:** Cookies carry `HttpOnly; SameSite=Lax` (and `Secure` on HTTPS). OAuth uses PKCE (`S256`) and `safeRedirectPath` on every redirect target. Mutating cookie-authenticated requests enforce same-origin + constant-time `x-csrf-token`.
4. **Browser & SSR:** Zero untrusted interpolation into `innerHTML`, `v-html`, `dangerouslySetInnerHTML`, or `definePage` `document.head`/`document.body` without `escapeHtml`.
5. **Outbound HTTP & uploads:** User-supplied URLs pass through `safeFetch` (SSRF protection); uploads use `validateUpload`, `safeFileName`, and `sniffContentType`.
6. **Secrets & approvals:** No secrets or private keys in git, logs, or error responses. Human approvals in `.fellow/approvals.json` are intact and never self-approved.

## 3. Verify negative tests

Confirm tests explicitly cover:
- Anonymous request rejected (`401`).
- Authenticated user lacking permission rejected (`403`).
- Cross-tenant access denied (empty set or `403`/`404`).
- Invalid input rejected (`422`) and missing/bad CSRF token rejected (`403`).

Report findings ranked by severity (`critical`, `high`, `medium`, `low`) with exact `file:line` references and remediation steps.

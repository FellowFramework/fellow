import { z } from 'zod'
import { FellowError } from './errors'

const identifier = /^[a-z][a-z0-9_]*$/

/** Machine-readable contract of a business module. Routes, events, entities and migrations are discovered by convention. */
export const moduleManifestSchema = z.object({
  id: z.string().regex(identifier, 'Module id must be lowercase snake_case').describe('Unique module identifier.'),
  version: z.string().regex(/^\d+\.\d+\.\d+(-[\w.]+)?$/, 'Version must be semver').describe('Module version (semver).'),
  name: z.string().optional().describe('Human-readable name.'),
  description: z.string().optional(),
  fellow: z.string().min(1).describe('Compatible Fellow Framework versions (semver range).'),
  dependencies: z
    .record(z.string().regex(identifier), z.string().min(1))
    .default({})
    .describe('Other modules this module depends on, with semver ranges.'),
  permissions: z
    .record(z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/), z.string().min(1))
    .default({})
    .describe('Permissions owned by the module: key → description. Keys must start with the module id.'),
  roles: z
    .record(
      z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
      z.object({ description: z.string().min(1), permissions: z.array(z.string().min(1)).min(1) }),
    )
    .default({})
    .describe('Roles offered by the module: `<module>.<role>` → description and granted permissions.'),
  entitlements: z.array(z.string()).default([]).describe('Entitlement keys that gate this module per tenant.'),
  core: z.boolean().default(false).describe('Core modules are always active for every tenant (accounts, home). Others are activated per tenant.'),
  events: z
    .object({
      publishes: z.array(z.string()).default([]).describe('Events this module emits (its own, `<module>.<entity>.<fact>`).'),
      consumes: z.array(z.string()).default([]).describe('Events of other modules this module listens to (must be dependencies).'),
    })
    .default({ publishes: [], consumes: [] }),
  requires: z
    .array(z.enum(['database', 'cache', 'redis', 'storage', 'mail', 'sms', 'queue', 'scheduler']))
    .default(['database'])
    .describe('Operational requirements, checked by `fellow doctor`.'),
  updatePolicy: z
    .enum(['auto', 'manual'])
    .default('auto')
    .describe('`auto`: `fellow migrate` upgrades the installed version. `manual`: an operator runs `fellow module:upgrade`.'),
  navigation: z
    .array(z.object({ label: z.string().min(1), path: z.string().startsWith('/'), permission: z.string().optional(), icon: z.string().optional() }))
    .default([])
    .describe('UI entries offered while the module is active for the tenant (shared with pages as `modules`).'),
  retention: z
    .array(
      z.object({
        table: z.string().regex(identifier),
        days: z.number().int().positive(),
        column: z.string().regex(identifier).default('created_at'),
        description: z.string().min(1),
      }),
    )
    .default([])
    .describe('Data retention: rows of a module table older than `days` (by `column`) are deleted per tenant, every day by `fellow work` (unless `retention: false` in app.ts) and on demand by `fellow retention:run`.'),
})

export type ModuleManifestInput = z.input<typeof moduleManifestSchema>
export type ModuleManifest = z.output<typeof moduleManifestSchema>

export function defineModule(manifest: ModuleManifestInput): ModuleManifest {
  const parsed = moduleManifestSchema.safeParse(manifest)
  if (!parsed.success) {
    throw new FellowError('module.manifest_invalid', `Invalid manifest for module "${manifest?.id ?? '?'}".`, {
      details: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    })
  }
  return parsed.data
}

declare module 'virtual:fellow' {
  import type { FrameworkManifest } from '@fellowframework/core/manifest'

  /** Version of the installed @fellowframework/core. */
  export const version: string
  /** Machine-readable manifest of the installed @fellowframework/core release. */
  export const manifest: FrameworkManifest
  /** Expands `{{key}}` markers using the installed manifest and any integration or call-site variables. */
  export function fill(template: string, extra?: Record<string, string>): string
}

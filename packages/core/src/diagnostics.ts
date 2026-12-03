export type Severity = 'error' | 'warning' | 'info'

/** Machine-readable finding. `id` is stable across versions and safe to match on. */
export interface Diagnostic {
  id: string
  severity: Severity
  /** Short name of the violated rule. */
  rule: string
  message: string
  /** Path relative to the project root. */
  file?: string
  line?: number
  module?: string
  /** Concrete next step to fix it. */
  suggestion?: string
  /** Structured facts about the finding, for tools that fix it (`fellow fix`). */
  data?: Record<string, unknown>
}

export function hasErrors(diagnostics: Diagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error')
}

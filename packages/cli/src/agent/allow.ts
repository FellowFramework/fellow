import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Diagnostic } from '@fellowframework/core'
import { fileDigest, findApproval } from './approvals'

/** A warning somebody answered, with the reason they wrote. */
export interface Allowed {
  id: string
  file: string
  line: number
  message: string
  reason: string
}

/** Lines of the statement a warning is about: the comment may be above the call, or above the loop it is in. */
export const ANSWERED_AT = Symbol('answered at')
type Answerable = Diagnostic & { [ANSWERED_AT]?: readonly number[] }

// What reads code can be wrong, or right about something done on purpose. What a person approves (FW-APPROVAL, and
// FW-MIG-004), what the environment lacks and what the linter says (it has comments of its own) are not answered in a comment.
const ANSWERED = /^FW-(?:ARCH|CODE|ENTITY|MIG(?!-004)|MOD|ROUTE|SECRET|SQL|TEST)-\d+$/
/** Said of the first line, and about the whole file. */
const WHOLE_FILE = new Set(['FW-ARCH-006', 'FW-CODE-001', 'FW-CODE-004', 'FW-CODE-006', 'FW-MIG-007'])
const COMMENT = /(?:\/\/|--|#|\/?\*|<!--).*?\bfellow:allow\s+((?:FW-[A-Z]+-\d+\b[\s,]*)+)[\s:.–—-]*(.*)$/
const START = /^\s*(?:\/\/|--|#|\/?\*+(?!\/)|<!--)\s*/
const END = /\s*(?:\*\/|-->)?\s*$/

/**
 * Takes out the warnings that a comment answers: `// fellow:allow FW-SQL-006 a process has at most five parts`, on the line
 * or in the comment above it (anywhere in the file, for a warning about the whole file). An error is never answered, and
 * neither is a warning without a reason. A destructive migration is answered by whoever approved it.
 */
export function takeAllowed(root: string, diagnostics: Diagnostic[]): { diagnostics: Diagnostic[]; allowed: Allowed[] } {
  const lines = new Map<string, string[]>()
  const read = (file: string) => {
    if (!lines.has(file)) lines.set(file, existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8').split(/\r?\n/) : [])
    return lines.get(file)!
  }
  const answers = (text: readonly string[], line: number, id: string): string | null => {
    const answer = COMMENT.exec(text[line - 1] ?? '')
    if (!answer?.[1]!.match(/FW-[A-Z]+-\d+/g)!.includes(id)) return null
    const reason = [answer[2]!.replace(END, '')]
    // A long reason goes on in the next lines of the comment.
    for (let next = line; START.test(text[next] ?? '') && !text[next]!.includes('fellow:allow'); next++) reason.push(text[next]!.replace(START, '').replace(END, ''))
    const whole = reason.filter(Boolean).join(' ')
    return /\S\s+\S/.test(whole) ? whole : null
  }
  const allowed: Allowed[] = []
  const left = diagnostics.filter((item: Answerable) => {
    if (item.severity !== 'warning' || !item.file) return true
    if (item.id === 'FW-MIG-004') {
      const approval = findApproval(root, 'migration.destructive', item.file, fileDigest(root, item.file) ?? '')
      if (approval) allowed.push({ id: item.id, file: item.file, line: item.line ?? 1, message: item.message, reason: `approved by ${approval.approvedBy}${approval.reason ? `: ${approval.reason}` : ''}` })
      return !approval
    }
    if (!ANSWERED.test(item.id)) return true
    const text = read(item.file)
    const places = new Set<number>()
    if (item.line && !WHOLE_FILE.has(item.id)) {
      for (const line of [item.line, ...(item[ANSWERED_AT] ?? [])]) {
        places.add(line)
        for (let above = line - 1; above > 0 && START.test(text[above - 1] ?? ''); above--) places.add(above)
      }
    } else for (const index of text.keys()) places.add(index + 1)
    for (const line of places) {
      const reason = answers(text, line, item.id)
      if (reason === null) continue
      allowed.push({ id: item.id, file: item.file, line, message: item.message, reason })
      return false
    }
    return true
  })
  return { diagnostics: left, allowed }
}

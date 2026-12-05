import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ENTRY = /<script\s+type="module"\s+src="([^"]+)"\s*><\/script>/

/** The application's HTML template (`index.html`) and the client entry its module script points to. */
export function readTemplate(root: string): { html: string; entry: string } {
  const file = join(root, 'index.html')
  if (!existsSync(file)) throw new Error('index.html not found: Fellow needs it as the page template.')
  const html = readFileSync(file, 'utf8')
  const match = ENTRY.exec(html)
  if (!match) throw new Error('index.html must load the client entry with <script type="module" src="/src/main.ts"></script>.')
  return { html, entry: join(root, match[1]!.replace(/^\//, '')) }
}

/** Replaces the entry script with the given tags; styles go to the end of <head>. */
export function renderShell(html: string, tags: { styles?: string[]; scripts: string[] }): string {
  const styles = (tags.styles ?? []).map((href) => `<link rel="stylesheet" href="${href}">`).join('')
  const scripts = tags.scripts.map((src) => `<script type="module" src="${src}"></script>`).join('')
  return html.replace(ENTRY, scripts).replace('</head>', `${styles}</head>`)
}

/** Whether the project has an `index.html` client entry (false for headless API-only apps). */
export const hasClientEntry = (root: string): boolean => existsSync(join(root, 'index.html'))

/** Where the built shell is written for Nitro (`#fellow/shell`). */
export const SHELL_FILE = '.fellow/shell.html'

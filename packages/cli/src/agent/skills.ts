import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const SKILLS_DIR = join(import.meta.dir, '..', '..', 'skills')

export interface Skill {
  name: string
  description: string
  version: string
  fellow: string
  file: string
  body: string
}

function parse(file: string): Skill | null {
  const text = readFileSync(file, 'utf8')
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)
  if (!match) return null
  const meta = Object.fromEntries(match[1]!.split('\n').map((line) => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()]))
  return { name: meta.name ?? '', description: meta.description ?? '', version: meta.version ?? '', fellow: meta.fellow ?? '', file, body: match[2]!.trim() }
}

/** Official skills shipped with the installed CLI: versioned workflows, checked by the CLI's test suite. */
export function listSkills(): Skill[] {
  if (!existsSync(SKILLS_DIR)) return []
  return readdirSync(SKILLS_DIR)
    .sort()
    .map((name) => join(SKILLS_DIR, name, 'SKILL.md'))
    .filter(existsSync)
    .map(parse)
    .filter((skill): skill is Skill => !!skill)
}

export function readSkill(name: string): Skill | undefined {
  return listSkills().find((skill) => skill.name === name)
}

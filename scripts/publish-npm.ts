#!/usr/bin/env bun
// Publishes the packages to npm in dependency order. Usage: bun run publish:npm [--dry-run]
// `bun publish` replaces `workspace:*` with the released version; `npm publish` would ship it verbatim.
// Until 1.0.0, `latest` follows the newest pre-release so `bunx @fellowframework/cli new` resolves.
import { $ } from 'bun'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const dryRun = process.argv.includes('--dry-run')
const order = ['core', 'build', 'vue', 'cli', 'astro', 'ask']
const version: string = (await Bun.file(join(root, 'packages/core/package.json')).json()).version

for (const name of order) {
  const pkg = await Bun.file(join(root, 'packages', name, 'package.json')).json()
  if (pkg.version !== version) throw new Error(`${pkg.name} is ${pkg.version}, expected ${version}`)
}
if ((await Bun.file(join(root, 'packages/core/src/version.ts')).text()).includes(`'${version}'`) === false) {
  throw new Error(`FELLOW_VERSION in packages/core/src/version.ts is not ${version}`)
}

for (const name of order) {
  const cwd = join(root, 'packages', name)
  const published = await $`npm view @fellowframework/${name}@${version} version`.quiet().nothrow()
  if (published.stdout.toString().trim() === version) {
    console.log(`@fellowframework/${name}@${version} is already on npm, skipping.`)
    continue
  }
  // @fellowframework/ask is used outside Bun, so it ships compiled JavaScript (dist/ is not in git).
  if (name === 'ask') {
    await $`bun run build`.cwd(cwd)
    if (!(await Bun.file(join(cwd, 'dist/element.js')).exists())) throw new Error('packages/ask/dist was not built')
  }
  await $`bun publish --access public ${dryRun ? ['--dry-run'] : []}`.cwd(cwd)
}

// After every package is out (so a 2FA prompt here cannot interrupt the publishes): `latest` follows pre-releases.
if (!dryRun && version.includes('-')) {
  for (const name of order) {
    const tags = (await $`npm view @fellowframework/${name} dist-tags --json`.quiet().nothrow()).stdout.toString()
    if (tags.includes(`"latest": "${version}"`) || tags.includes(`"latest":"${version}"`)) continue
    await $`npm dist-tag add @fellowframework/${name}@${version} latest`
  }
}

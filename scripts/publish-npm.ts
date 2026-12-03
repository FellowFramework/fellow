#!/usr/bin/env bun
// Publishes the four packages to npm in dependency order. Usage: bun run publish:npm [--dry-run]
// `bun publish` replaces `workspace:*` with the released version; `npm publish` would ship it verbatim.
// Until 1.0.0, `latest` follows the newest pre-release so `bunx @fellowframework/cli new` resolves.
import { $ } from 'bun'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const dryRun = process.argv.includes('--dry-run')
const order = ['core', 'build', 'vue', 'cli']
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
  await $`bun publish --access public ${dryRun ? ['--dry-run'] : []}`.cwd(cwd)
  if (!dryRun && version.includes('-')) await $`npm dist-tag add @fellowframework/${name}@${version} latest`.nothrow()
}

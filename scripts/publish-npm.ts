#!/usr/bin/env bun
// Publishes the packages to npm in dependency order. Usage: bun run publish:npm [--dry-run]
// `bun publish` replaces `workspace:*` with the released version; `npm publish` would ship it verbatim.
// Until 1.0.0, `latest` and the tags of the earlier channels follow the newest pre-release: `bunx @fellowframework/cli
// new` resolves, and whoever installs `@alpha` does not stay on the last alpha (ADR 0049).
import { $ } from 'bun'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const dryRun = process.argv.includes('--dry-run')
const order = ['core', 'build', 'vue', 'react', 'cli', 'astro', 'ask']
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
    for (const file of ['dist/index.js', 'dist/element.js', 'dist/comments.js', 'dist/mcp.js']) {
      if (!(await Bun.file(join(cwd, file)).exists())) throw new Error(`packages/ask/${file} was not built`)
    }
  }
  await $`bun publish --access public ${dryRun ? ['--dry-run'] : []}`.cwd(cwd)
}

// After every package is out, so a 2FA prompt here cannot interrupt the publishes.
const channels = ['alpha', 'beta', 'rc']
const channel = channels.findIndex((name) => version.includes(`-${name}.`))
if (!dryRun && version.includes('-')) {
  const pending: string[] = []
  for (const name of order) {
    const shown = await $`npm view @fellowframework/${name} dist-tags --json`.quiet().nothrow()
    const tags = (shown.exitCode === 0 ? JSON.parse(shown.stdout.toString()) : {}) as Record<string, string>
    for (const tag of ['latest', ...channels.slice(0, Math.max(channel, 0))]) {
      if (tags[tag] === version) continue
      // npm asks for 2FA here and, without a terminal, only prints a link and fails. The packages are already out,
      // so report what is left instead of failing the release.
      const moved = await $`npm dist-tag add @fellowframework/${name}@${version} ${tag}`.nothrow()
      if (moved.exitCode !== 0) pending.push(`npm dist-tag add @fellowframework/${name}@${version} ${tag}`)
    }
  }
  if (pending.length) console.log(`\nPublished. These tags still have to move; run them in a terminal (npm asks for your 2FA code):\n${pending.join('\n')}`)
}

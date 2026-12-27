import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { writtenSecrets } from '../src/agent/secrets'

// Written here they would be secrets in the code, for this rule and for the ones that read public repositories.
const any = (alphabet: string, length: number) => Array.from({ length }, (_, index) => alphabet[(index * 7 + (index >> 2) * 5 + length) % alphabet.length]).join('')
const LETTERS = 'q7RmZ2xKc9TbV4nWj8LsY3hPd6GfE5uA'
const token = (length: number) => any(LETTERS, length)
const hex = (length: number) => any('9c2e7a41f08b6d35', length)

const WRONG: Record<string, string> = {
  'aws.ts': `export const id = '${'AK'}IA${token(16).toUpperCase()}'`,
  'stripe.ts': `const key = 'sk_${'live'}_${token(24)}'`,
  'github.ts': `const key = "gh${'p'}_${token(36)}"`,
  'openai.ts': `new Client({ apiKey: 'sk-${'proj'}-${token(48)}' })`,
  'telegram.sql': `insert into bots values ('81${'2'}4567093:AA${token(33)}');`,
  'pem.ts': `const pem = \`-----BEGIN PRIVATE${' '}KEY-----\n${token(64)}\n-----END PRIVATE KEY-----\``,
  'address.ts': `connect('postgres://app:${token(18)}@db.acme-cloud.com:5432/app')`,
  'named.ts': `const PAYMENT_API_KEY = '${hex(32)}'`,
  // A key that `fellow apikey:create` made, in a constant whose name says nothing.
  'partner.ts': `export const partner = 'fl${'w'}_live_${token(43)}'`,
  'compose.yml': `    CLIENT_SECRET: ${token(40)}`,
  'https.ts': `fetch('https://user:${token(24)}@api.acme-cloud.com/x')`,
  // A module may be called like the folder of the assets.
  'modules/public/services/partner.ts': `const PARTNER_TOKEN = '${token(40)}'`,
}
const RIGHT: Record<string, string> = {
  'env.ts': 'const { PAYMENT_API_KEY } = process.env\nconst apiKey = config.apiKey ?? process.env.SOME_VERY_LONG_NAME_OF_KEY_2',
  'example.md': `Set \`STRIPE_KEY=sk_${'live'}_xxxxxxxxxxxxxxxxxxxxxxxx\`, or AKIA${'IOSFODNN7'}EXAMPLE.`,
  'zeros.ts': `const key = 'sk_${'live'}_00000000000000000000'`,
  'local.ts': `const url = 'postgres://app:${token(18)}@localhost:5432/app', other = 'postgres://app:${token(18)}@db:5432/app'`,
  'placeholder.ts': "const url = `postgres://${user}:${password}@db.acme-cloud.com/app`",
  'words.ts': "const token = 'the-name-of-a-token-in-the-page', passwordHint = 'at-least-12-characters-long'",
  'hash.ts': `const sha256 = '${hex(64)}', checksum = '${hex(40)}'`,
  'tests/made-up.test.ts': `const secret = '${token(40)}'`,
  'public/app.js': `const apiKey = '${token(40)}'`,
}

/** One line each, in the environment of a server that somebody gave to git. */
const ENVIRONMENTS: Record<string, string> = {
  pass: `DB_PASS=${hex(24)}`,
  chosen: 'SMTP_PASS=Verao2031!forte',
  quoted: `MAIL_PASSWORD="ab#${token(12)} c"`,
  compose: `DATABASE_URL=postgres://app:${hex(24)}@db:5432/app`,
  'same-machine': `REDIS_URL=redis://:${hex(24)}@localhost:6379`,
  credentials: `PARTNER_CREDENTIALS=${token(30)}`,
  'name-first': `SENHA_SMTP=${hex(20)}`,
  comment: `WEBHOOK_SIGNING=${hex(32)} # of the partner`,
}
/** What a repository may show. */
const SETTINGS: Record<string, string> = {
  ids: `CLOUDFLARE_ACCOUNT_ID=${hex(32)}\nTENANT_ID=3f2504e0-4f89-41d3-9a0c-0305e82c3301\nGIT_SHA=${hex(40)}`,
  public: `VAPID_PUBLIC_KEY=${token(80)}\nSENTRY_DSN=https://${hex(32)}@o1.ingest.sentry.io/1`,
  numbers: 'TOKEN_TTL_SECONDS=864000\nPASSWORD_MIN_LENGTH=12\nMAX_TOKENS=4096',
  development: 'DATABASE_URL=postgres://postgres:postgres@localhost:5432/app\nREDIS_URL=redis://cache:6379',
  paths: 'DATA=/var/lib/app2031v2/files1234abcd\nBUCKET=files-prod-2031\nAPI=https://api.acme-cloud.com/v2',
  'to-fill': 'DB_PASS=changeme\nJWT_SECRET=<secret>\nSMTP_PASS=${SMTP_PASS}\nAPI_TOKEN=',
}

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'fellow-secrets-'))
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  Bun.spawnSync(['git', 'init', '-q'], { cwd: root })
  for (const [file, text] of Object.entries(WRONG)) write(`wrong/${file}`, `// one\n${text}\n`)
  for (const [file, text] of Object.entries(RIGHT)) write(`right/${file}`, `${text}\n`)
  write('.gitignore', 'ignored/\n.env\n')
  write('ignored/key.ts', WRONG['stripe.ts']!)
  write('.env', `TOKEN=${token(40)}\n`)
  write('.env.production', `TOKEN=${token(40)}\n`)
  write('.env.example', 'TOKEN=\n')
  // Files of the environment that say which variables there are, and have no secret.
  write('.envrc', 'use nix\nlayout bun\n')
  write('.env.dist', 'TOKEN=\nPORT=3000\nDB_PASSWORD=password\nAPI_KEY=$API_KEY\n')
  write('.env.defaults', 'PUBLIC_ADDRESS=http://localhost:3000\n')
  for (const [name, text] of Object.entries(ENVIRONMENTS)) write(`servers/${name}/.env.production`, `NODE_ENV=production\n${text}\nPORT=3000\n`)
  for (const [name, text] of Object.entries(SETTINGS)) write(`settings/${name}/.env.production`, `${text}\n`)
  Bun.spawnSync(['git', 'add', '.env.production', '.env.example', '.envrc', '.env.dist', '.env.defaults', 'wrong', 'right', 'servers', 'settings'], { cwd: root })
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

test('a secret written in a file of the project is said, and what only looks like one is not', () => {
  const all = writtenSecrets(root)
  expect(all.map((item) => item.file).sort()).toEqual(['.env.production', ...Object.keys(WRONG).map((file) => `wrong/${file}`), ...Object.keys(ENVIRONMENTS).map((name) => `servers/${name}/.env.production`)].sort())
  expect(all.every((item) => item.id === 'FW-SECRET-001' && item.severity === 'warning')).toBe(true)
  expect(all.find((item) => item.file === 'wrong/stripe.ts')).toMatchObject({ line: 2, message: 'A key of Stripe is written here, and stays in the history of git.' })
})

test('each secret is said on its own line, so an answer to one does not hide the next', () => {
  writeFileSync(join(root, 'two.ts'), `const OLD_TOKEN = '${token(40)}'\nconst NEW_TOKEN = '${token(36)}'\n`)
  expect(writtenSecrets(root).filter(({ file }) => file === 'two.ts').map(({ line }) => line)).toEqual([1, 2])
  rmSync(join(root, 'two.ts'))
})

test('what is said never has the secret', () => {
  const said = JSON.stringify(writtenSecrets(root))
  for (const value of [token(16), token(18), token(24), hex(32)]) expect(said).not.toContain(value.slice(0, 8))
})

test('finds secrets in the application files even before git is initialized', () => {
  const plain = mkdtempSync(join(tmpdir(), 'fellow-secrets-nogit-'))
  try {
    mkdirSync(join(plain, 'modules/billing/services'), { recursive: true })
    mkdirSync(join(plain, 'src'), { recursive: true })
    writeFileSync(join(plain, 'modules/billing/services/stripe.ts'), `${WRONG['stripe.ts']}\n`)
    writeFileSync(join(plain, 'src/config.ts'), `${WRONG['named.ts']}\n`)
    writeFileSync(join(plain, 'app.ts'), `${WRONG['partner.ts']}\n`)
    expect(writtenSecrets(plain).map((item) => item.file).sort()).toEqual(['app.ts', 'modules/billing/services/stripe.ts', 'src/config.ts'])
  } finally {
    rmSync(plain, { recursive: true, force: true })
  }
})

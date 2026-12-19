import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { RouteAccess } from '@fellowframework/core'
import type { Intelligence } from '@fellowframework/core/project'
import { hashContent } from './snapshot'

export const DOCS_DIR = join(dirname(Bun.resolveSync('@fellowframework/core/package.json', import.meta.dir)), 'docs')

export interface SearchItem {
  kind: string
  name: string
  /** Project-relative file, or `fellow docs <topic>` for framework docs. */
  file: string
  line?: number
  summary: string
  text: string
  /** Absolute path used to read excerpts. */
  source?: string
  /** Exported AST symbols (functions, constants, classes) scanned from TypeScript/TSX sources. */
  symbols?: string[]
  /** Local project-relative files imported by this item (used for 1-hop import-graph expansion). */
  imports?: string[]
  /** Related project-relative files connected through Fellow contracts (entity ↔ migration ↔ policy ↔ test). */
  links?: string[]
}

export interface SearchResult extends Omit<SearchItem, 'text' | 'source'> {
  score: number
}

const accessLabel = (access: RouteAccess) => (typeof access === 'string' ? access : access.permission)

/** Languages supported natively by Fellow's Context Engine (covering the world's top 15 economies by GDP). */
export const CONTEXT_LANGUAGES = ['en', 'zh', 'de', 'ja', 'hi', 'fr', 'ru', 'it', 'pt', 'ko', 'es'] as const

// Multilingual business & engineering vocabulary mapped to code terms across 11 languages:
// en, zh, de, ja, hi, fr, ru, it, pt, ko, es.
const SYNONYMS: Record<string, string[]> = {
  // Portuguese (pt) & English (en)
  documento: ['document'], usuario: ['user', 'account'], conta: ['account'], permissao: ['permission'], papel: ['role'], perfil: ['role'],
  pagina: ['page'], tela: ['page'], rota: ['route'], tabela: ['table', 'migration'], teste: ['test'], entidade: ['entity'], evento: ['event'],
  notificacao: ['notification'], aviso: ['notification'], arquivo: ['file', 'storage', 'upload'], anexo: ['file', 'upload', 'storage'],
  criar: ['create'], cadastrar: ['create'], novo: ['create'], listar: ['list'], lista: ['list'], buscar: ['list', 'get', 'search'], ver: ['get', 'show'],
  editar: ['update'], alterar: ['update'], atualizar: ['update'], remover: ['delete'], apagar: ['delete'], excluir: ['delete'], arquivar: ['archive'],
  entrar: ['login', 'session'], sair: ['logout', 'session'], senha: ['password'], acesso: ['access', 'permission'], inquilino: ['tenant'], cliente: ['tenant'],
  formulario: ['form', 'page'], politica: ['policy'], fila: ['queue', 'job'], tarefa: ['task', 'job'], configuracao: ['config'], cache: ['cache'],
  status: ['status', 'state'], situacao: ['status'], responsavel: ['owner', 'assignee'], atribuir: ['assign'], encaminhar: ['assign', 'forward'],
  protocolo: ['records', 'document'], prazo: ['deadline', 'due'], data: ['date'], migracao: ['migration'], email: ['mail', 'email'], mensagem: ['message'],
  auth: ['login', 'session', 'permission'], signin: ['login', 'session'], delete: ['remove'], remove: ['delete'],
  // Spanish (es)
  permiso: ['permission'], sesion: ['session', 'login'], contrasena: ['password'], migracion: ['migration'],
  cola: ['queue', 'job'], prueba: ['test'], ruta: ['route'], archivo: ['file', 'storage'], eliminar: ['delete'],
  actualizar: ['update'], auditoria: ['audit'], flujo: ['workflow'], aislamiento: ['isolation', 'tenant', 'rls'],
  // German (de)
  mandant: ['tenant', 'rls', 'isolation'], mandantenfahig: ['tenant', 'rls'], berechtigung: ['permission', 'policy', 'auth'],
  rolle: ['role'], anmeldung: ['login', 'session', 'auth'], anmelden: ['login', 'session'], sitzung: ['session'], passwort: ['password'],
  seite: ['page', 'component'], komponente: ['component', 'page'], formular: ['form'], dokument: ['document'], datei: ['file', 'storage', 'upload'],
  speicher: ['storage'], datenbank: ['database', 'migration', 'schema'], tabelle: ['table', 'entity'], warteschlange: ['queue', 'job'],
  aufgabe: ['task', 'job'], benachrichtigung: ['notification'], ereignis: ['event'], fehler: ['error', 'diagnose'], prufung: ['audit', 'test'],
  freigabe: ['approve'], erstellen: ['create'], auflisten: ['list'], aktualisieren: ['update'], loschen: ['delete'], archivieren: ['archive'],
  // French (fr)
  locataire: ['tenant', 'rls', 'isolation'], autorisation: ['permission', 'policy', 'auth'], connexion: ['login', 'session', 'auth'],
  authentification: ['auth', 'login', 'session'], motdepasse: ['password'], composant: ['component', 'page'], formulaire: ['form'],
  fichier: ['file', 'storage', 'upload'], stockage: ['storage'], base: ['database'], requete: ['query', 'route'],
  fileattente: ['queue', 'job'], tache: ['task', 'job'], evenement: ['event'], erreur: ['error', 'diagnose'],
  approbation: ['approve'], creer: ['create'], lister: ['list'], modifier: ['update'], supprimer: ['delete'], archiver: ['archive'],
  // Italian (it)
  permesso: ['permission', 'policy', 'auth'], ruolo: ['role'], accesso: ['access', 'login', 'auth'], autenticazione: ['auth', 'login', 'session'],
  sessione: ['session'], modulo: ['module', 'form'], componente: ['component', 'page'], percorso: ['route'],
  archivio: ['storage', 'archive'], migrazione: ['migration'], tabella: ['table', 'entity'], coda: ['queue', 'job'],
  notifica: ['notification'], errore: ['error', 'diagnose'], approvazione: ['approve'],
  creare: ['create'], elencare: ['list'], modificare: ['update'], eliminare: ['delete'], archiviare: ['archive'],
  // Chinese (zh)
  多租户: ['tenant', 'rls', 'isolation'], 租户: ['tenant', 'rls'], 隔离: ['isolation', 'tenant', 'rls'],
  权限: ['permission', 'policy', 'auth'], 鉴权: ['auth', 'permission', 'policy'], 角色: ['role'],
  登录: ['login', 'session', 'auth'], 认证: ['auth', 'session', 'login'], 密码: ['password'], 会话: ['session'],
  页面: ['page', 'component'], 组件: ['component', 'page'], 表单: ['form'], 路由: ['route'], 接口: ['route', 'api'],
  文档: ['document', 'docs'], 文件: ['file', 'storage', 'upload'], 上传: ['upload', 'storage'], 存储: ['storage'],
  数据库: ['database', 'migration', 'schema'], 迁移: ['migration', 'table'], 表: ['table', 'entity'], 实体: ['entity'],
  队列: ['queue', 'job'], 任务: ['job', 'task'], 工作流: ['workflow'], 定时: ['schedule', 'cron'],
  通知: ['notification'], 邮件: ['mail', 'smtp'], 事件: ['event'], 缓存: ['cache', 'redis'],
  审计: ['audit'], 错误: ['error', 'diagnose'], 诊断: ['diagnose', 'error'], 测试: ['test'], 审批: ['approve'],
  创建: ['create'], 新增: ['create'], 查询: ['list', 'get'], 列表: ['list'], 更新: ['update'], 删除: ['delete'], 归档: ['archive'],
  // Japanese (ja)
  マルチテナント: ['tenant', 'rls', 'isolation'], テナント: ['tenant', 'rls'], 分離: ['isolation', 'tenant', 'rls'],
  権限: ['permission', 'policy', 'auth'], 認証: ['auth', 'login', 'session'], ログイン: ['login', 'session'],
  ロール: ['role'], セッション: ['session'], パスワード: ['password'],
  ページ: ['page', 'component'], コンポーネント: ['component', 'page'], フォーム: ['form'], ルート: ['route'],
  ドキュメント: ['document', 'docs'], ファイル: ['file', 'storage', 'upload'], ストレージ: ['storage'],
  データベース: ['database', 'migration', 'schema'], マイグレーション: ['migration', 'table'], テーブル: ['table', 'entity'],
  キュー: ['queue', 'job'], ジョブ: ['job', 'queue'], ワークフロー: ['workflow'], スケジュール: ['schedule', 'cron'],
  イベント: ['event'], キャッシュ: ['cache', 'redis'], 監査: ['audit'],
  エラー: ['error', 'diagnose'], テスト: ['test'], 承認: ['approve'],
  作成: ['create'], 一覧: ['list'], 検索: ['search', 'list'], 削除: ['delete'], 編集: ['update'],
  // Korean (ko)
  멀티테넌트: ['tenant', 'rls', 'isolation'], 테넌트: ['tenant', 'rls'], 격리: ['isolation', 'tenant', 'rls'],
  권한: ['permission', 'policy', 'auth'], 인증: ['auth', 'login', 'session'], 로그인: ['login', 'session'],
  역할: ['role'], 세션: ['session'], 비밀번호: ['password'],
  페이지: ['page', 'component'], 컴포넌트: ['component', 'page'], 라우트: ['route'],
  문서: ['document', 'docs'], 파일: ['file', 'storage', 'upload'], 스토리지: ['storage'],
  데이터베이스: ['database', 'migration', 'schema'], 마이그레이션: ['migration', 'table'], 테이블: ['table', 'entity'],
  큐: ['queue', 'job'], 작업: ['job', 'task'], 워크플로우: ['workflow'], 스케줄: ['schedule', 'cron'],
  알림: ['notification'], 이벤트: ['event'], 캐시: ['cache', 'redis'], 감사: ['audit'],
  오류: ['error', 'diagnose'], 에러: ['error', 'diagnose'], 테스트: ['test'], 승인: ['approve'],
  생성: ['create'], 목록: ['list'], 조회: ['list', 'get'], 수정: ['update'], 삭제: ['delete'], 보관: ['archive'],
  // Russian (ru)
  арендатор: ['tenant', 'rls', 'isolation'], мультитенантность: ['tenant', 'rls', 'isolation'], изоляция: ['isolation', 'tenant', 'rls'],
  права: ['permission', 'policy', 'auth'], разрешение: ['permission', 'policy', 'auth'], роль: ['role'],
  вход: ['login', 'session', 'auth'], авторизация: ['auth', 'login', 'session'], аутентификация: ['auth', 'login', 'session'],
  сессия: ['session'], пароль: ['password'], страница: ['page', 'component'], компонент: ['component', 'page'],
  форма: ['form'], маршрут: ['route'], документ: ['document', 'docs'], файл: ['file', 'storage', 'upload'],
  хранилище: ['storage'], база: ['database'], миграция: ['migration', 'table'], таблица: ['table', 'entity'],
  очередь: ['queue', 'job'], задача: ['task', 'job'], уведомление: ['notification'], событие: ['event'],
  кеш: ['cache', 'redis'], кэш: ['cache', 'redis'], аудит: ['audit'], ошибка: ['error', 'diagnose'],
  тест: ['test'], одобрение: ['approve'], создать: ['create'], список: ['list'], обновить: ['update'], удалить: ['delete'],
  // Hindi (hi)
  किरायेदार: ['tenant', 'rls', 'isolation'], अलगाव: ['isolation', 'tenant', 'rls'], अनुमति: ['permission', 'policy', 'auth'],
  भूमिका: ['role'], लॉगिन: ['login', 'session', 'auth'], प्रमाणीकरण: ['auth', 'login', 'session'],
  सत्र: ['session'], पासवर्ड: ['password'], पृष्ठ: ['page', 'component'], पेज: ['page', 'component'],
  घटक: ['component', 'page'], फॉर्म: ['form'], मार्ग: ['route'], दस्तावेज: ['document', 'docs'], दस्तावेज़: ['document', 'docs'],
  फाइल: ['file', 'storage', 'upload'], फ़ाइल: ['file', 'storage', 'upload'], भंडारण: ['storage'],
  डेटाबेस: ['database', 'migration', 'schema'], माइग्रेशन: ['migration', 'table'], तालिका: ['table', 'entity'],
  कतार: ['queue', 'job'], कार्य: ['task', 'job'], अधिसूचना: ['notification'], घटना: ['event'],
  कैश: ['cache', 'redis'], ऑडिट: ['audit'], त्रुटि: ['error', 'diagnose'], परीक्षण: ['test'], स्वीकृति: ['approve'],
  बनाएं: ['create'], सूची: ['list'], खोजें: ['search', 'list'], अपडेट: ['update'], हटाएं: ['delete'],
}

const CJK_TERMS = Object.keys(SYNONYMS)
  .filter((key) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(key))
  .sort((a, b) => b.length - a.length)

const CJK_SPAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30FC]+/gu
const HANGUL_SPAN = /\p{Script=Hangul}+/gu
const CYRILLIC_SPAN = /\p{Script=Cyrillic}+/gu
const DEVANAGARI_SPAN = /[\p{Script=Devanagari}\p{M}]+/gu
const KO_PARTICLES = /(?:에서|으로|에게|부터|까지|처럼|보다|을|를|이|가|은|는|의|에|로|와|과|도)$/
const RU_INFLECTIONS = /(?:ами|ями|ому|ему|ого|его|ыми|ими|ах|ях|ов|ев|ей|ий|ой|ом|ем|ую|юю|ам|ям|а|я|у|ю|ы|и|е|о)$/

const strip = (value: string) => value.replace(/ß/g, 'ss').normalize('NFD').replace(/[\u0300-\u036f]/g, '')

function stem(word: string): string {
  if (word.length <= 3 || !/^[a-z0-9]+$/.test(word)) return word
  return word
    .replace(/coes$/, 'cao')
    .replace(/(ies)$/, 'y')
    .replace(/(sses)$/, 'ss')
    .replace(/([^s])s$/, '$1')
}

/** Splits continuous CJK text into known dictionary phrases plus fallback tokens so Chinese/Japanese queries work without spaces. */
function segmentCjk(span: string): string[] {
  const out: string[] = []
  let pos = 0
  while (pos < span.length) {
    let matched = false
    for (const term of CJK_TERMS) {
      if (span.startsWith(term, pos)) {
        out.push(term)
        pos += term.length
        matched = true
        break
      }
    }
    if (!matched) {
      if (pos + 2 <= span.length) out.push(span.slice(pos, pos + 2))
      pos += 1
    }
  }
  return out
}

function normalizeKorean(word: string): string {
  if (word in SYNONYMS) return word
  const trimmed = word.replace(KO_PARTICLES, '')
  return trimmed.length >= 1 && trimmed in SYNONYMS ? trimmed : word
}

function normalizeRussian(word: string): string {
  const lower = word.toLowerCase()
  if (lower in SYNONYMS) return lower
  const base = lower.replace(RU_INFLECTIONS, '')
  if (base.length >= 3) {
    for (const key of Object.keys(SYNONYMS)) {
      if (/^\p{Script=Cyrillic}/u.test(key) && key.startsWith(base)) return key
    }
  }
  return lower
}

/** Splits identifiers (camelCase, dots, underscores, paths) and multilingual text across 11 languages into normalized terms. */
export function tokenize(text: string): string[] {
  const tokens: string[] = []
  for (const match of text.matchAll(CJK_SPAN)) tokens.push(...segmentCjk(match[0]!))
  for (const match of text.matchAll(HANGUL_SPAN)) tokens.push(normalizeKorean(match[0]!))
  for (const match of text.matchAll(CYRILLIC_SPAN)) {
    const word = match[0]!.toLowerCase()
    if (word.length > 1) tokens.push(normalizeRussian(word))
  }
  for (const match of text.matchAll(DEVANAGARI_SPAN)) {
    const word = match[0]!
    if (word.length > 1) tokens.push(word)
  }
  const latin = strip(text.replace(/([a-z0-9])([A-Z])/g, '$1 $2'))
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 1)
    .map(stem)
  tokens.push(...latin)
  return tokens
}

export function expandQuery(query: string): string[] {
  const terms = tokenize(query)
  const expanded = new Set(terms)
  for (const term of terms) for (const synonym of SYNONYMS[term] ?? []) expanded.add(stem(synonym))
  return [...expanded]
}

const tsScanner = new Bun.Transpiler({ loader: 'ts' })
const tsxScanner = new Bun.Transpiler({ loader: 'tsx' })

/** Extracts exported symbol names and resolved project-relative local imports from a TypeScript/TSX file. */
export function scanFileSymbols(root: string, file: string, code: string): { symbols: string[]; imports: string[] } {
  if (!/\.(ts|tsx)$/.test(file)) return { symbols: [], imports: [] }
  try {
    const scanner = file.endsWith('.tsx') ? tsxScanner : tsScanner
    const scanned = scanner.scan(code)
    const dir = dirname(join(root, file))
    const imports: string[] = []
    for (const entry of scanned.imports) {
      const spec = entry.path
      if (!spec.startsWith('.') && !spec.startsWith('~/')) continue
      const base = spec.startsWith('~/') ? join(root, spec.slice(2)) : resolve(dir, spec)
      const candidate = [base, `${base}.ts`, `${base}.tsx`, `${base}.vue`, join(base, 'index.ts'), join(base, 'index.tsx')].find((p) => existsSync(p))
      if (candidate) {
        const rel = relative(root, candidate).split('\\').join('/')
        if (!rel.startsWith('..') && !rel.startsWith('node_modules/')) imports.push(rel)
      }
    }
    return { symbols: scanned.exports.filter((name) => name !== 'default'), imports: [...new Set(imports)] }
  } catch {
    return { symbols: [], imports: [] }
  }
}

/** Every searchable element of the project: contracts, code, symbols, migrations, tests and documentation. */
export function buildItems(root: string, intel: Intelligence): SearchItem[] {
  const items: SearchItem[] = []
  const abs = (file: string) => join(root, file)
  const scan = (file: string) => {
    const path = abs(file)
    if (!existsSync(path)) return { symbols: [] as string[], imports: [] as string[] }
    return scanFileSymbols(root, file, readFileSync(path, 'utf8'))
  }

  for (const module of intel.modules) {
    const migrationByTable = new Map<string, string>()
    for (const migration of module.migrations) {
      for (const table of migration.creates) migrationByTable.set(table, migration.file)
    }
    const testContents = module.tests.map((file) => ({
      file,
      code: existsSync(abs(file)) ? readFileSync(abs(file), 'utf8') : '',
    }))
    const testsMentioning = (needle: string) =>
      needle.length >= 3 ? testContents.filter((t) => t.code.includes(needle)).map((t) => t.file) : []
    const moduleManifestFile = `${module.dir}/module.ts`

    items.push({ kind: 'module', name: module.id, file: moduleManifestFile, source: abs(moduleManifestFile), summary: `${module.name ?? module.id}@${module.version} permissions: ${Object.keys(module.permissions).join(', ') || 'none'}`, text: `${module.id} ${module.name} ${module.description} ${Object.entries(module.permissions).flat().join(' ')} ${Object.keys(module.roles).join(' ')}` })
    for (const route of module.routes) {
      const ast = scan(route.file)
      const access = accessLabel(route.access)
      const links = [...new Set([...testsMentioning(route.id), ...(access in module.permissions ? [moduleManifestFile] : [])])]
      items.push({ kind: 'route', name: route.id, file: route.file, line: route.line, source: abs(route.file), symbols: ast.symbols, imports: ast.imports, ...(links.length ? { links } : {}), summary: `${route.method} ${route.path} · ${access}`, text: `${route.id} ${route.method} ${route.path} ${route.summary ?? ''} ${access} ${JSON.stringify(route.input)} ${route.errors.join(' ')} ${ast.symbols.join(' ')}` })
    }
    for (const page of module.pages) {
      const ast = scan(page.file)
      const links = [...new Set([page.componentFile, ...testsMentioning(page.id)])].filter((f) => existsSync(abs(f)))
      items.push({ kind: 'page', name: page.id, file: page.file, source: abs(page.file), symbols: ast.symbols, imports: ast.imports, ...(links.length ? { links } : {}), summary: `GET ${page.path} · ${page.component}`, text: `${page.id} ${page.path} ${page.component} ${page.summary ?? ''} ${JSON.stringify(page.props)}` })
      if (existsSync(abs(page.componentFile))) {
        const compAst = scan(page.componentFile)
        const framework = page.componentFile.endsWith('.tsx') ? 'React' : 'Vue'
        items.push({ kind: 'component', name: page.component, file: page.componentFile, source: abs(page.componentFile), symbols: compAst.symbols, imports: compAst.imports, links: [page.file], summary: `${framework} component of ${page.id}`, text: `${page.component} ${readFileSync(abs(page.componentFile), 'utf8').slice(0, 4000)}` })
      }
    }
    for (const policy of module.policies) {
      const ast = scan(policy.file)
      const links = [...new Set(testsMentioning(policy.name))]
      items.push({ kind: 'policy', name: policy.name, file: policy.file, source: abs(policy.file), symbols: ast.symbols, imports: ast.imports, ...(links.length ? { links } : {}), summary: `abilities: ${policy.abilities.join(', ')}`, text: `${policy.name} policy ${policy.abilities.join(' ')}` })
    }
    for (const notification of module.notifications) {
      const ast = scan(notification.file)
      items.push({ kind: 'notification', name: notification.name, file: notification.file, source: abs(notification.file), symbols: ast.symbols, imports: ast.imports, summary: `channels: ${notification.channels.join(', ')}`, text: `${notification.name} notification ${notification.channels.join(' ')}` })
    }
    for (const entity of module.entities) {
      const ast = scan(entity.file)
      const migrationFile = migrationByTable.get(entity.table)
      const matchingPolicies = module.policies.filter((p) => p.name.toLowerCase().includes(entity.name.toLowerCase())).map((p) => p.file)
      const links = [...new Set([...(migrationFile ? [migrationFile] : []), ...matchingPolicies, ...testsMentioning(entity.name)])]
      items.push({ kind: 'entity', name: entity.name, file: entity.file, source: abs(entity.file), symbols: ast.symbols, imports: ast.imports, ...(links.length ? { links } : {}), summary: `table ${entity.table}; fields: ${Object.keys((entity.schema as { properties?: object })?.properties ?? {}).join(', ')}`, text: `${entity.name} entity ${entity.table} ${Object.keys((entity.schema as { properties?: object })?.properties ?? {}).join(' ')} ${ast.symbols.join(' ')}` })
    }
    for (const event of module.events) items.push({ kind: 'event', name: `${event.name}@${event.version}`, file: event.file, source: abs(event.file), summary: 'event', text: `${event.name} event ${JSON.stringify(event.payload)}` })
    for (const service of module.services) {
      const code = existsSync(abs(service.file)) ? readFileSync(abs(service.file), 'utf8') : ''
      const ast = scanFileSymbols(root, service.file, code)
      for (const name of service.exports) {
        const line = code.split('\n').findIndex((text) => new RegExp(`export\\s+(async\\s+)?(function|const|class)\\s+${name}\\b`).test(text)) + 1
        items.push({ kind: 'service', name, file: service.file, line: line || undefined, source: abs(service.file), symbols: ast.symbols, imports: ast.imports, summary: `export of ${service.file}`, text: `${name} ${service.file} service ${ast.symbols.join(' ')}` })
      }
    }
    for (const migration of module.migrations) {
      const matchingEntities = module.entities.filter((e) => migration.creates.includes(e.table)).map((e) => e.file)
      items.push({ kind: 'migration', name: migration.name, file: migration.file, source: abs(migration.file), ...(matchingEntities.length ? { links: matchingEntities } : {}), summary: `creates ${migration.creates.join(', ') || 'nothing'}${migration.destructive ? ' · destructive' : ''}`, text: `${migration.name} migration ${migration.creates.join(' ')}` })
    }
    for (const { file, code } of testContents) {
      const names = [...code.matchAll(/\btest(?:\.\w+)?\(\s*['"`](.+?)['"`]/g)].map((match) => match[1]!)
      items.push({ kind: 'test', name: file, file, source: abs(file), summary: `${names.length} test(s)`, text: `${file} test ${names.join(' ')}` })
    }
  }
  const docs = (dir: string, label: (file: string) => string, kind: string, display: (file: string) => string) => {
    if (!existsSync(dir)) return
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.md')).sort()) {
      const path = join(dir, file)
      const lines = readFileSync(path, 'utf8').split('\n')
      let start = 0
      for (let index = 1; index <= lines.length; index++) {
        if (index === lines.length || lines[index]!.startsWith('## ')) {
          const section = lines.slice(start, index)
          const heading = section[0]!.replace(/^#+ /, '')
          items.push({ kind, name: `${label(file)}: ${heading}`, file: display(file), line: start + 1, source: path, summary: section.slice(1).find((line) => line.trim())?.slice(0, 160) ?? '', text: section.join(' ') })
          start = index
        }
      }
    }
  }
  docs(DOCS_DIR, (file) => file.replace(/\.md$/, ''), 'docs', (file) => `fellow docs ${file.replace(/\.md$/, '')}`)
  docs(join(DOCS_DIR, 'adr'), (file) => `ADR ${file.slice(0, 4)}`, 'decision', (file) => `fellow docs adr/${file.replace(/\.md$/, '')}`)
  docs(join(root, 'docs'), (file) => file.replace(/\.md$/, ''), 'project-docs', (file) => `docs/${file}`)
  docs(join(root, 'docs', 'adr'), (file) => `ADR ${file.slice(0, 4)}`, 'decision', (file) => `docs/adr/${file}`)
  const instructionFile = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'QWEN.md'].find((name) => {
    const path = join(root, name)
    if (!existsSync(path)) return false
    const trimmed = readFileSync(path, 'utf8').trim()
    return trimmed.length > 0 && !/^@[A-Za-z0-9._/-]+$/.test(trimmed)
  })
  if (instructionFile) docs(root, () => 'conventions', 'conventions', (file) => file)
  return items.filter((item) => item.kind !== 'conventions' || item.file === instructionFile)
}

/** BM25 ranking. Names weigh more than descriptions. */
export function search(items: SearchItem[], query: string, limit = 10): SearchResult[] {
  const terms = expandQuery(query)
  if (terms.length === 0) return []
  const documents = items.map((item) => {
    const name = tokenize(item.name)
    const body = tokenize(`${item.summary} ${item.text}`)
    return [...name, ...name, ...name, ...body]
  })
  const average = documents.reduce((sum, document) => sum + document.length, 0) / Math.max(documents.length, 1)
  const frequency = new Map<string, number>()
  for (const document of documents) for (const term of new Set(document)) frequency.set(term, (frequency.get(term) ?? 0) + 1)
  const k1 = 1.2
  const b = 0.75
  return items
    .map((item, index) => {
      const document = documents[index]!
      let score = 0
      for (const term of terms) {
        const tf = document.filter((token) => token === term).length
        if (tf === 0) continue
        const df = frequency.get(term) ?? 0
        const idf = Math.log(1 + (items.length - df + 0.5) / (df + 0.5))
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * document.length) / average)))
      }
      return { item, score }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
    .slice(0, limit)
    .map(({ item: { text, source, ...item }, score }) => ({ ...item, score: Math.round(score * 100) / 100 }))
}

export interface PackEntry {
  kind: string
  name: string
  /** Traceable origin: file and line range, plus the hash of the excerpt. */
  source: { file: string; lines: [number, number]; sha: string }
  /** Present when an entry was pulled in through 1-hop import-graph expansion. */
  reason?: string
  /** Exported AST symbols of this file, when scanned. */
  symbols?: string[]
  content: string
}

export interface ContextPack {
  query: string
  budgetTokens: number
  usedTokens: number
  entries: PackEntry[]
  omitted: { kind: string; name: string; file: string }[]
}

const estimateTokens = (text: string) => Math.ceil(text.length / 4)

function excerpt(item: SearchItem): { content: string; lines: [number, number] } | null {
  if (!item.source || !existsSync(item.source)) return null
  const lines = readFileSync(item.source, 'utf8').split('\n')
  if (item.kind === 'docs' || item.kind === 'decision' || item.kind === 'project-docs' || item.kind === 'conventions') {
    const start = (item.line ?? 1) - 1
    let end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
    if (end === -1) end = lines.length
    return { content: lines.slice(start, end).join('\n').trim(), lines: [start + 1, end] }
  }
  if (lines.length <= 90) return { content: lines.join('\n').trimEnd(), lines: [1, lines.length] }
  const start = Math.max(0, (item.line ?? 1) - 6)
  const end = Math.min(lines.length, start + 70)
  return { content: lines.slice(start, end).join('\n'), lines: [start + 1, end] }
}

/**
 * Minimal sufficient context for a task: the best matching contracts, code and docs, expanded by
 * 1-hop AST local imports with excerpts and their origin, cut to a token budget. Conventions come first.
 */
export function buildPack(items: SearchItem[], query: string, budgetTokens = 6000): ContextPack {
  const ranked = search(items, query, 25)
  const byKey = new Map(items.map((item) => [`${item.kind}:${item.name}:${item.file}`, item]))
  const byFile = new Map<string, SearchItem>()
  for (const item of items) if (!byFile.has(item.file)) byFile.set(item.file, item)
  const conventions = items.filter((item) => item.kind === 'conventions' && /rules|workflow|commands|boundaries/i.test(item.name))

  const chosen: { item: SearchItem; reason?: string }[] = [
    ...conventions.map((item) => ({ item })),
  ]
  const topItems = ranked.map((result) => byKey.get(`${result.kind}:${result.name}:${result.file}`)!).filter(Boolean)
  for (let i = 0; i < topItems.length; i++) {
    const item = topItems[i]!
    chosen.push({ item })
    // Expand 1-hop local imports and contract-graph links for the top 5 ranked items.
    if (i < 5) {
      for (const target of item.imports ?? []) {
        const dep = byFile.get(target)
        if (dep) chosen.push({ item: dep, reason: `imported-by ${item.name}` })
      }
      for (const target of item.links ?? []) {
        const linked = byFile.get(target)
        if (linked) chosen.push({ item: linked, reason: `contract-link ${item.name}` })
      }
    }
  }

  const seen = new Set<string>()
  const entries: PackEntry[] = []
  const omitted: ContextPack['omitted'] = []
  let used = 0
  for (const { item, reason } of chosen) {
    const piece = excerpt(item)
    if (!piece) continue
    const key = `${item.source}:${piece.lines.join('-')}`
    if (seen.has(key)) continue
    seen.add(key)
    const cost = estimateTokens(piece.content) + 20
    if (used + cost > budgetTokens) {
      omitted.push({ kind: item.kind, name: item.name, file: item.file })
      continue
    }
    used += cost
    entries.push({
      kind: item.kind,
      name: item.name,
      source: { file: item.file, lines: piece.lines, sha: hashContent(piece.content) },
      ...(reason ? { reason } : {}),
      ...(item.symbols?.length ? { symbols: item.symbols } : {}),
      content: piece.content,
    })
  }
  return { query, budgetTokens, usedTokens: used, entries, omitted }
}

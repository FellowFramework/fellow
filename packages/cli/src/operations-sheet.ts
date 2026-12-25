import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FELLOW_VERSION, dbHealth, listSchedules, retentionOptionsFromEnv } from '@fellowframework/core'
import { bootProject, channelConfigured, declaredOperations, isProduction, operationsState, tenantIsolationReport, type Operations, type OperationsState } from '@fellowframework/core/project'
import { applicationName } from './runtime'

export interface OperationsSheet {
  application: { name: string; version: string | null; description: string | null }
  fellow: string
  generatedAt: string
  modules: { id: string; name: string; version: string }[]
  /** `operations` of app.ts. */
  declared: Operations
  /** Parts of `operations` the application does not declare. */
  notDeclared: ('backup' | 'alerts' | 'budget')[]
  mailChannel: boolean
  /** Alerts are sent in production only. */
  production: boolean
  schedules: { name: string; cron: string; next: string }[]
  /** Days each kind of data is kept. `null`: it is never deleted. */
  retention: { data: { module: string; table: string; days: number; description: string }[]; auditDays: number | null; operationsDays: number | null }
  /** What the database shows. Null, with the reason, when it was not read. */
  seen: (OperationsState & { postgresql: string; isolation: { tables: number; unprotected: string[] } }) | null
  notRead: string | null
}

/** Reads the application and its database. Nothing is written. */
export async function operationsSheet(root: string): Promise<OperationsSheet> {
  const project = await bootProject(root)
  const { operations } = await declaredOperations(root)
  const declared = operations ?? {}
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string; description?: string }
  const schedules = listSchedules()
  const { auditDays, operationsDays } = retentionOptionsFromEnv()
  // Without the daily run nothing of this is deleted by itself.
  const daily = schedules.some((schedule) => schedule.name === 'fellow.retention')
  let seen: OperationsSheet['seen'] = null
  let notRead: string | null = null
  if (!process.env.DATABASE_URL) notRead = 'DATABASE_URL is not set'
  else {
    const health = await dbHealth()
    if (!health.ok) notRead = health.error ?? 'it did not answer'
    else {
      try {
        const isolation = await tenantIsolationReport(project)
        seen = { ...(await operationsState(declared)), postgresql: health.serverVersion ?? '', isolation: { tables: isolation.tables.filter((table) => table.ok && !table.global).length, unprotected: isolation.unprotected } }
      } catch (cause) {
        notRead = (cause as Error).message
      }
    }
  }
  return {
    application: { name: applicationName(root), version: pkg.version ?? null, description: pkg.description ?? null },
    fellow: FELLOW_VERSION,
    generatedAt: new Date().toISOString(),
    modules: project.modules.flatMap(({ manifest }) => (manifest ? [{ id: manifest.id, name: manifest.name ?? manifest.id, version: manifest.version }] : [])),
    declared,
    notDeclared: (['backup', 'alerts', 'budget'] as const).filter((part) => declared[part] === undefined),
    mailChannel: channelConfigured('mail'),
    production: isProduction(),
    schedules: schedules.map(({ name, cron, next }) => ({ name, cron, next: next.toISOString() })),
    retention: {
      data: daily ? project.modules.flatMap(({ manifest }) => (manifest?.retention ?? []).map(({ table, days, description }) => ({ module: manifest!.id, table, days, description }))) : [],
      auditDays: (daily && auditDays) || null,
      operationsDays: daily ? (operationsDays ?? 30) : null,
    },
    seen,
    notRead,
  }
}

export const SHEET_LANGUAGES = ['en', 'pt-BR'] as const
export type SheetLanguage = (typeof SHEET_LANGUAGES)[number]

const UNITS = { en: { m: ['minute', 'minutes'], h: ['hour', 'hours'], d: ['day', 'days'] }, 'pt-BR': { m: ['minuto', 'minutos'], h: ['hora', 'horas'], d: ['dia', 'dias'] } }

const ago = (seconds: number, [inSeconds, inMinutes, inHours]: [string, string, string]) =>
  seconds < 120 ? `${seconds} ${inSeconds}` : seconds < 7200 ? `${Math.round(seconds / 60)} ${inMinutes}` : `${Math.round(seconds / 3600)} ${inHours}`

const TEXTS = {
  en: {
    title: 'Operations sheet',
    intro: (fellow: string, at: string) => `Written by \`fellow ops:sheet\` (Fellow ${fellow}) on ${at}. "Declared" is what the code of the application asks for. "Seen" is what the database of this installation shows at that moment.`,
    notRead: (reason: string) => `**The database was not read (${reason}), so this sheet has only what is declared.**`,
    declared: 'Declared',
    seen: 'Seen',
    unread: 'not read',
    runs: 'What runs',
    web: 'Web process',
    webDoes: 'Answers pages and API. `GET /__fellow/health` tells whether it is alive, and `GET /__fellow/ready` whether its services answer and how long the worker has been silent.',
    worker: 'Worker',
    workerDoes: 'Runs queued and scheduled work, deletes data past its time and sends the alerts.',
    silent: (seconds: number | null) => (seconds === null ? 'It never ran on this database.' : `Last sign of life ${ago(seconds, ['seconds', 'minutes', 'hours'])} before this sheet.`),
    database: 'Database',
    modules: 'Modules',
    backup: 'Backup',
    backupAsks: (every: string, keep: string) => `A complete copy every ${every}, kept for ${keep}`,
    backupSeen: (at: string, size: string, sha: string, kept: number) => `The newest verified copy is from ${at} (${size}, SHA-256 \`${sha}\`). Verified copies kept: ${kept}`,
    backupNone: 'No verified copy yet',
    late: 'IT IS LATE.',
    failed: (at: string, error: string) => `The last attempt, on ${at}, failed: ${error}`,
    backupNote: 'A copy counts only after it was read from beginning to end and found to have a record written moments before it was made. This sheet does not say where the copies are taken to: keep them on another machine too, and restore one from time to time.',
    alerts: 'Alerts',
    alertsTo: (to: string) => `One e-mail per episode to ${to}, when:`,
    olderThan: (limit: string) => `there is no verified copy of the database from the last ${limit}`,
    waiting: (limit: string) => `a job has been ready for more than ${limit}`,
    failing: (percent: string) => `more than ${percent} of the requests of the last 15 minutes failed on the server`,
    noChannel: '**The application has no mail channel configured here: the alerts go only to the log.**',
    notProduction: '**This installation is not in production (`NODE_ENV`): it sends no alerts.**',
    watched: (seconds: number) => `A worker last looked at these conditions ${ago(seconds, ['seconds', 'minutes', 'hours'])} before this sheet.`,
    notWatched: '**No worker has looked at these conditions yet: nobody would be told.**',
    open: 'Open now',
    none: 'none',
    alertsNote: 'The worker sends them. When the whole machine stops, only a monitor outside it can tell: point one at `/__fellow/ready`.',
    since: 'since',
    lastSeen: 'last seen',
    cost: 'Cost',
    ai: (usd: string) => `Artificial intelligence: up to US$ ${usd} per tenant in each calendar month (UTC), counted from what the providers report. Past it, new runs are refused. The price of servers is not part of this sheet.`,
    retention: 'Data that is deleted',
    data: 'Data',
    after: 'After',
    days: (days: number) => `${days} days`,
    never: 'never',
    audit: 'Audit trail',
    finished: 'Finished jobs and workflows, and delivered events',
    schedules: 'Scheduled work',
    name: 'Name',
    cron: 'When (cron, UTC)',
    next: 'Next run',
    isolation: 'Isolation between tenants',
    isolated: (tables: number) => `PostgreSQL itself keeps the rows of each tenant apart (row-level security, enabled and forced) in ${tables} tables.`,
    unprotected: (tables: string) => `**Not isolated: ${tables}.**`,
    notDeclared: 'Not declared',
    missing: { backup: 'Backup: the application does not say how often its database is copied.', alerts: 'Alerts: nobody is told when something stops.', budget: 'Cost of artificial intelligence: there is no ceiling.' },
  },
  'pt-BR': {
    title: 'Ficha de operação',
    intro: (fellow: string, at: string) => `Gerada por \`fellow ops:sheet\` (Fellow ${fellow}) em ${at}. "Declarado" é o que o código da aplicação pede. "Observado" é o que o banco de dados desta instalação mostra nesse momento.`,
    notRead: (reason: string) => `**O banco de dados não foi lido (${reason}); esta ficha traz só o que está declarado.**`,
    declared: 'Declarado',
    seen: 'Observado',
    unread: 'não lido',
    runs: 'O que está em execução',
    web: 'Processo web',
    webDoes: 'Responde às páginas e à API. `GET /__fellow/health` diz se ele está no ar, e `GET /__fellow/ready`, se os serviços de que depende respondem e há quanto tempo o trabalhador não dá sinal.',
    worker: 'Trabalhador',
    workerDoes: 'Executa as tarefas da fila e as agendadas, apaga os dados que passaram do prazo e envia os alertas.',
    silent: (seconds: number | null) => (seconds === null ? 'Nunca foi executado neste banco.' : `Último sinal ${ago(seconds, ['segundos', 'minutos', 'horas'])} antes desta ficha.`),
    database: 'Banco de dados',
    modules: 'Módulos',
    backup: 'Cópia de segurança',
    backupAsks: (every: string, keep: string) => `Uma cópia completa a cada ${every}, guardada por ${keep}`,
    backupSeen: (at: string, size: string, sha: string, kept: number) => `A cópia conferida mais nova é de ${at} (${size}, SHA-256 \`${sha}\`). Cópias conferidas guardadas: ${kept}`,
    backupNone: 'Ainda não há cópia conferida',
    late: 'ESTÁ ATRASADA.',
    failed: (at: string, error: string) => `A última tentativa, em ${at}, falhou: ${error}`,
    backupNote: 'Uma cópia só conta depois de ser lida do começo ao fim e de se achar nela um registro gravado instantes antes de ela ser feita. Esta ficha não diz para onde as cópias são levadas: guarde-as também em outra máquina e restaure uma de tempos em tempos.',
    alerts: 'Alertas',
    alertsTo: (to: string) => `Um e-mail por episódio para ${to}, quando:`,
    olderThan: (limit: string) => `não houver cópia conferida do banco nas últimas ${limit}`,
    waiting: (limit: string) => `uma tarefa estiver pronta há mais de ${limit}`,
    failing: (percent: string) => `mais de ${percent} das requisições dos últimos 15 minutos falharem no servidor`,
    noChannel: '**A aplicação não tem canal de e-mail configurado aqui: os alertas vão só para o log.**',
    notProduction: '**Esta instalação não está em produção (`NODE_ENV`): ela não envia alertas.**',
    watched: (seconds: number) => `Um trabalhador conferiu essas condições pela última vez ${ago(seconds, ['segundos', 'minutos', 'horas'])} antes desta ficha.`,
    notWatched: '**Nenhum trabalhador conferiu essas condições ainda: ninguém seria avisado.**',
    open: 'Abertos agora',
    none: 'nenhum',
    alertsNote: 'Quem envia é o trabalhador. Quando a máquina inteira para, só um monitor de fora percebe: aponte um para `/__fellow/ready`.',
    since: 'desde',
    lastSeen: 'visto pela última vez em',
    cost: 'Custo',
    ai: (usd: string) => `Inteligência artificial: até US$ ${usd} por órgão em cada mês do calendário (UTC), pelo que os fornecedores informam. Acima disso, novas execuções são recusadas. O preço dos servidores não faz parte desta ficha.`,
    retention: 'Dados que são apagados',
    data: 'Dados',
    after: 'Depois de',
    days: (days: number) => `${days} dias`,
    never: 'nunca',
    audit: 'Trilha de auditoria',
    finished: 'Tarefas e fluxos encerrados, e eventos entregues',
    schedules: 'Tarefas agendadas',
    name: 'Nome',
    cron: 'Quando (cron, UTC)',
    next: 'Próxima execução',
    isolation: 'Isolamento entre órgãos',
    isolated: (tables: number) => `O próprio PostgreSQL separa os registros de cada órgão (row-level security, ligado e forçado) em ${tables} tabelas.`,
    unprotected: (tables: string) => `**Sem isolamento: ${tables}.**`,
    notDeclared: 'Não declarado',
    missing: { backup: 'Cópia de segurança: a aplicação não diz de quanto em quanto tempo o banco é copiado.', alerts: 'Alertas: ninguém é avisado quando algo para.', budget: 'Custo de inteligência artificial: não há teto.' },
  },
}

export function renderSheet(sheet: OperationsSheet, language: SheetLanguage): string {
  const t = TEXTS[language]
  const { declared, seen, retention } = sheet
  const { backup, alerts, budget } = declared
  const at = (date: Date | string) => `${new Date(date).toISOString().slice(0, 16).replace('T', ' ')} UTC`
  const span = (duration: string) => {
    const count = Number.parseInt(duration, 10)
    return `${count} ${UNITS[language][duration.at(-1) as 'm' | 'h' | 'd'][count === 1 ? 0 : 1]}`
  }
  const number = (value: number, digits = 0) => value.toLocaleString(language, { maximumFractionDigits: digits })
  const cell = (value: string) => value.replaceAll('|', '\\|').replaceAll('\n', ' ')
  const table = (head: string[], rows: string[][]) => [`| ${head.join(' | ')} |`, `|${' --- |'.repeat(head.length)}`, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`)].join('\n')
  const bytes = (size: number) => (size < 1024 * 1024 ? `${number(size / 1024, 1)} KiB` : `${number(size / 1024 / 1024, 1)} MiB`)

  const copies = () => {
    if (!seen?.backup) return t.unread
    const { last, kept, attempt, lateAt } = seen.backup
    return [
      ...(new Date(lateAt) < new Date(sheet.generatedAt) ? [`**${t.late}**`] : []),
      `${last ? t.backupSeen(at(last.startedAt), bytes(last.bytes ?? 0), last.sha256 ?? '', kept) : t.backupNone}.`,
      ...(attempt?.error ? [t.failed(at(attempt.startedAt), attempt.error)] : []),
    ].join(' ')
  }
  const sections: [title: string, ...body: string[]][] = [
    [
      t.runs,
      table(['', ''], [
        [t.web, t.webDoes],
        [t.worker, `${t.workerDoes}${seen ? ` ${t.silent(seen.worker.silentSeconds)}` : ''}`],
        [t.database, seen ? `PostgreSQL ${seen.postgresql}` : `PostgreSQL (${t.unread})`],
        [t.modules, sheet.modules.map((module) => `${module.name} (\`${module.id}\` ${module.version})`).join(', ') || t.none],
      ]),
    ],
    ...(backup ? [[t.backup, table([t.declared, t.seen], [[`${t.backupAsks(span(backup.every), span(backup.keep))}.`, copies()]]), t.backupNote] as [string, ...string[]]] : []),
    ...(alerts
      ? [
          [
            t.alerts,
            [
              t.alertsTo(alerts.to.join(', ')),
              '',
              ...(alerts.when.backupOlderThan ? [`- ${t.olderThan(span(alerts.when.backupOlderThan))};`] : []),
              ...(alerts.when.queueWaiting ? [`- ${t.waiting(span(alerts.when.queueWaiting))};`] : []),
              ...(alerts.when.errorRate ? [`- ${t.failing(`${number(alerts.when.errorRate * 100, 1)}%`)};`] : []),
            ].join('\n').replace(/;$/, '.'),
            ...(!sheet.production ? [t.notProduction] : !seen ? [] : [seen.worker.watchedSeconds === null ? t.notWatched : t.watched(seen.worker.watchedSeconds)]),
            ...(sheet.mailChannel ? [] : [t.noChannel]),
            ...(seen ? [`${t.open}: ${seen.alerts.map((alert) => `${alert.title} (${t.since} ${at(alert.startedAt)}, ${t.lastSeen} ${at(alert.seenAt)})`).join('; ') || t.none}.`] : []),
            t.alertsNote,
          ] as [string, ...string[]],
        ]
      : []),
    ...(budget?.ai ? [[t.cost, t.ai(number(budget.ai.perTenantMonthlyUsd, 2))] as [string, ...string[]]] : []),
    [
      t.retention,
      table([t.data, t.after], [
        ...retention.data.map(({ table: name, days, description }) => [`${description} (\`${name}\`)`, t.days(days)]),
        [t.finished, retention.operationsDays === null ? t.never : t.days(retention.operationsDays)],
        [t.audit, retention.auditDays === null ? t.never : t.days(retention.auditDays)],
      ]),
    ],
    ...(sheet.schedules.length ? [[t.schedules, table([t.name, t.cron, t.next], sheet.schedules.map(({ name, cron, next }) => [`\`${name}\``, `\`${cron}\``, at(next)]))] as [string, ...string[]]] : []),
    ...(seen ? [[t.isolation, [t.isolated(seen.isolation.tables), ...(seen.isolation.unprotected.length ? [t.unprotected(seen.isolation.unprotected.join(', '))] : [])].join(' ')] as [string, ...string[]]] : []),
    ...(sheet.notDeclared.length ? [[t.notDeclared, sheet.notDeclared.map((part) => `- ${t.missing[part]}`).join('\n')] as [string, ...string[]]] : []),
  ]
  const { name, version, description } = sheet.application
  return [
    `# ${t.title}: ${name}${version ? ` ${version}` : ''}`,
    ...(description ? [description] : []),
    t.intro(sheet.fellow, at(sheet.generatedAt)),
    ...(sheet.notRead ? [t.notRead(sheet.notRead)] : []),
    ...sections.flatMap(([title, ...body]) => [`## ${title}`, ...body]),
  ].join('\n\n')
}

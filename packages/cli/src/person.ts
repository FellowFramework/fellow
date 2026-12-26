// Commands that change something in a database that is not of this computer wait for a person.
import { isProduction } from '@fellowframework/core/project'
import { APPROVAL_ACTIONS, commandDigest, findApproval, useUpApproval, type ApprovalAction } from './agent/approvals'
import { placeOf } from './database-address'
import { shellQuote } from './names'
import { EXIT, confirmInteractive, paint, personAtTerminal, type CommandContext, type CommandResult } from './runtime'

/**
 * A person confirms the command: here, at the terminal, or before, with `fellow approve`, for one time and one database.
 * Null when it may go on. Development on a database of this computer goes on without asking.
 */
export async function personConfirms(context: CommandContext, action: ApprovalAction, command: string, what: string): Promise<CommandResult | null> {
  const database = process.env.DATABASE_URL
  if (!database) return null
  if (!isProduction() && ['', 'localhost', '127.0.0.1', '[::1]'].includes(new URL(database).hostname)) return null
  if (findApproval(context.root, action, command, commandDigest(command, database))) {
    useUpApproval(context.root, action, command)
    return null
  }
  if (!personAtTerminal(context)) {
    return {
      exitCode: EXIT.FAILED,
      diagnostics: [
        {
          id: 'FW-APPROVAL-001',
          severity: 'error',
          rule: 'approval-required',
          message: `\`fellow ${command}\` ${what} in the database ${placeOf(database)}, and needs a person.`,
          suggestion: `Ask a person to run it in a terminal, or \`fellow approve ${action} ${shellQuote(command)}\` for somebody else to run it once.`,
        },
      ],
    }
  }
  console.log(`${paint.bold(APPROVAL_ACTIONS[action])}\n  command: fellow ${command}\n  database: ${placeOf(database)}\n`)
  return (await confirmInteractive('Go on? [y/N]: ')) ? null : { exitCode: EXIT.FAILED, text: 'Nothing was changed.' }
}

/** API given to reference solutions: the same operations an agent performs (CLI calls and file edits). */
export interface SolverContext {
  dir: string
  fellow(...args: string[]): Promise<{ exitCode: number; result: { ok: boolean; data: any; diagnostics: { id: string; message: string }[] } }>
  read(path: string): string
  write(path: string, content: string): void
  /** Replaces exactly one occurrence; throws when the text is not found (a stale assumption). */
  edit(path: string, from: string, to: string): void
}

/** Writes the plan of the task created by `task:new`, keeping the generated id and request. */
export async function plan(ctx: SolverContext, request: string, body: Record<string, unknown>): Promise<string> {
  const created = await ctx.fellow('task:new', request)
  const id = created.result.data.id as string
  const file = `.fellow/tasks/${id}/plan.json`
  const skeleton = JSON.parse(ctx.read(file))
  ctx.write(file, `${JSON.stringify({ id, request: skeleton.request, ...body }, null, 2)}\n`)
  const check = await ctx.fellow('task:check', id)
  if (check.exitCode !== 0) throw new Error(`Plan invalid: ${JSON.stringify(check.result.diagnostics)}`)
  return id
}

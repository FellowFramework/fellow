// Checked by the compiler (`bun run typecheck`), never run: what a value is after it travelled as JSON.
import { z, type AsJson } from '../src/index'
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const same = <T extends true>() => undefined as unknown as T
const id = z.uuid().brand<'notes.note'>()
const note = z.object({ id, title: z.string(), at: z.date(), done: z.date().nullable(), tags: z.array(z.string()), extra: z.unknown(), kind: z.enum(['a', 'b']).optional(), json: z.json(), pair: z.tuple([z.string(), z.date()]) })
type Note = AsJson<z.output<typeof note>>
declare const got: Note
same<Same<typeof got.at, string>>(); same<Same<typeof got.done, string | null>>(); same<Same<typeof got.id, z.output<typeof id>>>(); same<Same<typeof got.tags, string[]>>(); same<Same<typeof got.extra, unknown>>(); same<Same<typeof got.kind, 'a' | 'b' | undefined>>(); same<Same<typeof got.pair, [string, string]>>()
// @ts-expect-error a date reaches the browser as text
got.at.getTime()
new Date(got.at).getTime()
export const anything: AsJson<any> = got
export const blob: Blob = undefined as unknown as AsJson<Blob>
declare const json: z.output<typeof note>['json']
export const nested: AsJson<typeof json> = json

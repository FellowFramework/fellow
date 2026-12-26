import { createClient, useForm } from '../src/index'
declare module '@fellowframework/core' {
  interface AppTypes {
    strictForms: true
  }
}
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const same = <T extends true>() => undefined as unknown as T
type Body = { nome: string; quantidade: number; peso?: number | null; situacao: 'a' | 'b'; quando?: unknown; itens: string[] }
type Routes = { 'x.create': { params: undefined; query: undefined; body: Body; output: { id: string } }; 'x.read': { params: undefined; query: undefined; body: undefined; output: { id: string } }; 'x.kind': { params: undefined; query: undefined; body: { kind: 'a'; n: number } | { kind: 'b'; t: string }; output: null } }
const api = createClient<Routes>({})
const f = useForm(api, 'x.create', { nome: '', quantidade: 0, situacao: 'a', itens: [], confirma: '' })
same<Same<typeof f.data.nome, string>>(); same<Same<typeof f.data.quantidade, number>>(); same<Same<typeof f.data.situacao, 'a' | 'b'>>(); same<Same<typeof f.data.confirma, string>>(); same<Same<typeof f.data.peso, number | null | undefined>>(); same<Same<typeof f.data.itens, string[]>>()
declare const input: { name: string; value: string }
f.setData((before) => ({ ...before, [input.name]: input.value }))
f.setData('situacao', 'b'); f.setData('confirma', 'x'); f.setData('peso', null); f.setData('quando', '2026')
// @ts-expect-error a name that is not in the contract, nor in what the form started from
f.data.quantiadde
const g = useForm(api, 'x.create', { nome: '', quantidade: null, peso: null, situacao: '', itens: [] })
same<Same<typeof g.data.quantidade, number | '' | null>>(); same<Same<typeof g.data.situacao, 'a' | 'b' | ''>>(); same<Same<typeof g.data.nome, string>>()
g.setData('quantidade', '' as number | ''); g.setData('situacao', ''); g.setData({ peso: null }); g.setData((before) => ({ ...before, nome: 'x' }))
// @ts-expect-error a value of another type
g.setData('quantidade', 'dez')
// @ts-expect-error a name that is not in the contract
g.setData('quantiadde', 1)
// @ts-expect-error a required field that is missing
useForm(api, 'x.create', { nome: '' })
// @ts-expect-error a value of another type
useForm(api, 'x.create', { nome: '', quantidade: 'dez', situacao: 'a', itens: [] })
const old = useForm(api, 'x.create', {} as never)
same<Same<typeof old.data.nome, string>>()
const kind = useForm(api, 'x.kind', { kind: 'a', n: 1 })
if (kind.data.kind === 'b') kind.data.t.trim()
declare const wide: Body & Record<string, unknown>
same<Same<typeof w.data.nome, string>>(); const w = useForm(api, 'x.create', wide)
useForm<Routes, 'x.create'>(api, 'x.create', wide)

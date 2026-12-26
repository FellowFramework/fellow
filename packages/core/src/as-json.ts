/**
 * What an application chooses about its types, once, in `app.ts`:
 *
 *     import '@fellowframework/core'
 *     declare module '@fellowframework/core' {
 *       interface AppTypes {
 *         datesAsText: true
 *         strictForms: true
 *       }
 *     }
 *
 * - `datesAsText`: the output of a route and the props of a page have the types of what arrives, where a date is text.
 * - `strictForms`: the data of `useForm` has the fields of the route's body, and one that starts empty may be empty.
 *
 * Without them the types are the ones they always were.
 */
export interface AppTypes {}

type Plain = string | number | boolean | null | undefined | readonly Plain[] | { readonly [key: string]: Plain }

/**
 * A value after it travelled as JSON, which is what a browser gets: a date is the text of its instant, a function is not
 * there. A file or a stream is left as it is.
 */
export type AsJson<T> = 0 extends 1 & T
  ? T
  : T extends Plain | Blob | ArrayBuffer | ReadableStream | Response
    ? T
    : T extends { toJSON(): infer Text }
      ? AsJson<Text>
      : T extends bigint | symbol | ((...args: never) => unknown)
        ? never
        : T extends object
          ? { [K in keyof T]: AsJson<T[K]> }
          : T

/** What a client sees of an output: with `datesAsText`, what arrives; without it, the type of the server. */
export type Arrived<T> = AppTypes extends { datesAsText: true } ? AsJson<T> : T

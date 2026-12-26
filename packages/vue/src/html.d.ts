import type { DefineComponent, HTMLAttributes } from 'vue'

/**
 * HTML that browsers have and the types of Vue 3.5 do not, for the check of `.vue` files. It is a `.d.ts` on purpose: when
 * Vue declares one of these in another way, `skipLibCheck` keeps the difference out of the application.
 */
declare module 'vue' {
  interface HTMLAttributes {
    popover?: '' | 'auto' | 'manual' | 'hint' | boolean | undefined
    /** Inertia: of two elements of `<Head>` with the same key, the one of the page takes the place of the layout's. */
    'head-key'?: string | undefined
  }
  interface ButtonHTMLAttributes {
    popovertarget?: string | undefined
    popovertargetaction?: 'show' | 'hide' | 'toggle' | undefined
    commandfor?: string | undefined
    command?: string | undefined
  }
  interface InputHTMLAttributes {
    popovertarget?: string | undefined
    popovertargetaction?: 'show' | 'hide' | 'toggle' | undefined
    webkitdirectory?: '' | boolean | undefined
  }
  /** `<search>` and the elements of `@fellowframework/ask`: a name Vue does not know as HTML is looked up among the components. */
  interface GlobalComponents {
    search: DefineComponent<HTMLAttributes>
    'fellow-ask': DefineComponent<HTMLAttributes & { source?: string; subject?: string; suggestions?: string; button?: string }>
    'fellow-comments': DefineComponent<HTMLAttributes & { slug?: string; api?: string; auth?: string; heading?: string }>
  }
}

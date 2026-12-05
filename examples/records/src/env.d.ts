declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<any, any, any>
  export default component
}
declare module '*.css' {}
declare module '*.scss' {}
declare module '*.sass' {}

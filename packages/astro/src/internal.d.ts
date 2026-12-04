declare module 'virtual:fellow:options' {
  export interface FellowInternalOptions {
    root: string
    projectRoot: string
    base: string
    repository?: string
    site?: string
    llms?: string
    llmsFull?: string
    indexMarkdown?: string
    sitemapInclude?: string[]
    sitemapExclude?: string[]
    vars?: Record<string, string>
    linkHeader: boolean
    llmsEnabled: boolean
    indexMarkdownEnabled: boolean
    markdownEnabled: boolean
    topicSlugs: string[]
  }
  const options: FellowInternalOptions
  export default options
}

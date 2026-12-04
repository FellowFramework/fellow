import type { MiddlewareHandler } from 'astro'
import options from 'virtual:fellow:options'
import { applyAgentHeaders } from './headers'

export const onRequest: MiddlewareHandler = async (context, next) => {
  const response = await next()
  if (!options.linkHeader) return response
  const pathname = new URL(context.request.url).pathname
  return applyAgentHeaders(response, pathname, {
    site: context.site?.origin ?? options.site,
    base: options.base,
    llms: options.llmsEnabled,
    indexMarkdown: options.indexMarkdownEnabled,
    markdown: options.markdownEnabled,
    topics: new Set(options.topicSlugs),
  })
}

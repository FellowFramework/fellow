import type { APIRoute } from 'astro'
import options from 'virtual:fellow:options'
import { renderIndexMarkdown } from '../docs'

export const prerender = true

export const GET: APIRoute = ({ site }) =>
  new Response(
    renderIndexMarkdown({
      root: options.root,
      projectRoot: options.projectRoot,
      base: options.base,
      repository: options.repository,
      site: site?.origin ?? options.site,
      template: options.indexMarkdown ?? '',
      vars: options.vars,
    }),
    { headers: { 'content-type': 'text/markdown; charset=utf-8' } },
  )

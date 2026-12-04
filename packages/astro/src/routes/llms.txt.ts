import type { APIRoute } from 'astro'
import options from 'virtual:fellow:options'
import { renderLlmsTxt } from '../docs'

export const prerender = true

export const GET: APIRoute = ({ site }) =>
  new Response(
    renderLlmsTxt({
      root: options.root,
      projectRoot: options.projectRoot,
      base: options.base,
      repository: options.repository,
      site: site?.origin ?? options.site,
      template: options.llms,
      vars: options.vars,
    }),
    { headers: { 'content-type': 'text/plain; charset=utf-8' } },
  )

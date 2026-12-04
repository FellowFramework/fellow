import type { APIRoute } from 'astro'
import options from 'virtual:fellow:options'
import { renderLlmsFullTxt } from '../docs'

export const prerender = true

export const GET: APIRoute = ({ site }) =>
  new Response(
    renderLlmsFullTxt({
      root: options.root,
      projectRoot: options.projectRoot,
      base: options.base,
      repository: options.repository,
      site: site?.origin ?? options.site,
      template: options.llmsFull,
      vars: options.vars,
    }),
    { headers: { 'content-type': 'text/plain; charset=utf-8' } },
  )

import type { APIRoute } from 'astro'
import options from 'virtual:fellow:options'
import { renderSitemapXml } from '../docs'

export const prerender = true

export const GET: APIRoute = ({ site }) =>
  new Response(
    renderSitemapXml({
      root: options.root,
      base: options.base,
      site: site?.origin ?? options.site,
      include: options.sitemapInclude,
      exclude: options.sitemapExclude,
    }),
    { headers: { 'content-type': 'application/xml; charset=utf-8' } },
  )

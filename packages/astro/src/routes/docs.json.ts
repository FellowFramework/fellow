import type { APIRoute } from 'astro'
import options from 'virtual:fellow:options'
import { renderDocsJson } from '../docs'

export const prerender = true

export const GET: APIRoute = () =>
  new Response(renderDocsJson({ root: options.root }), { headers: { 'content-type': 'application/json; charset=utf-8' } })

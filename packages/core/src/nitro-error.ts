import { renderNotFoundPage } from './page'

/** Paths that are never pages: API routes, built assets and framework endpoints keep Nitro's JSON 404. */
const NOT_PAGES = /^\/(?:api|_fellow|__fellow)(?:\/|$)/

/**
 * Nitro error handler registered by `fellowNitro()`. A browser visit (GET or HEAD accepting `text/html`) to a URL
 * that nothing handles gets the application's error page with status 404, and an Inertia visit is sent there with a
 * full load; everything else returns nothing, so Nitro's built-in handler answers with JSON as before.
 */
export default async function fellowErrorHandler(error: { status?: number; unhandled?: boolean }, event: { req: Request }): Promise<Response | undefined> {
  if (error.status !== 404 || error.unhandled) return undefined
  const request = event.req
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined
  if (!(request.headers.get('accept') ?? '').includes('text/html')) return undefined
  // An Inertia visit (an in-app link) cannot take a document: 409 + X-Inertia-Location makes the client load the URL
  // in full, and that visit gets the error page below.
  if (request.headers.has('x-inertia')) return new Response(null, { status: 409, headers: { 'x-inertia-location': request.url } })
  if (NOT_PAGES.test(new URL(request.url).pathname)) return undefined
  const response = await renderNotFoundPage(request)
  // The same URL answers JSON to other clients: caches must key on Accept.
  response.headers.set('vary', 'Accept, X-Inertia')
  return request.method === 'HEAD' ? new Response(null, { status: response.status, headers: response.headers }) : response
}

/**
 * The answer to `HEAD`. Nitro takes it to the handler of `GET` and leaves the body out, without telling whoever writes it: a
 * stream would go on for ever, with its subscriptions and timers, for a client that heard everything it asked for.
 */
export function answerHead(request: Request, response: Response): Response {
  if (request.method !== 'HEAD' || !response.body) return response
  void response.body.cancel().catch(() => undefined)
  return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers })
}

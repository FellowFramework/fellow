import { useCallback, useMemo, useRef, useState } from 'react'
import type { AiUsage } from '@fellowframework/core/ai'

export interface UseAiStreamOptions {
  /** CSRF token accessor for session-authenticated POST requests. */
  csrfToken?: () => string | null | undefined
  /** Extra headers merged into the fetch request. */
  headers?: Record<string, string>
  /** Called on each incoming text delta. */
  onDelta?: (delta: string) => void
  /** Called once the stream completes cleanly. */
  onDone?: (result: { text: string; usage?: AiUsage }) => void
}

export interface AiStreamState {
  text: string
  streaming: boolean
  error: string | null
  errorCode: string | null
  usage: AiUsage | null
  start(body: unknown): Promise<void>
  stop(): void
  reset(): void
}

/**
 * React hook for consuming Fellow AI SSE streams (`toSseResponse`) over POST `fetch()` + `ReadableStream`.
 * Supports CSRF tokens, custom headers, and immediate upstream cancellation via `stop()`.
 */
export function useAiStream(url: string, options: UseAiStreamOptions = {}): AiStreamState {
  const [text, setText] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [usage, setUsage] = useState<AiUsage | null>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const optionsRef = useRef(options)
  optionsRef.current = options

  const stop = useCallback(() => {
    controllerRef.current?.abort()
    controllerRef.current = null
    setStreaming(false)
  }, [])

  const reset = useCallback(() => {
    stop()
    setText('')
    setError(null)
    setErrorCode(null)
    setUsage(null)
  }, [stop])

  const start = useCallback(
    async (body: unknown) => {
      stop()
      setText('')
      setError(null)
      setErrorCode(null)
      setUsage(null)
      setStreaming(true)
      const controller = new AbortController()
      controllerRef.current = controller
      const csrf = optionsRef.current.csrfToken?.()
      let accumulated = ''
      let lastUsage: AiUsage | undefined
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
            ...(csrf ? { 'x-csrf-token': csrf } : {}),
            ...(optionsRef.current.headers ?? {}),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        if (!response.ok || !response.body) {
          const payload = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null
          setErrorCode(payload?.error?.code ?? `http.${response.status}`)
          setError(payload?.error?.message ?? `Request failed (${response.status}).`)
          return
        }
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const rawLine of lines) {
            const line = rawLine.trim()
            if (!line.startsWith('data:')) continue
            const json = line.slice(5).trim()
            if (!json || json === '[DONE]') continue
            let event: { type?: string; text?: string; usage?: AiUsage; code?: string; message?: string }
            try {
              event = JSON.parse(json)
            } catch {
              continue
            }
            if (event.type === 'delta' && typeof event.text === 'string') {
              accumulated += event.text
              setText(accumulated)
              optionsRef.current.onDelta?.(event.text)
            } else if (event.type === 'usage' && event.usage) {
              lastUsage = event.usage
              setUsage(event.usage)
            } else if (event.type === 'error') {
              setErrorCode(event.code ?? 'ai.stream_error')
              setError(event.message ?? 'Stream error.' )
            } else if (event.type === 'done') {
              if (event.usage) {
                lastUsage = event.usage
                setUsage(event.usage)
              }
              optionsRef.current.onDone?.({ text: accumulated, usage: lastUsage })
            }
          }
        }
      } catch (cause) {
        if ((cause as { name?: string })?.name !== 'AbortError') {
          setErrorCode('network.error')
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      } finally {
        setStreaming(false)
        controllerRef.current = null
      }
    },
    [url, stop],
  )

  return useMemo(() => ({ text, streaming, error, errorCode, usage, start, stop, reset }), [text, streaming, error, errorCode, usage, start, stop, reset])
}

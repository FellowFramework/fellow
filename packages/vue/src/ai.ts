import { ref, type Ref } from 'vue'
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
  text: Ref<string>
  streaming: Ref<boolean>
  error: Ref<string | null>
  errorCode: Ref<string | null>
  usage: Ref<AiUsage | null>
  start(body: unknown): Promise<void>
  stop(): void
  reset(): void
}

/**
 * Vue composable for consuming Fellow AI SSE streams (`toSseResponse`) over POST `fetch()` + `ReadableStream`.
 * Supports CSRF tokens, custom headers, and immediate upstream cancellation via `stop()`.
 */
export function useAiStream(url: string, options: UseAiStreamOptions = {}): AiStreamState {
  const text = ref('')
  const streaming = ref(false)
  const error = ref<string | null>(null)
  const errorCode = ref<string | null>(null)
  const usage = ref<AiUsage | null>(null)
  let controller: AbortController | null = null

  const stop = () => {
    controller?.abort()
    controller = null
    streaming.value = false
  }

  const reset = () => {
    stop()
    text.value = ''
    error.value = null
    errorCode.value = null
    usage.value = null
  }

  const start = async (body: unknown) => {
    stop()
    text.value = ''
    error.value = null
    errorCode.value = null
    usage.value = null
    streaming.value = true
    controller = new AbortController()
    const csrf = options.csrfToken?.()
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(csrf ? { 'x-csrf-token': csrf } : {}),
          ...(options.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (!response.ok || !response.body) {
        const payload = (await response.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null
        errorCode.value = payload?.error?.code ?? `http.${response.status}`
        error.value = payload?.error?.message ?? `Request failed (${response.status}).`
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
            text.value += event.text
            options.onDelta?.(event.text)
          } else if (event.type === 'usage' && event.usage) {
            usage.value = event.usage
          } else if (event.type === 'error') {
            errorCode.value = event.code ?? 'ai.stream_error'
            error.value = event.message ?? 'Stream error.'
          } else if (event.type === 'done') {
            if (event.usage) usage.value = event.usage
            options.onDone?.({ text: text.value, usage: usage.value ?? undefined })
          }
        }
      }
    } catch (cause) {
      if ((cause as { name?: string })?.name !== 'AbortError') {
        errorCode.value = 'network.error'
        error.value = cause instanceof Error ? cause.message : String(cause)
      }
    } finally {
      streaming.value = false
      controller = null
    }
  }

  return { text, streaming, error, errorCode, usage, start, stop, reset }
}

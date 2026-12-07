import { getCurrentScope, onScopeDispose, ref, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue'

export interface ChannelMessage<T = unknown> {
  channel: string
  event: string
  data: T
  id: string
  at: string
}

export interface ChannelSubscription {
  /** True while the stream is open. */
  connected: Ref<boolean>
  close(): void
}

/**
 * Listens to Fellow broadcast channels over Server-Sent Events (`/__fellow/events`).
 * Every frame is a `message` event whose JSON carries the broadcast `event` name.
 * Reconnects automatically; `onReconnect` lets the page reload state it may have missed.
 * Closed automatically when the calling component (or effect scope) is disposed.
 */
export function subscribeChannel<T = unknown>(
  channels: MaybeRefOrGetter<string | string[]>,
  onMessage: (message: ChannelMessage<T>) => void,
  options: { onReconnect?: () => void; baseUrl?: string; query?: Record<string, string> } = {},
): ChannelSubscription {
  const connected = ref(false)
  let source: EventSource | undefined
  let opened = false

  const open = () => {
    source?.close()
    const names = ([] as string[]).concat(toValue(channels)).filter(Boolean)
    if (names.length === 0 || typeof EventSource === 'undefined') return
    const url = new URL(`${options.baseUrl ?? ''}/__fellow/events`, typeof location === 'undefined' ? 'http://localhost' : location.href)
    for (const name of names) url.searchParams.append('channel', name)
    for (const [k, v] of Object.entries(options.query ?? {})) if (k !== 'channel' && v !== undefined) url.searchParams.set(k, v)
    source = new EventSource(url, { withCredentials: true })
    const handle = (event: MessageEvent) => {
      try {
        onMessage(JSON.parse(event.data) as ChannelMessage<T>)
      } catch {
        // Malformed frames are ignored.
      }
    }
    source.onopen = () => {
      connected.value = true
      if (opened) options.onReconnect?.()
      opened = true
    }
    source.onerror = () => {
      connected.value = false
    }
    source.onmessage = handle
  }

  const stop = watch(() => JSON.stringify(toValue(channels)), open, { immediate: true })
  const close = () => {
    stop()
    source?.close()
    connected.value = false
  }
  if (getCurrentScope()) onScopeDispose(close)
  return { connected, close }
}

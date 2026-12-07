import { useCallback, useEffect, useRef, useState } from 'react'

export interface ChannelMessage<T = unknown> {
  channel: string
  event: string
  data: T
  id: string
  at: string
}

export interface ChannelSubscription {
  /** True while the stream is open. */
  readonly connected: boolean
  close(): void
}

/**
 * Imperative subscription to Fellow broadcast channels over Server-Sent Events (`/__fellow/events`).
 * Reconnects automatically; `onReconnect` lets the caller reload state it may have missed.
 */
export function subscribeChannel<T = unknown>(
  channels: string | string[],
  onMessage: (message: ChannelMessage<T>) => void,
  options: { onReconnect?: () => void; onStateChange?: (connected: boolean) => void; baseUrl?: string; query?: Record<string, string> } = {},
): ChannelSubscription {
  let connected = false
  let source: EventSource | undefined
  let opened = false

  const names = ([] as string[]).concat(channels).filter(Boolean)
  if (names.length > 0 && typeof EventSource !== 'undefined') {
    const url = new URL(`${options.baseUrl ?? ''}/__fellow/events`, typeof location === 'undefined' ? 'http://localhost' : location.href)
    for (const name of names) url.searchParams.append('channel', name)
    for (const [k, v] of Object.entries(options.query ?? {})) if (k !== 'channel' && v !== undefined) url.searchParams.set(k, v)
    source = new EventSource(url, { withCredentials: true })
    source.onopen = () => {
      connected = true
      options.onStateChange?.(true)
      if (opened) options.onReconnect?.()
      opened = true
    }
    source.onerror = () => {
      connected = false
      options.onStateChange?.(false)
    }
    source.onmessage = (event: MessageEvent) => {
      try {
        onMessage(JSON.parse(event.data) as ChannelMessage<T>)
      } catch {
        // Malformed frames are ignored.
      }
    }
  }

  return {
    get connected() {
      return connected
    },
    close() {
      source?.close()
      connected = false
      options.onStateChange?.(false)
    },
  }
}

/**
 * React hook for Fellow Server-Sent Events broadcast channels (`/__fellow/events`).
 * Automatically opens on mount, keeps callbacks fresh without reconnecting, and closes on unmount.
 */
export function useChannel<T = unknown>(
  channels: string | string[],
  onMessage: (message: ChannelMessage<T>) => void,
  options: { onReconnect?: () => void; baseUrl?: string; query?: Record<string, string> } = {},
): { connected: boolean; close(): void } {
  const [connected, setConnected] = useState(false)
  const onMessageRef = useRef(onMessage)
  onMessageRef.current = onMessage
  const onReconnectRef = useRef(options.onReconnect)
  onReconnectRef.current = options.onReconnect
  const subRef = useRef<ChannelSubscription | null>(null)
  const key = JSON.stringify(([] as string[]).concat(channels))
  const queryKey = JSON.stringify(options.query ?? null)

  useEffect(() => {
    const list = JSON.parse(key) as string[]
    const query = JSON.parse(queryKey) as Record<string, string> | null
    const sub = subscribeChannel<T>(list, (message) => onMessageRef.current(message), {
      baseUrl: options.baseUrl,
      ...(query ? { query } : {}),
      onReconnect: () => onReconnectRef.current?.(),
      onStateChange: setConnected,
    })
    subRef.current = sub
    return () => {
      sub.close()
      subRef.current = null
    }
  }, [key, queryKey, options.baseUrl])

  const close = useCallback(() => subRef.current?.close(), [])
  return { connected, close }
}

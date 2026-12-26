/** The value of `<input type="datetime-local">` for an instant, in the time zone of who looks at it. Empty for no instant. */
export function localDateTime(value: unknown): string {
  const date = value instanceof Date ? value : typeof value === 'string' && value !== '' ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) return ''
  const two = (part: number) => String(part).padStart(2, '0')
  return `${String(date.getFullYear()).padStart(4, '0')}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`
}

/**
 * The instant typed in `<input type="datetime-local">`, or null when it is empty. The input gives the time of the person's
 * clock without saying the zone, and a server in another one would read it as its own.
 */
export function dateTimeOf(event: { readonly target: EventTarget | null }): string | null {
  const { value } = event.target as HTMLInputElement
  const date = new Date(value)
  return value === '' || Number.isNaN(date.getTime()) ? null : date.toISOString()
}

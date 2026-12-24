/**
 * One process of the load generator (`run.ts` starts several): keeps `connections` requests in flight for `seconds`
 * and writes every latency to stdout as 32-bit floats, in milliseconds. Requests that do not answer 2xx are written
 * as a negative number, so the parent counts them apart.
 *
 *   bun load.ts <url> <seconds> <connections> [bearer token]
 */
const [url, seconds, connections, token] = process.argv.slice(2) as [string, string, string, string | undefined]
const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
const latencies: number[] = []
const end = performance.now() + Number(seconds) * 1000
await Promise.all(
  Array.from({ length: Number(connections) }, async () => {
    while (performance.now() < end) {
      const started = performance.now()
      const response = await fetch(url, { headers }).catch(() => null)
      await response?.arrayBuffer()
      const elapsed = performance.now() - started
      latencies.push(response?.ok ? elapsed : -elapsed)
    }
  }),
)
await Bun.write(Bun.stdout, new Uint8Array(Float32Array.from(latencies).buffer))

export {}

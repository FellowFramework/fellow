import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureStorage, FILES_PATH, localDisk, memoryDisk, runAsTenant, s3Disk, serveSignedFile, signedFileUrl, storage } from '../src/index'
import { resetEnv } from '../src/config'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8])
const tenant = crypto.randomUUID()
const other = crypto.randomUUID()
const saved = { secret: process.env.FELLOW_SECRET, previous: process.env.FELLOW_SECRET_PREVIOUS }

const fetchFile = (url: string, init: RequestInit = {}) => serveSignedFile(new Request(new URL(url, 'http://app.test'), init))

beforeAll(async () => {
  process.env.FELLOW_SECRET = 'files-test-secret-with-more-than-32-characters'
  delete process.env.FELLOW_SECRET_PREVIOUS
  resetEnv()
  configureStorage(localDisk(mkdtempSync(join(tmpdir(), 'fellow-files-'))))
  await runAsTenant(tenant, async () => {
    await storage.put('logos/logo.png', PNG)
    await storage.put('docs/ata da reunião.pdf', '%PDF-1.7 test')
    await storage.put('uploads/page.html', '<script>alert(document.cookie)</script>')
    await storage.put('uploads/drawing.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  })
  await runAsTenant(other, () => storage.put('logos/logo.png', new Uint8Array([9, 9, 9])))
})

afterAll(() => {
  setSystemTime()
  process.env.FELLOW_SECRET = saved.secret
  if (saved.previous === undefined) delete process.env.FELLOW_SECRET_PREVIOUS
  else process.env.FELLOW_SECRET_PREVIOUS = saved.previous
  resetEnv()
  configureStorage(memoryDisk())
})

describe('storage.temporaryUrl on a disk that cannot presign', () => {
  test('signs a relative /__fellow/files URL that serves the file inline, privately cached until it expires', async () => {
    const url = await runAsTenant(tenant, () => storage.temporaryUrl('logos/logo.png', 3600))
    expect(url).toStartWith(`${FILES_PATH}tenants/${tenant}/logos/logo.png?expires=`)
    const response = await fetchFile(url)
    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(response.headers.get('content-disposition')).toBe(`inline; filename="logo.png"; filename*=UTF-8''logo.png`)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('content-security-policy')).toContain('sandbox')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get('cache-control') ?? '')?.[1])
    expect(response.headers.get('cache-control')).toStartWith('private, ')
    expect(maxAge).toBeGreaterThanOrEqual(3600)
    expect(maxAge).toBeLessThanOrEqual(3960)
  })

  test('cache: false answers no-store, and the choice is signed: it can be neither removed nor added', async () => {
    const url = await runAsTenant(tenant, () => storage.temporaryUrl('logos/logo.png', 600, { cache: false }))
    expect(new URL(url, 'http://app.test').searchParams.get('cache')).toBe('no-store')
    const fresh = await fetchFile(url)
    expect(fresh.status).toBe(200)
    expect(fresh.headers.get('cache-control')).toBe('no-store')
    const withoutChoice = new URL(url, 'http://app.test')
    withoutChoice.searchParams.delete('cache')
    expect((await fetchFile(withoutChoice.toString())).status).toBe(403)
    const cached = new URL(await runAsTenant(tenant, () => storage.temporaryUrl('logos/logo.png', 600)), 'http://app.test')
    cached.searchParams.set('cache', 'no-store')
    expect((await fetchFile(cached.toString())).status).toBe(403)
    const unknown = new URL(url, 'http://app.test')
    unknown.searchParams.set('cache', 'yes')
    expect((await fetchFile(unknown.toString())).status).toBe(403)
  })

  test('URLs issued before the cache option (1.0.0-alpha.28 and .29) keep their signature and still work', async () => {
    const key = `tenants/${tenant}/logos/logo.png`
    const expires = Math.floor(Date.now() / 1000) + 600
    const legacy = new Bun.CryptoHasher('sha256', process.env.FELLOW_SECRET!).update(JSON.stringify(['fellow:file-url:v1', key, expires, ''])).digest('base64url')
    const response = await fetchFile(`${FILES_PATH}${key}?expires=${expires}&signature=${legacy}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toStartWith('private, max-age=')
  })

  test('the same file asked again within the rounding window (a tenth of the lifetime, at most an hour) gets the same URL', async () => {
    setSystemTime(new Date('2026-12-08T12:05:00Z'))
    const first = await runAsTenant(tenant, () => storage.temporaryUrl('logos/logo.png', 86_400))
    setSystemTime(new Date('2026-12-08T12:55:00Z'))
    const second = await runAsTenant(tenant, () => storage.temporaryUrl('logos/logo.png', 86_400))
    setSystemTime()
    expect(second).toBe(first)
  })

  test('refuses a tampered signature, another key, a changed expiry or download name, and a traversal path', async () => {
    const url = new URL(await runAsTenant(tenant, () => storage.temporaryUrl('logos/logo.png')), 'http://app.test')
    const tamper = (change: (target: URL) => void) => {
      const target = new URL(url)
      change(target)
      return fetchFile(target.href)
    }
    const signature = url.searchParams.get('signature')!
    const cases = [
      await tamper((t) => t.searchParams.set('signature', `${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`)),
      await tamper((t) => t.searchParams.delete('signature')),
      await tamper((t) => (t.pathname = t.pathname.replace(tenant, other))),
      await tamper((t) => t.searchParams.set('expires', String(Number(t.searchParams.get('expires')) + 3600))),
      await tamper((t) => t.searchParams.set('download', 'x.png')),
      await tamper((t) => (t.pathname = `${FILES_PATH}tenants/${tenant}/logos/..%2F..%2F${other}/logos/logo.png`)),
      await tamper((t) => (t.pathname = `${FILES_PATH}tenants/${tenant}/logos/%2e%2e/logo.png`)),
    ]
    for (const response of cases) {
      expect(response.status).toBe(403)
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe('storage.url_invalid')
      expect(response.headers.get('cache-control')).toBe('no-store')
    }
  })

  test('a key with line breaks cannot be re-cut into another key, expiry and download name', async () => {
    const future = Math.floor(Date.now() / 1000) + 30 * 24 * 3600 // beyond the 7-day cap
    const crafted = new URL(signedFileUrl(`tenants/${tenant}/logos/logo.png\n${future}\nx`, 60), 'http://app.test')
    const expires = crafted.searchParams.get('expires')!
    const forged = new URL(`${FILES_PATH}tenants/${tenant}/logos/logo.png`, 'http://app.test')
    forged.searchParams.set('expires', String(future))
    forged.searchParams.set('download', `x\n${expires}\n`)
    forged.searchParams.set('signature', crafted.searchParams.get('signature')!)
    const response = await fetchFile(forged.href)
    expect(response.status).toBe(403)
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('storage.url_invalid')
  })

  test('an expired URL answers 403 storage.url_expired; a deleted file answers 404', async () => {
    setSystemTime(new Date('2026-12-08T12:00:00Z'))
    const url = await runAsTenant(tenant, () => storage.temporaryUrl('logos/logo.png', 60))
    setSystemTime(new Date('2026-12-08T12:10:00Z'))
    const expired = await fetchFile(url)
    setSystemTime()
    expect(expired.status).toBe(403)
    expect(((await expired.json()) as { error: { code: string } }).error.code).toBe('storage.url_expired')

    const gone = await runAsTenant(tenant, async () => {
      await storage.put('tmp/gone.txt', 'x')
      const link = storage.temporaryUrl('tmp/gone.txt')
      await storage.delete('tmp/gone.txt')
      return link
    })
    expect((await fetchFile(gone)).status).toBe(404)
  })

  test('HTML, SVG and unknown types are always downloads; download names a PDF with a UTF-8 name', async () => {
    for (const path of ['uploads/page.html', 'uploads/drawing.svg']) {
      const response = await fetchFile(await runAsTenant(tenant, () => storage.temporaryUrl(path)))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-disposition')).toStartWith('attachment;')
      expect(response.headers.get('content-security-policy')).toContain('sandbox')
    }
    const pdf = await fetchFile(await runAsTenant(tenant, () => storage.temporaryUrl('docs/ata da reunião.pdf')))
    expect(pdf.headers.get('content-type')).toBe('application/pdf')
    expect(pdf.headers.get('content-disposition')).toStartWith('inline;')
    const named = await fetchFile(await runAsTenant(tenant, () => storage.temporaryUrl('docs/ata da reunião.pdf', 300, { download: 'Ata de 8/12 – reunião.pdf' })))
    expect(named.headers.get('content-disposition')).toBe(
      `attachment; filename="Ata de 8/12 _ reuni_o.pdf"; filename*=UTF-8''${encodeURIComponent('Ata de 8/12 – reunião.pdf')}`,
    )
  })

  test('serves a single byte range, refuses an unsatisfiable one, and HEAD sends headers only', async () => {
    const url = await runAsTenant(tenant, () => storage.temporaryUrl('logos/logo.png'))
    const part = await fetchFile(url, { headers: { range: 'bytes=8-11' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe(`bytes 8-11/${PNG.length}`)
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(PNG.slice(8, 12))
    const tail = await fetchFile(url, { headers: { range: 'bytes=-4' } })
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(PNG.slice(-4))
    const bad = await fetchFile(url, { headers: { range: 'bytes=99-' } })
    expect(bad.status).toBe(416)
    expect(bad.headers.get('content-range')).toBe(`bytes */${PNG.length}`)
    const head = await fetchFile(url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(PNG.length))
    expect(await head.text()).toBe('')
    expect((await fetchFile(url, { method: 'POST' })).status).toBe(405)
  })

  test('URLs signed before a FELLOW_SECRET rotation keep working while it is FELLOW_SECRET_PREVIOUS', async () => {
    const url = await runAsTenant(tenant, () => storage.temporaryUrl('logos/logo.png'))
    process.env.FELLOW_SECRET_PREVIOUS = process.env.FELLOW_SECRET
    process.env.FELLOW_SECRET = 'files-test-rotated-secret-with-more-than-32-chars'
    resetEnv()
    try {
      expect((await fetchFile(url)).status).toBe(200)
      delete process.env.FELLOW_SECRET_PREVIOUS
      resetEnv()
      expect((await fetchFile(url)).status).toBe(403)
    } finally {
      process.env.FELLOW_SECRET = 'files-test-secret-with-more-than-32-characters'
      resetEnv()
    }
  })

  test('works on the memory disk too, and rejects a lifetime outside 1 s to 7 days', async () => {
    const disk = memoryDisk()
    configureStorage(disk)
    try {
      await disk.put(`tenants/${tenant}/a.png`, PNG, { contentType: 'image/png' })
      const response = await fetchFile(await runAsTenant(tenant, () => storage.temporaryUrl('a.png')))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('image/png')
      for (const seconds of [0, -1, 1.5, 7 * 24 * 3600 + 1]) {
        expect(() => runAsTenant(tenant, () => storage.temporaryUrl('a.png', seconds))).toThrow(expect.objectContaining({ code: 'storage.invalid_expiry' }))
      }
      expect(() => signedFileUrl('../escape', 60)).toThrow(expect.objectContaining({ code: 'storage.invalid_path' }))
    } finally {
      configureStorage(localDisk(mkdtempSync(join(tmpdir(), 'fellow-files-'))))
    }
  })

  test('S3 keeps presigning, and download becomes the presigned content-disposition', () => {
    const disk = s3Disk({ accessKeyId: 'test', secretAccessKey: 'test', bucket: 'files', endpoint: 'http://127.0.0.1:9' })
    const url = new URL(disk.temporaryUrl!('tenants/t/report.pdf', 600, { download: 'relatório.pdf' }))
    expect(url.pathname).toContain('report.pdf')
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600')
    expect(url.searchParams.get('response-content-disposition')).toBe(`attachment; filename="relat_rio.pdf"; filename*=UTF-8''${encodeURIComponent('relatório.pdf')}`)
  })

  test('on S3, cache: false gets a Fellow URL that streams the object through the application', async () => {
    // A minimal S3 endpoint: Bun's S3 client asks HEAD (exists) and GET (contents) for the object.
    const body = new TextEncoder().encode('%PDF-1.7 from the bucket')
    const requests: string[] = []
    const bucket = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        const path = new URL(request.url).pathname
        requests.push(`${request.method} ${path}`)
        if (path !== `/files/tenants/${tenant}/report.pdf`) return new Response(null, { status: 404 })
        const headers = { 'content-type': 'application/pdf', 'content-length': String(body.byteLength), etag: '"1"', 'last-modified': new Date(0).toUTCString() }
        return new Response(request.method === 'HEAD' ? null : body, { headers })
      },
    })
    try {
      configureStorage(s3Disk({ accessKeyId: 'test', secretAccessKey: 'test', bucket: 'files', endpoint: `http://127.0.0.1:${bucket.port}` }))
      expect(await runAsTenant(tenant, () => storage.temporaryUrl('report.pdf', 600))).toStartWith(`http://127.0.0.1:${bucket.port}/`)
      const url = await runAsTenant(tenant, () => storage.temporaryUrl('report.pdf', 600, { cache: false }))
      expect(url).toStartWith(`${FILES_PATH}tenants/${tenant}/report.pdf?`)
      const full = await fetchFile(url)
      expect(full.status).toBe(200)
      expect(full.headers.get('cache-control')).toBe('no-store')
      expect(full.headers.get('content-type')).toBe('application/pdf')
      expect(new Uint8Array(await full.arrayBuffer())).toEqual(body)
      const part = await fetchFile(url, { headers: { range: 'bytes=0-3' } })
      expect(part.status).toBe(206)
      expect(await part.text()).toBe('%PDF')
      expect((await fetchFile(url, { method: 'HEAD' })).headers.get('content-length')).toBe(String(body.byteLength))
      expect(requests.some((line) => line.startsWith('GET /files/'))).toBe(true)
    } finally {
      bucket.stop(true)
    }
  })
})

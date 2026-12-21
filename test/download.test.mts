import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createModelCache, huggingFace, ModelCacheError } from '@miorin/local-model-cache'
import { model, multi, temporary } from './fixtures.mts'

function chunks(...data: string[]) {
  return new Response(new ReadableStream<Uint8Array>({ start(controller) {
    for (const chunk of data) controller.enqueue(Buffer.from(chunk))
    controller.close()
  } }))
}

const range = (value = 'bytes 3-5/6') => new Response('def', { status: 206, headers: { 'Content-Range': value } })

test('cancel mid-file, keep completed files and resume in a fresh instance', async t => {
  const root = temporary(t)
  const controller = new AbortController()
  const urls: string[] = []
  const cache = createModelCache({ root, sources: { upstream: huggingFace('https://huggingface.co') }, fetch: async input => {
    urls.push(String(input))
    return urls.length === 1 ? new Response('{}') : chunks('abc', 'def')
  } })
  const progress: number[] = []
  await assert.rejects(cache.download(multi, { signal: controller.signal, onProgress(event) {
    progress.push(event.completedBytes)
    if (event.completedBytes === 5) controller.abort()
  } }), { name: 'AbortError' })
  assert.deepEqual(progress, [0, 2, 2, 5])
  assert.equal(urls[1], `https://huggingface.co/org/test/resolve/${'a'.repeat(40)}/int8/model.onnx`)
  const status = await cache.inspect(multi)
  assert.equal(status.state, 'partial')
  assert.equal(status.storedBytes, 5)
  assert.equal(existsSync(join(status.directory, 'onnx/model.onnx')), false)
  const resumed = createModelCache({ root, fetch: async (input, init) => {
    assert.equal(input, urls[1].replace('huggingface.co', 'mirror.test'))
    assert.equal(new Headers(init?.headers).get('Range'), 'bytes=3-')
    return range()
  } })
  const path = await resumed.download(multi, { sources: [huggingFace('https://mirror.test')] })
  assert.equal(readFileSync(join(path, 'onnx/model.onnx'), 'utf8'), 'abcdef')
  assert.equal((await resumed.inspect(multi)).state, 'ready')
})

for (const mode of ['ignore', '416', 'wrong-range', 'bad-prefix', 'remove']) {
  test(`partial file recovery: ${mode}`, async t => {
    const root = temporary(t)
    const calls: (string | null)[] = []
    const cache = createModelCache({ root, retries: 0, fetch: async (_, init) => {
      calls.push(new Headers(init?.headers).get('range'))
      if (calls.length === 1) return new Response(mode === 'bad-prefix' ? 'bad' : 'abc')
      if (calls.length === 2) {
        if (mode === '416') return new Response(null, { status: 416 })
        if (mode === 'wrong-range') return range('bytes 2-4/6')
        if (mode === 'bad-prefix') return range()
      }
      return new Response('abcdef')
    } })
    await assert.rejects(cache.download(model), { code: 'network' })
    if (mode === 'remove') {
      assert.equal(await cache.remove(model, { expectedBytes: 3 }), 3)
      assert.equal((await cache.inspect(model)).state, 'missing')
      return
    }
    const dir = await cache.download(model)
    assert.equal(readFileSync(join(dir, 'weights.gguf'), 'utf8'), 'abcdef')
    assert.deepEqual(calls, mode === 'ignore' ? [null, 'bytes=3-'] : [null, 'bytes=3-', null])
  })
}

test('prefer successful probes, fall back after bad checksums, never probe a ready model', async t => {
  const root = temporary(t)
  const calls: string[] = []
  const cache = createModelCache({ root, sources: { a: huggingFace('https://a.test'), b: huggingFace('https://b.test') },
    fetch: async (input, init) => {
      const url = new URL(String(input))
      calls.push(`${init?.method} ${url.host}`)
      if (init?.method === 'HEAD') return new Response(null, { status: url.host === 'a.test' ? 405 : 200 })
      if (url.host === 'b.test') return new Response('xx')
      return new Response('{}')
    } })
  const small = { ...multi, files: [multi.files[0]] }
  const directory = await cache.download(small)
  assert.equal(await cache.download(small), directory)
  assert.deepEqual(calls, ['HEAD a.test', 'HEAD b.test', 'GET b.test', 'GET a.test'])
})

test('failed probes keep explicit order, cancellation stops fallback and errors omit URL secrets', async t => {
  const root = temporary(t)
  const entry = { ...model, files: [{ ...model.files[0], mirrors: ['https://b.test/weights?token=secret'] }] }
  const calls: string[] = []
  const cache = createModelCache({ root, fetch: async (input, init) => {
    calls.push(`${init?.method} ${new URL(String(input)).host}`)
    return new Response(null, { status: 403 })
  } })
  await assert.rejects(cache.download(entry), error => {
    assert.ok(error instanceof ModelCacheError)
    assert.equal(error.status, 403)
    assert.equal(error.origin, 'https://b.test')
    assert.doesNotMatch(String(error) + JSON.stringify(error), /secret/)
    return true
  })
  assert.deepEqual(calls, ['HEAD example.org', 'HEAD b.test', 'GET example.org', 'GET b.test'])
  const controller = new AbortController()
  const cancelled = createModelCache({ root, probeTimeoutMs: 0, fetch: async () => {
    calls.push('cancel')
    controller.abort()
    throw new Error('network')
  } })
  await assert.rejects(cancelled.download(entry, { signal: controller.signal }), { name: 'AbortError' })
  assert.deepEqual(calls.slice(4), ['cancel'])
})

test('retry transient failures, follow HTTPS redirects, reject downgrade and oversized content', async t => {
  const root = temporary(t)
  let calls = 0
  const cache = createModelCache({ root, fetch: async () => {
    calls++
    if (calls === 1) return new Response(null, { status: 503 })
    if (calls === 2) return Response.redirect('https://cdn.test/file', 302)
    return new Response('abcdef')
  } })
  await cache.download(model)
  assert.equal(calls, 3)
  await cache.remove(model)
  for (const [response, code] of [[Response.redirect('http://unsafe.test', 302), 'http'],
    [new Response('abcdefg'), 'integrity'], [new Response('broken'), 'integrity']] as const) {
    const bad = createModelCache({ root, fetch: async () => response })
    await assert.rejects(bad.download(model), { code })
    await assert.rejects(bad.resolve(model), { code: 'not-ready' })
  }
})

test('do not replace a destination that appeared during transfer', async t => {
  const cache = createModelCache({ root: temporary(t), fetch: async () => new Response('abcdef') })
  const path = join((await cache.inspect(model)).directory, 'weights.gguf')
  await assert.rejects(cache.download(model, { onProgress: () => writeFileSync(path, 'keep') }), { code: 'EEXIST' })
  assert.equal(readFileSync(path, 'utf8'), 'keep')
})

test('a waiting caller can cancel independently and a completed transfer stays usable', async t => {
  const root = temporary(t)
  const start = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let calls = 0
  const cache = createModelCache({ root, fetch: async () => {
    calls++
    start.resolve()
    await finish.promise
    return new Response('abcdef')
  } })
  const owner = cache.download(model)
  await start.promise
  try {
    await assert.rejects(cache.download(model, { signal: AbortSignal.timeout(20) }), { name: 'AbortError' })
  } finally { finish.resolve() }
  const path = await owner
  assert.equal(await cache.resolve(model), path)
  assert.equal(calls, 1)
})

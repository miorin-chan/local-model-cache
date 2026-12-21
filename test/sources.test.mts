import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelCache, defineModel, huggingFace, type ModelSource } from '@miorin/local-model-cache'
import { file, model, multi, temporary } from './fixtures.mts'

const single = defineModel({ ...multi, files: [multi.files[0]] })
const sourceError = { code: 'source' }

test('offline recovery verifies a complete partial before asking for a source', async t => {
  const root = temporary(t)
  const controller = new AbortController()
  const cache = createModelCache({ root, fetch: async () => new Response('{}') })
  await assert.rejects(cache.download(single, {
    signal: controller.signal, sources: [() => 'https://once.test/file'],
    onProgress({ completedBytes }) { if (completedBytes === 2) controller.abort() },
  }), { name: 'AbortError' })
  assert.equal((await cache.inspect(single)).state, 'partial')
  const local = createModelCache({ root })
  assert.equal(await local.download(single), await local.resolve(single))
})

test('no implicit providers, no global registrations, no network or resolver on an offline hit', async t => {
  const root = temporary(t)
  const calls: string[] = []
  const fetch: typeof globalThis.fetch = async input => {
    calls.push(String(input))
    return new Response('{}')
  }
  const online = createModelCache({ root, fetch, sources: { mirror: huggingFace('https://mirror.test') } })
  const local = createModelCache({ root, fetch })
  await assert.rejects(local.download(single), sourceError)
  await assert.rejects(local.download(single, { sources: ['mirror'] }), sourceError)
  await assert.rejects(online.download(single, { sources: [] }), sourceError)
  assert.equal((await local.inspect(single)).state, 'missing')
  assert.deepEqual(calls, [])
  const path = await online.download(single)
  assert.equal(await local.resolve(single), path)
  assert.equal(await local.download(single), path)
  assert.equal(await local.download(single, { sources: [() => assert.fail('unexpected resolver call')] }), path)
  assert.equal(await local.remove(single), 2)
  assert.deepEqual(calls, [`https://mirror.test/org/test/resolve/${multi.source.revision}/config.json`])
})

test('a manual source replaces the entire list for one call, even on failure', async t => {
  const calls: string[] = []
  const sources = { a: huggingFace('https://first.test'), b: huggingFace('https://second.test') }
  const cache = createModelCache({ root: temporary(t), sources, probeTimeoutMs: 0,
    fetch: async (input, init) => {
      const host = new URL(String(input)).host
      calls.push(`${init?.method} ${host}`)
      return host === 'first.test' ? new Response('{}') : new Response(null, { status: 404 })
    } })
  sources.a = huggingFace('https://mutated.test')
  await assert.rejects(cache.download(single, { sources: ['b'] }), { code: 'http' })
  await assert.rejects(cache.download(single, { sources: [huggingFace('https://once.test')] }), { code: 'http' })
  assert.deepEqual(calls, ['GET second.test', 'GET once.test'])
  await cache.download(single)
  assert.deepEqual(calls, ['GET second.test', 'GET once.test', 'GET first.test'])
})

test('custom layouts use caller-defined URLs, skip unsupported files and deduplicate candidates', async t => {
  const calls: string[] = []
  const custom = defineModel({ id: 'tool', files: [{ ...file('local.bin', 'abcdef'), remotePath: 'v1/remote.bin' }] })
  const cdn: ModelSource = ({ modelId, remotePath }) => `https://store.test/${modelId}/${remotePath}`
  const cache = createModelCache({ root: temporary(t), sources: { hf: huggingFace('https://hf.test'), cdn },
    fetch: async (input, init) => {
      calls.push(`${init?.method} ${input}`)
      return new Response('abcdef')
    } })
  await cache.download(custom, { sources: ['hf', 'cdn', cdn] })
  assert.deepEqual(calls, ['GET https://store.test/tool/v1/remote.bin'])
})

test('direct HTTPS manifests remain explicit and can be overridden for one request', async t => {
  const calls: string[] = []
  const cache = createModelCache({ root: temporary(t), sources: { alt: () => 'https://alt.test/model' },
    fetch: async input => {
      calls.push(new URL(String(input)).host)
      return new Response('abcdef')
    } })
  await cache.download(model, { sources: ['alt'] })
  await cache.remove(model)
  await assert.rejects(cache.download(model, { sources: [] }), sourceError)
  await cache.download(model)
  assert.deepEqual(calls, ['alt.test', 'example.org'])
})

test('reject invalid registrations, unknown names and unsafe URL results before requests', async t => {
  const root = temporary(t)
  let requests = 0
  const cache = createModelCache({ root, sources: { hf: huggingFace('https://hf.test') },
    fetch: async () => { requests++; return new Response('{}') } })
  assert.throws(() => createModelCache({ root, sources: { '': () => undefined } }), sourceError)
  for (const name of ['typo', 'constructor', '__proto__']) {
    await assert.rejects(cache.download(single, { sources: ['hf', name] }), sourceError)
  }
  for (const url of ['http://bad.test', 'file:///private', 'https://user:pass@bad.test', undefined]) {
    await assert.rejects(cache.download(multi, {
      sources: [({ path }) => path === 'config.json' ? 'https://valid.test/file' : url],
    }), sourceError)
  }
  assert.equal(requests, 0)
  assert.equal((await cache.inspect(multi)).state, 'missing')
})

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createModelCache, defaultCacheRoot, defineModel, huggingFace } from '@miorin/local-model-cache'
import { model, multi, offline, temporary } from './fixtures.mts'

test('offline inspection has no side effects and cache identities isolate versions and plugins', async t => {
  const root = temporary(t)
  assert.ok(isAbsolute(defaultCacheRoot()))
  const cache = createModelCache({ root, fetch: offline })
  const status = await cache.inspect(model)
  assert.equal(status.state, 'missing')
  await assert.rejects(cache.resolve(model), { code: 'not-ready' })
  assert.deepEqual(readdirSync(root), [])
  const other = createModelCache({ root, namespace: 'other' })
  assert.notEqual((await other.inspect(model)).directory, status.directory)
  assert.notEqual((await cache.inspect({ ...model, files: [{ ...model.files[0], bytes: 7 }] })).directory, status.directory)
  assert.deepEqual(await cache.inspect({ ...multi, files: [...multi.files].reverse() }), await cache.inspect(multi))
})

test('reject unsafe names, conflicts, unpinned releases, bad sizes, hashes and credentials', () => {
  const bad = { code: 'manifest' }
  for (const path of ['../bad', '/abs', 'a//b', 'C:bad', 'NUL.bin', 'dir\\file', 'a.', '.', 'x/..', '']) {
    assert.throws(() => defineModel({ ...model, files: [{ ...model.files[0], path }] }), bad)
  }
  for (const patch of [{ bytes: 0 }, { bytes: 1.5 }, { sha256: 's'.repeat(64) },
    { url: 'file:///private' }, { url: 'https://name:pass@example.org' }]) {
    assert.throws(() => defineModel({ ...model, files: [{ ...model.files[0], ...patch }] }), bad)
  }
  for (const path of ['WEIGHTS.gguf', 'weights.gguf/nested']) {
    assert.throws(() => defineModel({ ...model, files: [...model.files, { ...model.files[0], path }] }), bad)
  }
  assert.throws(() => defineModel({ ...multi, source: { ...multi.source, revision: 'main' } }), bad)
  assert.throws(() => defineModel({ ...model, files: [] }), bad)
  assert.throws(() => defineModel({ ...model, files: new Array(1) }), bad)
  assert.throws(() => createModelCache({ root: 'relative' }), { code: 'unsafe' })
  assert.throws(() => createModelCache({ namespace: '..' }), bad)
  assert.throws(() => huggingFace('http://unsafe.test'), { code: 'source' })
})

test('reuse an existing directory read-only, including offline, and detect later corruption', async t => {
  const root = temporary(t)
  const legacy = join(root, 'legacy')
  mkdirSync(legacy)
  const path = join(legacy, 'weights.gguf')
  writeFileSync(path, 'abcdef')
  const cache = createModelCache({ root, fetch: offline })
  const options = { readOnlyDirectories: [legacy] }
  assert.equal((await cache.inspect(model, options)).readOnly, true)
  assert.equal(await cache.download(model, options), legacy)
  assert.equal(await cache.resolve(model, options), legacy)
  assert.deepEqual(readdirSync(root), ['legacy'])
  assert.equal(await cache.remove(model), 0)
  assert.equal(readFileSync(path, 'utf8'), 'abcdef')
  writeFileSync(path, 'broken')
  await assert.rejects(cache.resolve(model, options), { code: 'not-ready' })
})

test('preflight all files before writing or deleting and protect unrelated files', async t => {
  const root = temporary(t)
  let requests = 0
  const cache = createModelCache({ root, sources: { hf: huggingFace('https://hf.test') }, fetch: async input => {
    requests++
    return new Response(String(input).endsWith('config.json') ? '{}' : 'abcdef')
  } })
  const dir = await cache.download(multi)
  const config = join(dir, 'config.json'), weights = join(dir, 'onnx/model.onnx')
  const unrelated = join(dir, 'notes')
  writeFileSync(unrelated, 'keep')
  assert.equal((await cache.inspect(multi)).storedBytes, 8)
  await assert.rejects(cache.remove(multi, { expectedBytes: 4 }), { code: 'changed' })
  await assert.rejects(cache.remove(multi, { canRemove: () => false }), { code: 'busy' })
  writeFileSync(weights, 'broken')
  assert.equal((await cache.inspect(multi)).state, 'invalid')
  await assert.rejects(cache.download(multi), { code: 'conflict' })
  await assert.rejects(cache.remove(multi), { code: 'conflict' })
  assert.equal(readFileSync(config, 'utf8'), '{}')
  assert.equal(readFileSync(weights, 'utf8'), 'broken')
  assert.equal(requests, 2)
  writeFileSync(weights, 'abcdef')
  assert.equal(await cache.remove(multi, { expectedBytes: 8 }), 8)
  assert.equal(existsSync(weights), false)
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep')
})

test('refuse linked directories, symlinks and hard links without affecting their targets', async t => {
  const root = temporary(t)
  const victim = join(root, 'victim')
  writeFileSync(victim, 'abcdef')
  symlinkSync(root, join(root, 'alias'), 'junction')
  await assert.rejects(createModelCache({ root: join(root, 'alias') }).download(model), { code: 'unsafe' })
  for (const namespace of ['hard', 'soft']) {
    const cache = createModelCache({ root, namespace, fetch: offline })
    const { directory } = await cache.inspect(model)
    mkdirSync(directory, { recursive: true })
    const path = join(directory, 'weights.gguf')
    if (namespace === 'hard') linkSync(victim, path)
    else symlinkSync(victim, path)
    await assert.rejects(cache.download(model), { code: 'conflict' })
    await assert.rejects(cache.remove(model), { code: 'conflict' })
    assert.equal(readFileSync(victim, 'utf8'), 'abcdef')
  }
})

test('independent processes coordinate one transfer for a shared snapshot', async t => {
  const root = temporary(t)
  const program = `
    import { createModelCache } from '@miorin/local-model-cache'
    import { appendFileSync } from 'node:fs'
    const cache = createModelCache({ root: process.argv[1], fetch: async () => {
      appendFileSync(process.argv[1] + '/requests', '1')
      await new Promise(resolve => setTimeout(resolve, 200))
      return new Response('abcdef')
    } })
    console.log(await cache.download(JSON.parse(process.argv[2])))
  `
  const run = () => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', program, root, JSON.stringify(model)], { timeout: 10000 })
  const [one, two] = await Promise.all([run(), run()])
  assert.equal(one.stdout, two.stdout)
  assert.equal(readFileSync(join(root, 'requests'), 'utf8'), '1')
})

test('a new process can recover a dead writer lock and resume its partial download', async t => {
  const root = temporary(t)
  const program = `
    import { createModelCache } from '@miorin/local-model-cache'
    const cache = createModelCache({ root: process.argv[1], fetch: async () => new Response('abc') })
    await cache.download(JSON.parse(process.argv[2]), {
      onProgress({ fileBytes }) { if (fileBytes === 3) process.exit(0) }
    })
  `
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, root, JSON.stringify(model)])
  const cache = createModelCache({ root, fetch: async (_, init) => {
    assert.equal(new Headers(init?.headers).get('range'), 'bytes=3-')
    return new Response('def', { status: 206, headers: { 'Content-Range': 'bytes 3-5/6' } })
  } })
  const dir = await cache.download(model, { signal: AbortSignal.timeout(3000) })
  assert.equal(readFileSync(join(dir, 'weights.gguf'), 'utf8'), 'abcdef')
})

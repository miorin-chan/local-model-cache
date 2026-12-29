import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  createPythonRuntime,
  installUvRuntime,
  ModelCacheError,
  normalizeCacheRoot,
  probePythonRuntime,
  resolveUvTarget,
  UV_VERSION,
} from '../dist/index.js'

function scratch(t: TestContext) {
  const tmp = realpathSync(tmpdir())
  const dir = mkdtempSync(join(tmp, 'lmc-rt-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(dir)), tmp)
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

const linux = (arch: string, glibcVersionRuntime?: string) => ({
  platform: 'linux',
  arch,
  report: { getReport: () => ({ header: { glibcVersionRuntime } }) },
})

test('normalizeCacheRoot rejects relative paths and canonicalizes only OS temp-dir aliases', t => {
  const dir = scratch(t)
  assert.throws(
    () => normalizeCacheRoot('relative/cache'),
    error => error instanceof ModelCacheError && error.code === 'unsafe',
  )
  const tmp = tmpdir()
  const realTmp = realpathSync(tmp)
  const sub = dir.slice(realTmp.length)
  assert.equal(normalizeCacheRoot(tmp + sub), dir)

  // Non-temp symlinks remain untouched so model cache guards still reject them.
  const realTarget = join(dir, 'real')
  const linked = join(dir, 'link')
  mkdirSync(realTarget)
  symlinkSync(realTarget, linked)
  assert.equal(normalizeCacheRoot(linked), linked)
})

test('resolveUvTarget handles supported hosts, executableName override, and rejects unsupported platforms', () => {
  const mac = resolveUvTarget({ platform: 'darwin', arch: 'arm64' })
  assert.ok(mac)
  assert.equal(mac.archive, 'uv-aarch64-apple-darwin.tar.gz')
  assert.equal(mac.executable, `uv-aarch64-apple-darwin-${UV_VERSION}`)
  assert.deepEqual(mac.python, ['bin', 'python'])

  const customName = resolveUvTarget({ platform: 'darwin', arch: 'arm64' }, { executableName: `uv-${UV_VERSION}` })
  assert.equal(customName?.executable, `uv-${UV_VERSION}`)

  const win = resolveUvTarget({ platform: 'win32', arch: 'x64' })
  assert.ok(win)
  assert.equal(win.archive, 'uv-x86_64-pc-windows-msvc.zip')
  assert.equal(win.member, 'uv.exe')
  assert.ok(win.executable.endsWith('.exe'))
  assert.deepEqual(win.python, ['Scripts', 'python.exe'])

  assert.ok(resolveUvTarget(linux('x64', '2.27')))
  assert.ok(resolveUvTarget(linux('arm64', '2.38')))

  for (const unsupported of [
    linux('arm64', undefined),
    linux('x64', '2.26'),
    linux('arm', '2.40'),
    { platform: 'win32', arch: 'ia32' },
    { platform: 'freebsd', arch: 'x64' },
  ]) {
    assert.equal(resolveUvTarget(unsupported), undefined)
  }
})

test('installUvRuntime rejects corrupt archives before creating any directories or temp files', async t => {
  const root = join(scratch(t), 'missing-runtime')
  const target = resolveUvTarget({ platform: 'darwin', arch: 'arm64' })!
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('corrupt'))
  await assert.rejects(
    installUvRuntime({
      target,
      runtimeDirectory: root,
      pythonPath: join(root, 'venv', 'bin', 'python'),
      requirementsPath: join(root, 'requirements.txt'),
      probeCode: 'pass',
      signal: t.signal,
    }),
    /archive checksum mismatch/,
  )
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(existsSync(root), false)
})

test('probePythonRuntime checks executability, propagates caller abort, and reports exit failures', async t => {
  const dir = scratch(t)
  assert.equal(await probePythonRuntime(join(dir, 'absent'), 'pass'), false)
  // process.execPath supports `-e` not Python `-c`, so use a tiny shell script on POSIX.
  if (process.platform !== 'win32') {
    const okExe = join(dir, 'ok-python')
    const failExe = join(dir, 'fail-python')
    writeFileSync(okExe, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(failExe, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    assert.equal(await probePythonRuntime(okExe, 'import sys'), true)
    assert.equal(await probePythonRuntime(failExe, 'import sys'), false)
    await assert.rejects(probePythonRuntime(okExe, 'import sys', AbortSignal.abort()), { name: 'AbortError' })
    assert.deepEqual(readdirSync(dir).sort(), ['fail-python', 'ok-python'])
  }
})

test('createPythonRuntime protects external pythonPath overrides and coalesces concurrent checks', async t => {
  const dir = scratch(t)
  const target = resolveUvTarget({ platform: 'darwin', arch: 'arm64' })!
  assert.throws(
    () => createPythonRuntime({
      target,
      runtimeDirectory: dir,
      pythonPath: 'relative/python',
      requirementsPath: join(dir, 'requirements.txt'),
      probeCode: 'pass',
    }),
    error => error instanceof ModelCacheError && error.code === 'unsafe',
  )

  const external = createPythonRuntime({
    target,
    runtimeDirectory: dir,
    pythonPath: join(dir, 'missing-external-python'),
    requirementsPath: join(dir, 'requirements.txt'),
    probeCode: 'pass',
    label: 'MLX',
  })
  assert.equal(external.managed, false)
  const [a, b] = await Promise.all([external.check(), external.check()])
  assert.equal(a, false)
  assert.equal(b, false)
  assert.equal(external.status, 'invalidPython')
  await assert.rejects(external.install(t.signal), /configured pythonPath cannot run MLX/)
})

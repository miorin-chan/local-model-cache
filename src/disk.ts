import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync,
  writeFileSync, type BigIntStats } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ModelCacheError, type ModelFile } from './model.js'

const TMP = resolve(tmpdir())
const REAL_TMP = realpathSync(TMP)

// Canonicalize only the OS temp-dir alias (e.g. macOS /var -> /private/var) so
// callers keep rejecting any symlink inside user or test roots.
export function normalizeCacheRoot(path: string): string {
  if (!isAbsolute(path)) throw new ModelCacheError('unsafe', 'Expected an absolute cache path')
  const resolved = resolve(path)
  return REAL_TMP !== TMP && (resolved === TMP || resolved.startsWith(TMP + sep))
    ? REAL_TMP + resolved.slice(TMP.length)
    : resolved
}

export const metadata = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })
export const same = (a: BigIntStats, b?: BigIntStats) => !!b && a.dev === b.dev && a.ino === b.ino
export const unchanged = (a: BigIntStats, b?: BigIntStats) => !!b && same(a, b) && a.size === b.size
  && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink
export const regular = (info: BigIntStats) => info.isFile() && info.nlink === 1n

export function changed(): never {
  throw new ModelCacheError('changed', 'Cache entry changed during the operation')
}

// Check each ancestor, including on the final synchronous path to link/unlink.
export function directory(path: string, create = false): BigIntStats | undefined {
  const parent = dirname(path)
  if (parent !== path && !directory(parent, create)) return
  let info = metadata(path)
  if (!info && create) {
    try { mkdirSync(path, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    info = metadata(path)
  }
  if (info && !info.isDirectory()) throw new ModelCacheError('unsafe', 'Expected a real cache directory')
  return info
}

export function statFile(path: string) {
  return directory(dirname(path)) && metadata(path)
}

export async function verify(path: string, file: ModelFile, info: BigIntStats, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!regular(info) || info.size !== BigInt(file.bytes)) return false
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!unchanged(info, await handle.stat({ bigint: true }))) changed()
    const digest = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) digest.update(chunk)
    if (!unchanged(info, statFile(path))) changed()
    return digest.digest('hex') === file.sha256
  } finally { await handle.close() }
}

function release(path: string, token: string) {
  // A unique child prevents two stale-lock cleaners from releasing a newer lock.
  unlinkSync(join(path, token))
  try { rmdirSync(path) } catch (error) {
    // A waiter may have replaced the now-empty directory on POSIX.
    if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

function reap(path: string) {
  try {
    if (!directory(path)) return
    const entries = readdirSync(path)
    if (entries.length === 0) {
      try { rmdirSync(path) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
      }
      return
    }
    if (entries.length !== 1) throw new ModelCacheError('busy', 'Unrecognized cache lock')
    const token = entries[0]
    const match = /^([1-9]\d{0,9})-[\da-f-]{36}$/.exec(token)
    if (!match) throw new ModelCacheError('busy', 'Unrecognized cache lock')
    try { process.kill(Number(match[1]), 0) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') release(path, token)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

// Atomic publication of a populated directory coordinates independent Node processes.
export async function exclusive<T>(root: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const owner = directory(root, true)!
  const path = join(root, '.lock')
  const token = `${process.pid}-${randomUUID()}`
  const candidate = join(root, `.${token}`)
  mkdirSync(candidate, { mode: 0o700 })
  writeFileSync(join(candidate, token), '', { flag: 'wx', mode: 0o600 })
  let acquired = false
  try {
    while (!acquired) {
      signal.throwIfAborted()
      if (!same(owner, directory(root))) changed()
      try {
        renameSync(candidate, path)
        acquired = true
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && !(code === 'EPERM' && metadata(path))) throw error
        reap(path)
        await delay(80, undefined, { signal })
      }
    }
    return await run()
  } finally {
    const held = acquired ? path : candidate
    if (same(owner, directory(root)) && directory(held)) release(held, token)
  }
}

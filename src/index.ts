import { unlinkSync, type BigIntStats } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { changed, directory as directoryInfo, exclusive, normalizeCacheRoot, regular, statFile, unchanged, verify } from './disk.js'
import { downloadFile, recoverFile } from './download.js'
import { compile, defaultCacheRoot, ModelCacheError, segment, type Model } from './model.js'
import { register, type ModelSource } from './sources.js'

export { normalizeCacheRoot }
export { defaultCacheRoot, defineModel, ModelCacheError, type ErrorCode, type Model, type ModelFile, type SourceFile } from './model.js'
export { huggingFace, type ModelSource } from './sources.js'
export {
  createPythonRuntime, installUvRuntime, probePythonRuntime, resolveUvTarget, UV_VERSION,
  type HostInfo, type InstallUvRuntimeOptions, type ManagedPythonRuntime, type ManagedPythonRuntimeOptions,
  type ProbePythonOptions, type PythonRuntimeStatus, type ResolveUvTargetOptions, type UvTarget,
} from './uv-runtime.js'
export {
  createJsonLineWorker, createWorkerCoordinator, isWindowsAccessViolation, parseIdleTimeoutMs, WINDOWS_AV_CODES,
  type CoordinatedWorker, type CoordinatorRunHooks, type JsonLineLaunchSpec, type JsonLineRequestOptions,
  type JsonLineWorker, type JsonLineWorkerOptions, type WorkerCoordinator, type WorkerCoordinatorOptions,
} from './worker.js'

export interface CacheOptions {
  readonly root?: string
  readonly namespace?: string
  /** Named sources for this cache only. No built-in registrations. */
  readonly sources?: Readonly<Record<string, ModelSource>>
  /** Set to zero to try sources in the configured order without HEAD requests. */
  readonly probeTimeoutMs?: number
  /** Additional rounds on network, HTTP 429 and server failures. Defaults to one. */
  readonly retries?: number
  readonly fetch?: typeof fetch
}

export interface InspectOptions {
  readonly signal?: AbortSignal
  /** Existing model directories with the same relative paths, checked in order. */
  readonly readOnlyDirectories?: readonly string[]
}

export interface DownloadProgress {
  readonly path: string
  readonly origin: string
  readonly fileBytes: number
  readonly fileTotalBytes: number
  readonly completedBytes: number
  readonly totalBytes: number
}

export interface DownloadOptions extends InspectOptions {
  /** Replace the default candidates for this download with registered names or explicit resolvers. */
  readonly sources?: readonly (string | ModelSource)[]
  readonly onProgress?: (progress: DownloadProgress) => void
}

export interface RemoveOptions {
  readonly signal?: AbortSignal
  readonly expectedBytes?: number
  /** Synchronous last check, e.g. refuse deletion if the plugin started using the model. */
  readonly canRemove?: () => boolean
}

export interface CacheState {
  readonly state: 'missing' | 'partial' | 'ready' | 'invalid'
  readonly directory: string
  readonly readOnly: boolean
  readonly storedBytes: number
  readonly totalBytes: number
}

export interface ModelCache {
  readonly root: string
  inspect(model: Model, options?: InspectOptions): Promise<CacheState>
  resolve(model: Model, options?: InspectOptions): Promise<string>
  download(model: Model, options?: DownloadOptions): Promise<string>
  remove(model: Model, options?: RemoveOptions): Promise<number>
}

function absolute(path: string) {
  if (!isAbsolute(path)) throw new ModelCacheError('unsafe', 'Expected an absolute cache path')
  return resolve(path)
}

interface Entry {
  path: string
  info: BigIntStats
}

function checkEntries(entries: Entry[]) {
  for (const { path, info } of entries) if (!unchanged(info, statFile(path))) changed()
}

export function createModelCache(options: CacheOptions = {}): ModelCache {
  const root = join(absolute(options.root ?? defaultCacheRoot()), segment(options.namespace ?? 'default'))
  const selectSources = register(options.sources)
  const { probeTimeoutMs = 3000, retries = 1, fetch = globalThis.fetch } = options
  if (!Number.isInteger(probeTimeoutMs) || probeTimeoutMs < 0 || probeTimeoutMs > 2_147_483_647
    || !Number.isSafeInteger(retries) || retries < 0) throw new RangeError('Invalid download options')
  const checks = new Map<string, { info: BigIntStats; sha256: string }>()

  function snapshot(model: Model, options: InspectOptions) {
    const { id, assets, key, totalBytes } = compile(model)
    const base = join(root, id, key)
    const managed = join(base, 'files')
    const part = (path: string) => join(base, 'partial', path)
    const { signal = new AbortController().signal } = options
    const fallbacks = options.readOnlyDirectories?.map(absolute) ?? []

    async function scan(directory: string, fresh = false) {
      const readOnly = directory !== managed
      const entries: Entry[] = []
      const missing = []
      let hasPartial = false
      let invalid = false
      let storedBytes = 0
      for (const file of assets) {
        signal.throwIfAborted()
        const path = join(directory, file.path)
        const info = statFile(path)
        if (info) {
          entries.push({ path, info })
          if (info.isFile()) storedBytes += Number(info.size)
          const cached = checks.get(path)
          if (fresh || info.size !== BigInt(file.bytes) || cached?.sha256 !== file.sha256 || !unchanged(cached.info, info)) {
            if (await verify(path, file, info, signal)) checks.set(path, { info, sha256: file.sha256 })
            else invalid = true
          }
        } else missing.push(file)
        if (!readOnly) {
          const partial = statFile(part(file.path))
          if (partial) {
            hasPartial = true
            if (info || !regular(partial) || partial.size > BigInt(file.bytes)) invalid = true
            if (partial.isFile()) storedBytes += Number(partial.size)
            // Partial files may grow during inspection. Only removal needs their exact identity.
            if (fresh) entries.push({ path: part(file.path), info: partial })
          }
        }
      }
      signal.throwIfAborted()
      checkEntries(entries)
      const result: CacheState = {
        state: invalid ? 'invalid' : !missing.length ? 'ready' : entries.length || hasPartial ? 'partial' : 'missing',
        directory, readOnly, storedBytes, totalBytes,
      }
      return { result, entries, missing }
    }

    async function locate() {
      const local = await scan(managed)
      if (local.result.state !== 'ready') {
        for (const directory of fallbacks) {
          const other = await scan(directory)
          if (other.result.state === 'ready') return other
        }
      }
      return local
    }
    return { base, managed, signal, locate, scan, part }
  }

  async function inspect(model: Model, options: InspectOptions = {}) {
    return (await snapshot(model, options).locate()).result
  }

  return {
    root,
    inspect,
    async resolve(model, options) {
      const result = await inspect(model, options)
      if (result.state !== 'ready') throw new ModelCacheError('not-ready', 'Model is not ready')
      return result.directory
    },
    async download(model, options = {}) {
      const { base, managed, signal, locate, part, scan } = snapshot(model, options)
      const { onProgress } = options
      const resolveSources = selectSources(options.sources)
      if (!directoryInfo(join(base, '.lock'))) {
        const { result: existing } = await locate()
        if (existing.state === 'ready') return existing.directory
      }
      return exclusive(base, signal, async () => {
        const { result, missing } = await locate()
        if (result.state === 'invalid') throw new ModelCacheError('conflict', 'Refusing to replace unexpected files')
        if (!missing.length) return result.directory
        const { totalBytes } = result
        const pending = []
        for (const file of missing) {
          signal.throwIfAborted()
          const path = join(managed, file.path)
          const info = await recoverFile(file, part(file.path), path, signal)
          if (info) checks.set(path, { info, sha256: file.sha256 })
          else pending.push(resolveSources(file))
        }
        let complete = totalBytes - pending.reduce((sum, file) => sum + file.bytes, 0)
        for (const file of pending) {
          signal.throwIfAborted()
          const path = join(managed, file.path)
          const info = await downloadFile(file, part(file.path), path, {
            fetch, signal, retries, probeTimeoutMs,
            progress: (fileBytes, origin) => onProgress?.({
              path: file.path, origin, fileBytes, fileTotalBytes: file.bytes,
              completedBytes: complete + fileBytes, totalBytes,
            }),
          })
          checks.set(path, { info, sha256: file.sha256 })
          complete += file.bytes
        }
        if ((await scan(managed)).result.state !== 'ready') changed()
        return managed
      })
    },
    async remove(model, options = {}) {
      const { base, managed, signal, scan } = snapshot(model, { signal: options.signal })
      const { expectedBytes, canRemove } = options
      return exclusive(base, signal, async () => {
        const { entries, result } = await scan(managed, true)
        if (result.state === 'invalid') throw new ModelCacheError('conflict', 'Refusing to remove unexpected files')
        if (expectedBytes !== undefined && result.storedBytes !== expectedBytes) changed()
        if (canRemove && canRemove() !== true) throw new ModelCacheError('busy', 'Model is in use')
        signal.throwIfAborted()
        checkEntries(entries)
        for (const { path } of entries) {
          unlinkSync(path)
          checks.delete(path)
        }
        return result.storedBytes
      })
    },
  }
}

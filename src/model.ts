import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export type ErrorCode = 'manifest' | 'unsafe' | 'conflict' | 'not-ready' | 'changed' | 'busy'
  | 'network' | 'http' | 'integrity'

export class ModelCacheError extends Error {
  readonly code: ErrorCode
  readonly origin?: string
  readonly status?: number

  constructor(code: ErrorCode, message: string, origin?: string, status?: number) {
    super(message)
    this.name = 'ModelCacheError'
    this.code = code
    this.origin = origin
    this.status = status
  }
}

export function defaultCacheRoot(): string {
  const { LOCALAPPDATA, XDG_CACHE_HOME } = process.env
  const home = homedir()
  let base: string
  if (process.platform === 'darwin') base = join(home, 'Library', 'Caches')
  else if (process.platform === 'win32') {
    base = LOCALAPPDATA && isAbsolute(LOCALAPPDATA) ? LOCALAPPDATA : join(home, 'AppData', 'Local')
  } else base = XDG_CACHE_HOME && isAbsolute(XDG_CACHE_HOME) ? XDG_CACHE_HOME : join(home, '.cache')
  return join(base, 'miorin', 'models')
}

export interface ModelFile {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

export type Model = { readonly id: string } & ({
  readonly source: { readonly type: 'huggingface'; readonly repo: string; readonly revision: string }
  readonly files: readonly (ModelFile & { readonly remotePath?: string })[]
} | {
  readonly source: { readonly type: 'https' }
  readonly files: readonly (ModelFile & { readonly url: string; readonly mirrors?: readonly string[] })[]
})

export interface Asset extends ModelFile {
  readonly urls: readonly string[]
}

function invalid(): never {
  throw new ModelCacheError('manifest', 'Invalid model manifest or cache namespace')
}

export function segment(value: string): string {
  if (typeof value !== 'string' || !/^[a-z0-9_+-][a-z0-9._+-]{0,199}$/i.test(value) || value.endsWith('.')
    || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(value)) invalid()
  return value
}

function relative(path: string): string {
  if (typeof path !== 'string' || path.length > 4096) invalid()
  const parts = path.split('/')
  if (parts.length > 128) invalid()
  return parts.map(segment).join('/')
}

export function https(value: string, base?: string): URL {
  const url = typeof value === 'string' && URL.parse(value, base)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash) invalid()
  return url
}

export function origins(values: readonly string[]): string[] {
  if (!Array.isArray(values) || !values.length) invalid()
  return values.map(value => {
    const url = https(value)
    if (url.pathname !== '/' || url.search) invalid()
    return url.origin
  })
}

export function compile(model: Model, hosts: readonly string[]) {
  if (!model || typeof model !== 'object') invalid()
  const id = segment(model.id)
  const { source, files } = model
  if (!Array.isArray(files) || !files.length) invalid()
  let prefix: string | undefined
  if (source?.type === 'huggingface') {
    if (relative(source.repo).split('/').length !== 2 || typeof source.revision !== 'string'
      || !/^[a-f0-9]{40}$/i.test(source.revision)) invalid()
    prefix = `/${source.repo}/resolve/${source.revision}/`
  } else if (source?.type !== 'https') invalid()

  const names = new Set<string>()
  let totalBytes = 0
  const assets: Asset[] = Array.from(files, (file: Model['files'][number]) => {
    if (!file || typeof file !== 'object') invalid()
    const path = relative(file.path)
    const key = path.toLowerCase()
    if (names.has(key) || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256)
      || !Number.isSafeInteger(file.bytes) || file.bytes <= 0) invalid()
    names.add(key)
    totalBytes += file.bytes
    if (!Number.isSafeInteger(totalBytes)) invalid()
    let urls: string[]
    if (prefix) {
      const remote = 'remotePath' in file && file.remotePath !== undefined ? relative(file.remotePath) : path
      urls = hosts.map(origin => origin + prefix + remote)
    } else {
      if (!('url' in file) || (file.mirrors !== undefined && !Array.isArray(file.mirrors))) invalid()
      urls = [file.url, ...file.mirrors ?? []].map(url => https(url).href)
    }
    return { path, bytes: file.bytes, sha256: file.sha256.toLowerCase(), urls: [...new Set(urls)] }
  })
  for (const name of names) {
    const parts = name.split('/')
    for (let i = 1; i < parts.length; i++) if (names.has(parts.slice(0, i).join('/'))) invalid()
  }
  // Content, not mirror choice, listing order or expiring URL parameters, identifies a snapshot.
  const entries = assets.map(({ path, bytes, sha256 }) => JSON.stringify([path, bytes, sha256])).sort()
  const key = createHash('sha256').update(JSON.stringify([id, entries])).digest('hex')
  return { id, assets, totalBytes, key }
}

export function defineModel<const T extends Model>(model: T): T {
  compile(model, ['https://huggingface.co'])
  return model
}

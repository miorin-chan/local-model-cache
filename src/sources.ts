import { https, ModelCacheError, type Asset, type SourceFile } from './model.js'

/** Return an HTTPS URL or undefined for a file this source does not serve. */
export type ModelSource = (file: SourceFile) => string | undefined

function invalid(message: string): never {
  throw new ModelCacheError('source', message)
}

function sourceURL(value: string) {
  try { return https(value) } catch { invalid('Expected a safe HTTPS source URL') }
}

/** Explicitly opt into a Hugging Face-compatible origin. */
export function huggingFace(origin: string): ModelSource {
  const url = sourceURL(origin)
  if (url.pathname !== '/' || url.search) invalid('Expected a Hugging Face origin without a path or query')
  return ({ source, remotePath }) => source?.type === 'huggingface'
    ? `${url.origin}/${source.repo}/resolve/${source.revision}/${remotePath}`
    : undefined
}

export function register(sources: Readonly<Record<string, ModelSource>> = {}) {
  if (!sources || typeof sources !== 'object' || Array.isArray(sources)) invalid('Expected named model sources')
  const registry = new Map(Object.entries(sources))
  for (const [name, resolve] of registry) {
    if (!name.trim() || typeof resolve !== 'function') invalid('Invalid model source registration')
  }

  return (selection?: readonly (string | ModelSource)[]) => {
    if (selection !== undefined && !Array.isArray(selection)) invalid('Expected a list of model sources')
    const selected = selection === undefined ? [...registry.values()] : Array.from(selection, entry => {
      const resolve = typeof entry === 'string' ? registry.get(entry) : entry
      if (typeof resolve !== 'function') invalid('Unknown model source')
      return resolve
    })

    return (asset: Asset): Asset => {
      // Explicit file URLs are a complete source list unless this call overrides it.
      if (selection === undefined && asset.urls.length) return asset
      const { urls: declared, ...file } = asset
      const urls = new Set<string>()
      Object.freeze(file)
      for (const resolve of selected) {
        const value = resolve(file)
        if (value !== undefined) urls.add(sourceURL(value).href)
      }
      if (!urls.size) invalid(`No download source for ${file.path}`)
      return { ...file, urls: [...urls] }
    }
  }
}

import { constants, linkSync, unlinkSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { changed, directory, regular, same, statFile, unchanged, verify } from './disk.js'
import { https, ModelCacheError, type Asset } from './model.js'

export interface Transfer {
  fetch: typeof fetch
  probeTimeoutMs: number
  retries: number
  signal: AbortSignal
  progress: (bytes: number, origin: string) => void
}

function failure(code: 'network' | 'integrity' | 'http', url: string, status?: number) {
  const origin = new URL(url).origin
  return new ModelCacheError(code, `Model download failed (${code}) at ${origin}`, origin, status)
}

async function request(url: string, signal: AbortSignal, transport: typeof fetch, offset: number | 'HEAD') {
  let target = url
  for (let hop = 0; hop <= 5; hop++) {
    signal.throwIfAborted()
    const headers: Record<string, string> = { 'Accept-Encoding': 'identity' }
    if (typeof offset === 'number' && offset > 0) headers.Range = `bytes=${offset}-`
    let response: Response
    try {
      response = await transport(target, {
        method: offset === 'HEAD' ? 'HEAD' : 'GET', credentials: 'omit', redirect: 'manual', headers, signal,
      })
    } catch {
      signal.throwIfAborted()
      throw failure('network', url)
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) return response
    await response.body?.cancel().catch(() => {})
    const location = response.headers.get('location')
    if (!location) throw failure('http', url, response.status)
    try { target = https(location, target).href } catch { throw failure('http', url, response.status) }
  }
  throw failure('http', url)
}

async function ordered(urls: readonly string[], options: Transfer) {
  if (urls.length === 1 || !options.probeTimeoutMs) return urls
  const stop = new AbortController()
  const signal = AbortSignal.any([options.signal, stop.signal, AbortSignal.timeout(options.probeTimeoutMs)])
  const probes = urls.map(async url => {
    const response = await request(url, signal, options.fetch, 'HEAD')
    await response.body?.cancel()
    if (!response.ok) throw failure('http', url, response.status)
    return url
  })
  try {
    const first = await Promise.any(probes)
    return [first, ...urls.filter(url => url !== first)]
  } catch {
    options.signal.throwIfAborted()
    return urls
  } finally { stop.abort() }
}

async function receive(file: Asset, part: string, url: string, options: Transfer, restart: boolean) {
  const { signal, progress } = options
  const old = statFile(part)
  if (old && (!regular(old) || old.size > BigInt(file.bytes))) changed()
  let offset = restart ? 0 : Number(old?.size ?? 0)
  if (offset === file.bytes) return
  const response = await request(url, signal, options.fetch, offset)
  const { body, headers, status } = response
  try {
    signal.throwIfAborted()
    if (!body || (status !== 200 && status !== 206)) throw failure('http', url, status)
    if (status === 200) offset = 0
    else if (!offset || headers.get('content-range') !== `bytes ${offset}-${file.bytes - 1}/${file.bytes}`) {
      throw failure('integrity', url)
    }
    const length = headers.get('content-length')
    if ((length !== null && Number(length) !== file.bytes - offset)
      || (headers.get('content-encoding') ?? 'identity') !== 'identity') throw failure('integrity', url)
    if (!directory(dirname(part)) || (old && !unchanged(old, statFile(part)))) changed()
    const flags = constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0)
      | (old ? 0 : constants.O_CREAT | constants.O_EXCL)
    const handle = await open(part, flags, 0o600)
    try {
      const info = await handle.stat({ bigint: true })
      if (!regular(info) || (old && !unchanged(old, info))) changed()
      if (old && !offset) await handle.truncate(0)
      const origin = new URL(url).origin
      progress(offset, origin)
      const reader = body.getReader()
      try {
        while (true) {
          signal.throwIfAborted()
          const chunk = await reader.read().catch(() => {
            signal.throwIfAborted()
            throw failure('network', url)
          })
          if (chunk.done) break
          if (offset + chunk.value.length > file.bytes) throw failure('integrity', url)
          let cursor = 0
          while (cursor < chunk.value.length) {
            const { bytesWritten } = await handle.write(chunk.value, cursor, chunk.value.length - cursor, offset)
            if (!bytesWritten) throw new Error('Model file write made no progress')
            cursor += bytesWritten
            offset += bytesWritten
          }
          progress(offset, origin)
        }
      } finally { reader.releaseLock() }
      if (!same(info, statFile(part))) changed()
      if (offset !== file.bytes) throw failure('network', url)
    } finally { await handle.close() }
  } finally { await body?.cancel().catch(() => {}) }
}

async function publish(file: Asset, part: string, destination: string, signal: AbortSignal) {
  const info = statFile(part)
  if (!info || !regular(info)) changed()
  if (!await verify(part, file, info, signal)) {
    if (!unchanged(info, statFile(part))) changed()
    unlinkSync(part)
    return false
  }
  signal.throwIfAborted()
  if (!unchanged(info, statFile(part)) || !directory(dirname(destination))) changed()
  // Link fails atomically if an unrelated target appeared during the transfer.
  linkSync(part, destination)
  unlinkSync(part)
  const published = statFile(destination)
  if (!published || !same(info, published) || !regular(published) || info.size !== published.size
    || info.mtimeNs !== published.mtimeNs) changed()
  return published
}

// Cancellation after the final write may leave a complete file that needs only verification.
export async function recoverFile(file: Asset, part: string, destination: string, signal: AbortSignal) {
  const existing = statFile(part)
  if (existing?.size === BigInt(file.bytes)) {
    directory(dirname(destination), true)
    return publish(file, part, destination, signal)
  }
}

export async function downloadFile(file: Asset, part: string, destination: string, options: Transfer) {
  directory(dirname(destination), true)
  directory(dirname(part), true)
  const { signal } = options
  const urls = await ordered(file.urls, options)
  for (let round = 0; ; round++) {
    let transient = false
    let last: ModelCacheError | undefined
    for (const url of urls) {
      let restart = false
      while (true) {
        signal.throwIfAborted()
        const resumed = !restart && !!statFile(part)?.size
        try {
          await receive(file, part, url, options, restart)
          const published = await publish(file, part, destination, signal)
          if (published) return published
          throw failure('integrity', url)
        } catch (error) {
          signal.throwIfAborted()
          if (!(error instanceof ModelCacheError) || !['http', 'network', 'integrity'].includes(error.code)) throw error
          // A bad prefix or an unsupported range gets one recovery attempt from byte zero.
          if (resumed && (error.code === 'integrity' || error.status === 416)) {
            restart = true
            continue
          }
          last = error
          transient ||= error.code === 'network' || error.status === 429 || (error.status ?? 0) >= 500
          break
        }
      }
    }
    if (!transient || round >= options.retries) throw last
    await delay(Math.min(250 * 2 ** round, 4000), undefined, { signal })
  }
}

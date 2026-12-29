import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'

export const WINDOWS_AV_CODES: ReadonlySet<number> = new Set([3221225477, -1073741819])

export function isWindowsAccessViolation(exitCode?: number): boolean {
  return exitCode !== undefined && WINDOWS_AV_CODES.has(exitCode)
}

export function parseIdleTimeoutMs(value: unknown, label = 'Idle timeout'): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new Error(`${label} must be an integer between 0 and 2147483647`)
  }
  return value
}

export interface JsonLineLaunchSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
}

export interface JsonLineWorkerOptions {
  readonly launch: (context: { cpuOnly: boolean }) => JsonLineLaunchSpec
  readonly cpuOnly?: boolean
  readonly allowCpuFallback?: boolean
  readonly captureStderr?: boolean
  readonly warmupTimeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly softCancelTimeoutMs?: number
  readonly killGraceMs?: number
  readonly label?: string
  readonly enhanceError?: (error: Error, exitCode?: number) => Error
  readonly onExit?: (error?: Error) => void
}

export interface JsonLineRequestOptions {
  readonly timeoutMs?: number
}

export interface CoordinatedWorker {
  readonly loaded: boolean
  ensureStarted(signal?: AbortSignal): Promise<void>
  stop(): Promise<void>
}

export interface JsonLineWorker extends CoordinatedWorker {
  readonly cpuFallbackActive: boolean
  request<T = Record<string, unknown>>(
    payload: Record<string, unknown>,
    signal: AbortSignal,
    options?: JsonLineRequestOptions,
  ): Promise<T>
  dispose(): Promise<void>
}

interface WorkerSession {
  readonly child: ChildProcessByStdio<Writable, Readable, Readable | null>
  readonly ready: Promise<WorkerSession>
  readonly closed: Promise<void>
  stderr: string
  warmed: boolean
  stopping: boolean
  exitCode?: number
  exitSignal?: NodeJS.Signals
  requestId?: string
  complete?: (error: Error | undefined, message?: Record<string, unknown>) => void
}

function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

export function createJsonLineWorker(options: JsonLineWorkerOptions): JsonLineWorker {
  const {
    launch,
    cpuOnly = false,
    allowCpuFallback = false,
    captureStderr = true,
    warmupTimeoutMs = 120_000,
    requestTimeoutMs = 180_000,
    softCancelTimeoutMs = 0,
    killGraceMs = 3_000,
    label = 'worker',
    enhanceError,
    onExit,
  } = options

  let forceCpu = false
  let disposed = false
  let session: WorkerSession | undefined

  function formatError(error: Error, exitCode?: number): Error {
    return enhanceError ? enhanceError(error, exitCode) : error
  }

  function start(): WorkerSession {
    const spec = launch({ cpuOnly: cpuOnly || forceCpu })
    const stdio: ['pipe', 'pipe', 'pipe' | 'ignore'] = ['pipe', 'pipe', captureStderr ? 'pipe' : 'ignore']
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      windowsHide: true,
      stdio,
    }) as ChildProcessByStdio<Writable, Readable, Readable | null>

    let resolveReady!: (entry: WorkerSession) => void
    let rejectReady!: (error: Error) => void
    const ready = new Promise<WorkerSession>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    let resolveClosed!: () => void
    const closed = new Promise<void>(resolve => { resolveClosed = resolve })

    const entry: WorkerSession = { child, ready, closed, stderr: '', warmed: false, stopping: false }
    session = entry

    const timer = setTimeout(() => {
      const detail = captureStderr && entry.stderr.trim() ? `: ${entry.stderr.trim()}` : ''
      rejectReady(new Error(`${label} warmup timed out${detail}`))
      void stopSession(entry)
    }, warmupTimeoutMs)
    timer.unref?.()

    if (captureStderr && child.stderr) {
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        entry.stderr = (entry.stderr + chunk).slice(-4096)
      })
    }

    const fail = (error: Error) => {
      clearTimeout(timer)
      rejectReady(error)
      entry.complete?.(error)
    }

    child.once('error', fail)
    child.stdin.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') fail(error)
    })

    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      let message: Record<string, unknown>
      try { message = JSON.parse(line) as Record<string, unknown> } catch { return }
      if (message?.type === 'ready') {
        clearTimeout(timer)
        entry.warmed = true
        resolveReady(entry)
      } else if (typeof message?.id === 'string' && message.id === entry.requestId) {
        if (message.cancelled === true) {
          entry.complete?.(new Error(`${label} request cancelled`), message)
        } else if (typeof message.error === 'string') {
          entry.complete?.(new Error(message.error), message)
        } else if (message.error) {
          entry.complete?.(new Error(String(message.error)), message)
        } else {
          entry.complete?.(undefined, message)
        }
      }
    })

    child.once('close', (code, signal) => {
      lines.close()
      entry.exitCode = code ?? undefined
      entry.exitSignal = signal ?? undefined
      if (session === entry) session = undefined
      const detail = captureStderr && entry.stderr.trim() ? `: ${entry.stderr.trim()}` : ''
      const error = new Error(`${label} exited (${code ?? signal})${detail}`)
      fail(error)
      resolveClosed()
      if (!disposed) onExit?.(entry.stopping ? undefined : error)
    })

    return entry
  }

  async function stopSession(target = session): Promise<void> {
    if (!target) return
    if (target.stopping) return target.closed
    target.stopping = true
    // EOF lets an idle interpreter/runtime release files cleanly before static destructors run.
    try {
      if (target.warmed && !target.requestId) target.child.stdin.end()
      else target.child.kill('SIGTERM')
    } catch { /* already exited */ }
    const timer = setTimeout(() => {
      try { target.child.kill('SIGKILL') } catch { /* already exited */ }
    }, killGraceMs)
    timer.unref?.()
    try {
      await target.closed
    } finally {
      clearTimeout(timer)
    }
  }

  async function ensureSession(signal?: AbortSignal): Promise<WorkerSession> {
    signal?.throwIfAborted()
    if (session?.stopping) await waitWithAbort(session.closed, signal)
    if (disposed) throw new Error(`${label} was disposed`)
    const active = session ?? start()
    try {
      return await waitWithAbort(active.ready, signal)
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      if (signal?.aborted) {
        if (!active.warmed) void stopSession(active)
        throw err
      }
      if (!allowCpuFallback || disposed || active.stopping) throw formatError(err, active.exitCode)
      if (isWindowsAccessViolation(active.exitCode)) throw formatError(err, active.exitCode)
      if (!cpuOnly && !forceCpu && (active.exitCode !== undefined || active.exitSignal !== undefined)) {
        forceCpu = true
        await active.closed
        if (disposed) throw new Error(`${label} was disposed`)
        const retry = session ?? start()
        try {
          return await waitWithAbort(retry.ready, signal)
        } catch (retryError) {
          const retryErr = retryError instanceof Error ? retryError : new Error(String(retryError))
          throw formatError(retryErr, retry.exitCode)
        }
      }
      throw formatError(err, active.exitCode)
    }
  }

  return {
    get loaded() { return !!session && session.warmed && !session.stopping && !session.requestId },
    get cpuFallbackActive() { return forceCpu },
    async ensureStarted(signal?: AbortSignal) {
      await ensureSession(signal)
    },
    async request<T = Record<string, unknown>>(
      payload: Record<string, unknown>,
      signal: AbortSignal,
      reqOptions: JsonLineRequestOptions = {},
    ): Promise<T> {
      signal.throwIfAborted()
      const active = await ensureSession(signal)
      signal.throwIfAborted()
      if (session !== active || active.stopping) throw new Error(`${label} stopped`)
      if (active.requestId !== undefined) throw new Error(`${label} busy`)
      const timeoutMs = reqOptions.timeoutMs ?? requestTimeoutMs
      return new Promise<T>((resolve, reject) => {
        const id = randomUUID()
        let aborted = false
        let abortReason: unknown
        let cancelTimer: NodeJS.Timeout | undefined

        const hardCancel = (error: unknown) => {
          void stopSession(active)
          active.complete?.(error instanceof Error ? error : new Error(String(error)))
        }

        const onTimeout = () => hardCancel(new Error(`${label} request timed out`))

        const onAbort = () => {
          aborted = true
          abortReason = signal.reason ?? new Error(`${label} request cancelled`)
          if (softCancelTimeoutMs > 0 && !active.stopping && active.warmed && active.child.stdin.writable) {
            try {
              active.child.stdin.write(`${JSON.stringify({ id, type: 'cancel' })}\n`)
            } catch {
              hardCancel(abortReason)
              return
            }
            cancelTimer = setTimeout(() => {
              if (active.requestId === id) hardCancel(abortReason)
            }, softCancelTimeoutMs)
            cancelTimer.unref?.()
            return
          }
          hardCancel(abortReason)
        }

        const reqTimer = setTimeout(onTimeout, timeoutMs)
        reqTimer.unref?.()

        active.requestId = id
        active.complete = (error, message) => {
          active.requestId = undefined
          active.complete = undefined
          clearTimeout(reqTimer)
          if (cancelTimer) clearTimeout(cancelTimer)
          signal.removeEventListener('abort', onAbort)
          if (aborted) reject(abortReason)
          else if (error) reject(error)
          else resolve(message as T)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        active.child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, err => {
          if (err && active.requestId === id && (err as NodeJS.ErrnoException).code !== 'EPIPE') {
            hardCancel(err)
          }
        })
      })
    },
    stop() {
      return stopSession()
    },
    async dispose() {
      disposed = true
      await stopSession()
    },
  }
}

export interface WorkerCoordinatorOptions {
  readonly idleTimeoutMs?: number
}

export interface CoordinatorRunHooks {
  readonly onLoading?: () => void
  readonly onReady?: () => void
  readonly onFailed?: (error: Error, aborted: boolean) => void
}

export interface WorkerCoordinator {
  readonly idleTimeoutMs: number
  readonly currentKey: string | undefined
  readonly busy: boolean
  setIdleTimeoutMs(ms: number): void
  run<T>(
    key: string,
    worker: CoordinatedWorker,
    signal: AbortSignal,
    operation?: () => Promise<T>,
    hooks?: CoordinatorRunHooks,
  ): Promise<T | undefined>
  wake(
    key: string,
    worker: CoordinatedWorker,
    signal?: AbortSignal,
    hooks?: CoordinatorRunHooks,
  ): Promise<boolean>
  notifyExit(worker: CoordinatedWorker): void
  stopIfCurrent(worker: CoordinatedWorker): Promise<void>
  close(): Promise<void>
}

export function createWorkerCoordinator(options: WorkerCoordinatorOptions = {}): WorkerCoordinator {
  let idleTimeoutMs = parseIdleTimeoutMs(options.idleTimeoutMs ?? 0)
  let current: { key: string; worker: CoordinatedWorker } | undefined
  let tail: Promise<void> = Promise.resolve()
  let pendingRuns = 0
  let waking = false
  let disposed = false
  let idleTimer: NodeJS.Timeout | undefined
  const lifetime = new AbortController()

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  function scheduleIdle() {
    clearIdleTimer()
    if (disposed || pendingRuns > 0 || !current || idleTimeoutMs <= 0) return
    const target = current
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      if (disposed || pendingRuns > 0 || current !== target) return
      current = undefined
      void target.worker.stop()
    }, idleTimeoutMs)
    idleTimer.unref?.()
  }

  function enqueue<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    const previous = tail
    let release!: () => void
    tail = new Promise<void>(resolve => { release = resolve })
    let acquired = false
    return waitWithAbort(previous, signal).then(
      async () => {
        acquired = true
        try {
          return await task()
        } finally {
          release()
        }
      },
      error => {
        if (!acquired) void previous.then(release)
        throw error
      },
    )
  }

  async function run<T>(
    key: string,
    worker: CoordinatedWorker,
    callerSignal: AbortSignal,
    operation?: () => Promise<T>,
    hooks?: CoordinatorRunHooks,
  ): Promise<T | undefined> {
    callerSignal.throwIfAborted()
    if (disposed) throw new Error('Coordinator was closed')
    const signal = AbortSignal.any([callerSignal, lifetime.signal])
    clearIdleTimer()
    pendingRuns++
    try {
      return await enqueue(signal, async () => {
        signal.throwIfAborted()
        if (current && current.worker !== worker) {
          const previous = current.worker
          current = undefined
          await previous.stop()
          signal.throwIfAborted()
        }
        current = { key, worker }
        if (!worker.loaded) {
          hooks?.onLoading?.()
          try {
            await worker.ensureStarted(signal)
            signal.throwIfAborted()
            current = { key, worker }
            hooks?.onReady?.()
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error))
            if (current?.worker === worker) current = undefined
            await worker.stop()
            hooks?.onFailed?.(err, signal.aborted)
            throw err
          }
        }
        signal.throwIfAborted()
        return operation ? await operation() : undefined
      })
    } finally {
      pendingRuns--
      scheduleIdle()
    }
  }

  return {
    get idleTimeoutMs() { return idleTimeoutMs },
    get currentKey() { return current?.key },
    get busy() { return pendingRuns > 0 },
    setIdleTimeoutMs(ms: number) {
      idleTimeoutMs = parseIdleTimeoutMs(ms)
      scheduleIdle()
    },
    run,
    async wake(key, worker, signal, hooks) {
      if (disposed || pendingRuns > 0 || waking || (current?.worker === worker && worker.loaded)) return false
      waking = true
      const wakeSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
      try {
        await run(key, worker, wakeSignal, undefined, hooks)
        return true
      } catch {
        return false
      } finally {
        waking = false
      }
    },
    notifyExit(worker) {
      if (current?.worker === worker) {
        current = undefined
        clearIdleTimer()
      }
    },
    async stopIfCurrent(worker) {
      if (current?.worker !== worker) return
      clearIdleTimer()
      await enqueue(lifetime.signal, async () => {
        if (current?.worker !== worker) return
        current = undefined
        await worker.stop()
      })
    },
    async close() {
      if (disposed) return
      disposed = true
      lifetime.abort()
      clearIdleTimer()
      await tail
      const active = current
      current = undefined
      if (active) await active.worker.stop()
    },
  }
}

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, win32 } from 'node:path'
import { ModelCacheError } from './model.js'

export const UV_VERSION = '0.13.9'

// GitHub release asset names and SHA-256 digests for astral-sh/uv 0.13.9.
const UV_BUILDS: Readonly<Record<string, readonly [string, string]>> = {
  'darwin-arm64': ['uv-aarch64-apple-darwin', '5aeca67f2283f75235de40d0bd9c0a5bbc5fce23b6d48b3bf9fa1b2db08382ca'],
  'darwin-x64': ['uv-x86_64-apple-darwin', '617a3211261b0fc739562f0071aa34e9739797c510208ede8e2977c30903d041'],
  'linux-x64': ['uv-x86_64-unknown-linux-gnu', 'a7fbaff2b9a271d85c1bdb540941090fd1ce011797b4abeb48e4dcd39c2471d5'],
  'linux-arm64': ['uv-aarch64-unknown-linux-gnu', '0797542018e541a9288855df555c8077eed06f7a47d206362030480e8ecc9f3d'],
  'win32-x64': ['uv-x86_64-pc-windows-msvc', 'edd61f7f5728a56cc62455386661860bdfc7bab65872f39b0c25bdcc1d8e1beb'],
  'win32-arm64': ['uv-aarch64-pc-windows-msvc', '72eed595983a4d7d22d79f21065b0f4479cc7e5c7a89104bb410c8f47559a878'],
}

export interface HostInfo {
  readonly platform: string
  readonly arch: string
  readonly report?: { getReport(): unknown }
}

export interface UvTarget {
  readonly key: string
  readonly platform: string
  readonly arch: string
  readonly asset: string
  readonly sha256: string
  readonly archive: string
  readonly member: string
  readonly executable: string
  readonly tar: string
  readonly python: readonly string[]
}

export interface ResolveUvTargetOptions {
  readonly executableName?: string
}

export interface ProbePythonOptions {
  readonly timeoutMs?: number
}

export interface InstallUvRuntimeOptions {
  readonly target: UvTarget
  readonly runtimeDirectory: string
  readonly venvName?: string
  readonly pythonPath: string
  readonly requirementsPath: string
  readonly probeCode: string
  readonly signal: AbortSignal
  readonly timeoutMs?: number
  readonly fetch?: typeof fetch
  readonly label?: string
}

export type PythonRuntimeStatus =
  | 'unchecked'
  | 'checking'
  | 'installing'
  | 'ready'
  | 'required'
  | 'invalidPython'

export interface ManagedPythonRuntimeOptions {
  readonly target?: UvTarget
  readonly runtimeDirectory: string
  readonly venvName?: string
  readonly pythonPath?: string
  readonly requirementsPath: string
  readonly probeCode: string
  readonly label?: string
  readonly timeoutMs?: number
  readonly fetch?: typeof fetch
}

export interface ManagedPythonRuntime {
  readonly target: UvTarget | undefined
  readonly runtimeDirectory: string
  readonly pythonPath: string | undefined
  readonly managed: boolean
  readonly status: PythonRuntimeStatus
  check(signal?: AbortSignal): Promise<boolean>
  install(signal: AbortSignal): Promise<void>
  reset(): void
}

function hasSupportedGlibc(host: HostInfo): boolean {
  const report = host.report?.getReport() as { header?: { glibcVersionRuntime?: unknown } } | undefined
  const version = report?.header?.glibcVersionRuntime
  if (typeof version !== 'string' || !version) return false
  const [major, minor] = version.split('.').map(Number)
  return major > 2 || (major === 2 && minor >= 27)
}

export function resolveUvTarget(host: HostInfo = process, options: ResolveUvTargetOptions = {}): UvTarget | undefined {
  const { platform, arch } = host
  const key = `${platform}-${arch}`
  const build = UV_BUILDS[key]
  if (!build) return undefined
  if (platform === 'linux' && !hasSupportedGlibc(host)) return undefined
  const [asset, sha256] = build
  const windows = platform === 'win32'
  return {
    key,
    platform,
    arch,
    asset,
    sha256,
    archive: `${asset}.${windows ? 'zip' : 'tar.gz'}`,
    member: windows ? 'uv.exe' : `${asset}/uv`,
    executable: options.executableName ?? `${asset}-${UV_VERSION}${windows ? '.exe' : ''}`,
    tar: windows ? win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar',
    python: windows ? ['Scripts', 'python.exe'] : ['bin', 'python'],
  }
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT' || code === 'EACCES') return false
    throw error
  }
}

function runProcess(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; signal: AbortSignal; cwd?: string },
): Promise<void> {
  const { env = process.env, signal, cwd } = options
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...args], {
      env,
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
    })
    let output = ''
    let failure: Error | undefined
    const collect = (chunk: string | Buffer) => { output = (output + chunk).slice(-6000) }
    child.stdout.setEncoding('utf8').on('data', collect)
    child.stderr.setEncoding('utf8').on('data', collect)
    child.on('error', error => { failure = error })
    let killTimer: NodeJS.Timeout | undefined
    const abort = () => {
      killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* already exited */ } }, 3000)
      killTimer.unref?.()
    }
    signal.addEventListener('abort', abort, { once: true })
    child.once('close', code => {
      if (killTimer) clearTimeout(killTimer)
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(signal.reason)
      else if (failure) reject(failure)
      else if (code !== 0) reject(new Error(`${command} exited (${code}): ${output.trim()}`))
      else resolve()
    })
  })
}

export async function probePythonRuntime(
  pythonPath: string,
  probeCode: string,
  signal?: AbortSignal,
  options: ProbePythonOptions = {},
): Promise<boolean> {
  signal?.throwIfAborted()
  if (!await isExecutable(pythonPath)) return false
  const timeoutMs = options.timeoutMs ?? 30_000
  const deadline = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)
  try {
    await runProcess(pythonPath, ['-I', '-X', 'utf8', '-c', probeCode], { signal: deadline })
    return true
  } catch {
    signal?.throwIfAborted()
    return false
  }
}

async function ensureUv(
  target: UvTarget,
  runtimeDirectory: string,
  signal: AbortSignal,
  transport: typeof fetch,
): Promise<string> {
  const executablePath = join(runtimeDirectory, target.executable)
  if (await isExecutable(executablePath)) return executablePath
  const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${target.archive}`
  const response = await transport(url, { signal }).catch(error => {
    signal.throwIfAborted()
    const reason = (error as { cause?: { message?: string }; message?: string })
    throw new Error(`Could not download uv ${UV_VERSION} from GitHub: ${reason.cause?.message ?? reason.message}`, { cause: error })
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Failed to download uv ${UV_VERSION}: HTTP ${response.status}`)
  }
  const data = Buffer.from(await response.arrayBuffer())
  // Verify archive digest before touching disk so damaged payloads leave no directories or temp files.
  if (createHash('sha256').update(data).digest('hex') !== target.sha256) {
    throw new Error(`uv ${UV_VERSION} archive checksum mismatch`)
  }
  signal.throwIfAborted()
  await mkdir(runtimeDirectory, { recursive: true })
  const stage = await mkdtemp(join(runtimeDirectory, 'uv-install-'))
  try {
    await writeFile(join(stage, target.archive), data, { signal })
    // Windows ships bsdtar; relative paths prevent interpreting drive letters as remote archives.
    await runProcess(target.tar, ['-xf', target.archive, target.member], { cwd: stage, signal })
    signal.throwIfAborted()
    await rename(join(stage, target.member), executablePath)
    return executablePath
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function installUvRuntime(options: InstallUvRuntimeOptions): Promise<void> {
  const {
    target,
    runtimeDirectory,
    venvName = 'venv',
    pythonPath,
    requirementsPath,
    probeCode,
    signal: caller,
    timeoutMs = 15 * 60_000,
    fetch: transport = globalThis.fetch,
    label = 'Python',
  } = options
  const signal = AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)])
  const uv = await ensureUv(target, runtimeDirectory, signal, transport)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    UV_NO_CONFIG: '1',
    UV_NO_CACHE: '1',
    UV_NO_PROGRESS: '1',
    UV_PYTHON_PREFERENCE: 'only-managed',
    UV_PYTHON_INSTALL_DIR: join(runtimeDirectory, 'python'),
  }
  if (!await isExecutable(pythonPath)) {
    await runProcess(uv, ['venv', '--allow-existing', '--python', '3.12', join(runtimeDirectory, venvName)], { env, signal })
  }
  await runProcess(uv, ['pip', 'sync', '--python', pythonPath, requirementsPath], { env, signal })
  if (!await probePythonRuntime(pythonPath, probeCode, signal)) {
    throw new Error(`${label} runtime check failed after setup`)
  }
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

export function createPythonRuntime(options: ManagedPythonRuntimeOptions): ManagedPythonRuntime {
  const {
    target,
    runtimeDirectory,
    venvName = 'venv',
    requirementsPath,
    probeCode,
    label = 'Python',
    timeoutMs,
    fetch: transport,
  } = options
  if (options.pythonPath !== undefined && !isAbsolute(options.pythonPath)) {
    throw new ModelCacheError('unsafe', 'Expected an absolute pythonPath')
  }
  const managed = options.pythonPath === undefined
  const pythonPath = options.pythonPath ?? (target ? join(runtimeDirectory, venvName, ...target.python) : undefined)
  let status: PythonRuntimeStatus = 'unchecked'
  let inFlight: Promise<boolean> | undefined

  function fallbackStatus(): PythonRuntimeStatus {
    return managed ? 'required' : 'invalidPython'
  }

  function runCheck(): Promise<boolean> {
    if (!target || !pythonPath) {
      status = fallbackStatus()
      return Promise.resolve(false)
    }
    if (status === 'ready') return Promise.resolve(true)
    if (inFlight) return inFlight
    status = 'checking'
    const task = probePythonRuntime(pythonPath, probeCode).then(
      available => {
        status = available ? 'ready' : fallbackStatus()
        return available
      },
      () => {
        status = fallbackStatus()
        return false
      },
    ).finally(() => {
      if (inFlight === task) inFlight = undefined
    })
    inFlight = task
    return task
  }

  return {
    target,
    runtimeDirectory,
    pythonPath,
    managed,
    get status() { return status },
    check(signal?: AbortSignal) {
      return raceAbort(runCheck(), signal)
    },
    async install(signal: AbortSignal) {
      signal.throwIfAborted()
      if (!target || !pythonPath) throw new Error(`Unsupported ${label} runtime platform`)
      if (!managed) throw new Error(`The configured pythonPath cannot run ${label}`)
      if (status === 'installing') throw new Error(`${label} runtime setup already in progress`)
      if (inFlight) {
        const ready = await raceAbort(inFlight.catch(() => false), signal)
        if (ready) return
      }
      if (status === 'ready') return
      status = 'installing'
      const task = installUvRuntime({
        target,
        runtimeDirectory,
        venvName,
        pythonPath,
        requirementsPath,
        probeCode,
        signal,
        timeoutMs,
        fetch: transport,
        label,
      }).then(
        () => { status = 'ready'; return true },
        error => { status = fallbackStatus(); throw error },
      ).finally(() => {
        if (inFlight === task) inFlight = undefined
      })
      inFlight = task
      await task
    },
    reset() {
      if (!inFlight) status = 'unchecked'
    },
  }
}

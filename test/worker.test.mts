import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  createJsonLineWorker,
  createWorkerCoordinator,
  isWindowsAccessViolation,
  parseIdleTimeoutMs,
} from '../dist/index.js'

function scratch(t: TestContext) {
  const tmp = realpathSync(tmpdir())
  const dir = mkdtempSync(join(tmp, 'lmc-worker-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(dir)), tmp)
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

test('parseIdleTimeoutMs and isWindowsAccessViolation validate exact boundaries', () => {
  assert.equal(parseIdleTimeoutMs(0), 0)
  assert.equal(parseIdleTimeoutMs(300_000), 300_000)
  assert.equal(parseIdleTimeoutMs(2_147_483_647), 2_147_483_647)
  for (const invalid of [-1, 1.5, 2_147_483_648, '0', null, undefined, NaN]) {
    assert.throws(() => parseIdleTimeoutMs(invalid, 'Custom idle'), /Custom idle must be an integer/)
  }
  assert.equal(isWindowsAccessViolation(3221225477), true)
  assert.equal(isWindowsAccessViolation(-1073741819), true)
  assert.equal(isWindowsAccessViolation(1), false)
  assert.equal(isWindowsAccessViolation(undefined), false)
})

test('createJsonLineWorker supports soft cancel while staying warm, hard cancel on timeout, and CPU fallback', async t => {
  const dir = scratch(t)
  const script = join(dir, 'fixture-worker.mjs')
  writeFileSync(script, `
import { createInterface } from 'node:readline'
const mode = process.env.FIXTURE_MODE
const cpuOnly = process.env.FIXTURE_CPU_ONLY === '1'
if (mode === 'gpu-crash' && !cpuOnly) {
  process.stderr.write('secret gpu prompt\\n')
  process.exit(1)
}
const pid = process.pid
process.stdout.write(JSON.stringify({ type: 'ready', pid, cpuOnly }) + '\\n')
let active = null
const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.type === 'cancel') {
    if (mode !== 'hang-cancel' && active && active.id === msg.id) {
      clearTimeout(active.timer)
      const id = active.id
      active = null
      process.stdout.write(JSON.stringify({ id, cancelled: true }) + '\\n')
    }
    return
  }
  if (msg.op === 'hang') {
    const timer = setTimeout(() => {
      active = null
      process.stdout.write(JSON.stringify({ id: msg.id, text: 'late', pid }) + '\\n')
    }, 5000)
    active = { id: msg.id, timer }
    return
  }
  process.stdout.write(JSON.stringify({ id: msg.id, text: msg.text, pid, cpuOnly }) + '\\n')
})
`)

  // 1. Soft cancel keeps the exact same child PID alive and warm.
  const softWorker = createJsonLineWorker({
    launch: ({ cpuOnly }) => ({
      command: process.execPath,
      args: [script],
      env: { ...process.env, FIXTURE_MODE: 'soft', FIXTURE_CPU_ONLY: cpuOnly ? '1' : '0' },
    }),
    captureStderr: false,
    softCancelTimeoutMs: 500,
    label: 'soft-fixture',
  })
  t.after(() => softWorker.dispose())
  const first = await softWorker.request<{ text: string; pid: number }>({ text: 'one' }, t.signal)
  assert.equal(first.text, 'one')
  const abortController = new AbortController()
  const cancelledPromise = softWorker.request({ op: 'hang' }, abortController.signal)
  setTimeout(() => abortController.abort(new Error('user-cancel')), 20)
  await assert.rejects(cancelledPromise, /user-cancel/)
  assert.equal(softWorker.loaded, true)
  const second = await softWorker.request<{ text: string; pid: number }>({ text: 'two' }, t.signal)
  assert.equal(second.text, 'two')
  assert.equal(second.pid, first.pid)

  // 2. Unresponsive soft cancel escalates to stopping the worker.
  const hangWorker = createJsonLineWorker({
    launch: () => ({
      command: process.execPath,
      args: [script],
      env: { ...process.env, FIXTURE_MODE: 'hang-cancel' },
    }),
    captureStderr: false,
    softCancelTimeoutMs: 60,
    killGraceMs: 200,
    label: 'hang-fixture',
  })
  t.after(() => hangWorker.dispose())
  const hangFirst = await hangWorker.request<{ pid: number }>({ text: 'a' }, t.signal)
  const hangAbort = new AbortController()
  const hangCall = hangWorker.request({ op: 'hang' }, hangAbort.signal)
  setTimeout(() => hangAbort.abort(new Error('abort-hang')), 20)
  await assert.rejects(hangCall, /abort-hang/)
  assert.equal(hangWorker.loaded, false)
  const hangSecond = await hangWorker.request<{ pid: number }>({ text: 'b' }, t.signal)
  assert.notEqual(hangSecond.pid, hangFirst.pid)

  // 3. Startup crash falls back to CPU once when allowCpuFallback is true.
  const gpuWorker = createJsonLineWorker({
    launch: ({ cpuOnly }) => ({
      command: process.execPath,
      args: [script],
      env: { ...process.env, FIXTURE_MODE: 'gpu-crash', FIXTURE_CPU_ONLY: cpuOnly ? '1' : '0' },
    }),
    allowCpuFallback: true,
    captureStderr: false,
    label: 'gpu-fixture',
  })
  t.after(() => gpuWorker.dispose())
  const fallbackReply = await gpuWorker.request<{ cpuOnly: boolean; text: string }>({ text: 'ok' }, t.signal)
  assert.equal(fallbackReply.cpuOnly, true)
  assert.equal(gpuWorker.cpuFallbackActive, true)
})

test('createWorkerCoordinator enforces a single resident worker, isolated queued aborts, and idle unload', async t => {
  const events: string[] = []
  function fakeWorker(name: string) {
    let loaded = false
    return {
      get loaded() { return loaded },
      async ensureStarted() { events.push(`start:${name}`); loaded = true },
      async stop() { if (loaded) events.push(`stop:${name}`); loaded = false },
    }
  }
  const w1 = fakeWorker('a')
  const w2 = fakeWorker('b')
  const coordinator = createWorkerCoordinator({ idleTimeoutMs: 40 })
  t.after(() => coordinator.close())

  const gate = Promise.withResolvers<void>()
  const firstRun = coordinator.run('a', w1, t.signal, async () => {
    await gate.promise
    return 'first'
  })
  const cancelledWaiter = new AbortController()
  const abortedRun = coordinator.run('b', w2, cancelledWaiter.signal, async () => 'skipped')
  cancelledWaiter.abort()
  await assert.rejects(abortedRun, { name: 'AbortError' })

  const secondRun = coordinator.run('b', w2, t.signal, async () => 'second')
  gate.resolve()
  assert.equal(await firstRun, 'first')
  assert.equal(await secondRun, 'second')
  assert.equal(coordinator.currentKey, 'b')
  assert.deepEqual(events, ['start:a', 'stop:a', 'start:b'])

  // Idle timer unloads w2 automatically.
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(w2.loaded, false)
  assert.equal(coordinator.currentKey, undefined)
  assert.deepEqual(events, ['start:a', 'stop:a', 'start:b', 'stop:b'])

  // Setting idleTimeoutMs to 0 disables idle unload and wake warms cleanly.
  coordinator.setIdleTimeoutMs(0)
  assert.equal(await coordinator.wake('a', w1, t.signal), true)
  assert.equal(w1.loaded, true)
  assert.equal(await coordinator.wake('a', w1, t.signal), false)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(w1.loaded, true)
})

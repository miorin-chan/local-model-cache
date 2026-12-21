import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'
import { defineModel } from '@miorin/local-model-cache'

export function temporary(t: TestContext) {
  const parent = realpathSync(tmpdir())
  const root = mkdtempSync(join(parent, 'model-cache-test-'))
  t.after(() => {
    if (dirname(root) !== parent || realpathSync(root) !== root) throw new Error('Unexpected test directory')
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

export function file(path: string, data: string) {
  return { path, bytes: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex') }
}

export const model = defineModel({
  id: 'sample', source: { type: 'https' },
  files: [{ ...file('weights.gguf', 'abcdef'), url: 'https://example.org/weights?signature=secret' }],
})
export const multi = defineModel({
  id: 'speech', source: { type: 'huggingface', repo: 'org/test', revision: 'a'.repeat(40) },
  files: [file('config.json', '{}'), { ...file('onnx/model.onnx', 'abcdef'), remotePath: 'int8/model.onnx' }],
})
export const offline: typeof fetch = async () => { throw new Error('Unexpected request') }

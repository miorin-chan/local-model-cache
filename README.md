# @miorin/local-model-cache

[中文](README.zh.md) · [Design (Chinese)](DESIGN.md)

Download and verify model files in the user's local cache.
This ESM library runs on Node.js 22.18+ with no runtime dependencies.
Run `pnpm install --frozen-lockfile` and `npm run build` in a checkout,
then `pnpm add /absolute/path/to/local-model-cache` in the consuming project.

## Get a model directory

```ts
import { createModelCache, defineModel } from '@miorin/local-model-cache'

const cache = createModelCache({ namespace: 'dictation' })
const model = defineModel({
  id: 'qwen2.5-0.5b-instruct',
  source: {
    type: 'huggingface', repo: 'Qwen/Qwen2.5-0.5B-Instruct-GGUF',
    revision: '9217f5db79a29953eb74d5343926648285ec7e67',
  },
  files: [{
    path: 'qwen2.5-0.5b-instruct.gguf', remotePath: 'qwen2.5-0.5b-instruct-q4_k_m.gguf',
    bytes: 491_400_032,
    sha256: '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db',
  }],
})

const state = await cache.inspect(model)
console.log(state.state, state.storedBytes)
// After user confirmation. The first download is about 491 MB.
const directory = await cache.download(model, {
  signal: AbortSignal.timeout(30 * 60_000),
  onProgress: ({ completedBytes, totalBytes }) => console.log(completedBytes, totalBytes),
})
```

Add one entry per file, including nested paths.
Hugging Face sources require a full 40-digit commit hash.
`remotePath` defaults to `path`.
For `source: { type: 'https' }`, give each file a `url` and optional `mirrors` array.
Use trusted manifests and download sources.

## Storage and removal

`defaultCacheRoot()` uses `miorin/models` under `~/Library/Caches` on macOS,
`%LOCALAPPDATA%` on Windows, or `$XDG_CACHE_HOME` (default `~/.cache`) on Linux.
Override `root` with an absolute path.
Use real directories throughout and a local filesystem supporting hard links and directory renames.
The cache separates snapshots by `namespace` (default `default`), model ID and file manifest.
Give each plugin a separate namespace.
Deletion affects everyone sharing a snapshot.

- `inspect(model)` reports `missing`, `partial`, `ready` or `invalid` offline.
  `storedBytes` includes partial files. `resolve(model)` returns a directory only when ready.
  Both methods and `download` accept `readOnlyDirectories` to reuse a complete verified directory in place,
  in the given order.
- `download(model)` returns the verified directory.
  `fileBytes` and `fileTotalBytes` track the current file.
  Progress can decrease on restart.
  Call again after cancellation to resume. All operations accept `signal`.
  Set a deadline for downloads.
- After confirmation,
  `remove(model, { expectedBytes: state.storedBytes, canRemove: () => !inUse })` returns bytes removed.
  The guard runs synchronously. Hide removal for read-only results.
  Removal only touches managed files, leaving unrelated files and empty directories intact.
  Investigate conflicts manually when the state is `invalid`.

## Sources and failures

`huggingFaceOrigins` defaults to `['https://huggingface.co']`.
With multiple sources, the first successful HEAD probe gets priority.
If all probes fail, downloads follow the configured order.
Set `probeTimeoutMs` (default 3000) to zero to skip probes.
Network, HTTP and integrity failures trigger fallback.
Network failures, HTTP 429 and server errors get one additional round by default.
Set `retries: 0` to disable extra rounds.
You can inject a compatible `fetch`.

`ModelCacheError.code` distinguishes manifest, path, conflict and download errors.
Download errors include the origin and HTTP status when available.
Filesystem and cancellation errors propagate.
Run `npm run check` and `npm pack --dry-run` to verify a checkout.

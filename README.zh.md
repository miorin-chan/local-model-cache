# @miorin/local-model-cache

[English](README.md) · [产品设计](DESIGN.md)

在用户的本地缓存目录下载、校验和管理模型文件。适用于 Node.js 22.18+，使用 ESM，无运行时依赖。
源码检出后执行 `pnpm install --frozen-lockfile` 和 `npm run build`。
在调用方项目中用 `pnpm add /绝对路径/local-model-cache` 接入。

## 从清单取得模型目录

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
// 用户确认下载后执行，首次约 491 MB。
const directory = await cache.download(model, {
  signal: AbortSignal.timeout(30 * 60_000),
  onProgress: ({ completedBytes, totalBytes }) => console.log(completedBytes, totalBytes),
})
```

多文件模型在 `files` 中逐个声明，`path` 可以包含子目录。
Hugging Face 使用完整的 40 位提交号，`remotePath` 默认等于 `path`。
普通 HTTPS 使用 `source: { type: 'https' }`，每个文件提供 `url`，可选 `mirrors` 数组。
只使用可信清单和下载源。

## 缓存与删除

`defaultCacheRoot()` 在 macOS 使用 `~/Library/Caches/miorin/models`，Windows 使用 `%LOCALAPPDATA%\miorin\models`，
Linux 使用 `$XDG_CACHE_HOME/miorin/models`，后者默认位于 `~/.cache` 下。
可指定绝对路径 `root`。目录各级须为真实目录，所在本地文件系统须支持硬链接和目录重命名。
缓存按 `namespace`（默认 `default`）、模型 ID 和文件清单分开。
每个插件应指定独立的命名空间，共用者会受同一次删除影响。

- `inspect(model)` 离线返回 `missing`、`partial`、`ready` 或 `invalid`。
  `storedBytes` 含下载片段，按文件长度统计。`resolve(model)` 仅在就绪时返回目录。
  两者和 `download` 都接受 `readOnlyDirectories`，按顺序原位复用符合清单的完整目录。
- `download(model)` 返回校验后的目录。
  进度中的 `fileBytes` 和 `fileTotalBytes` 描述当前文件，重新下载时进度可能回退。
  取消后再次调用即可续传。所有操作均接受 `signal`，建议给下载设置总时限。
- 用户确认后调用 `remove(model, { expectedBytes: state.storedBytes, canRemove: () => !inUse })`，返回删除的字节数。
  `canRemove` 同步执行。只读结果应隐藏删除操作。删除仅作用于可写目录，保留空目录和无关文件。
  遇到 `invalid` 需先人工核对冲突文件。

## 下载源与错误

`huggingFaceOrigins` 默认只有 `https://huggingface.co`。
多个来源会并行探测 HEAD，优先尝试最先成功的来源，全部失败则沿用配置顺序。
`probeTimeoutMs` 默认 3000，设为 0 可关闭探测。
网络、HTTP 或校验失败时尝试其他来源，网络故障、429 或服务端错误默认多试一轮，`retries: 0` 可关闭额外重试。
可注入兼容标准 `fetch` 的传输函数。

`ModelCacheError.code` 区分清单、路径、文件冲突和下载错误。
下载错误提供来源站点和可用的 HTTP 状态码。文件系统错误和取消直接向调用方传递。
开发验证使用 `npm run check` 和 `npm pack --dry-run`。

# @miorin/local-model-cache

[English](README.md) · [产品设计](DESIGN.md)

在用户的本地缓存目录下载、校验和管理模型文件。适用于 Node.js 22.18+，使用 ESM，无运行时依赖。
源码检出后执行 `pnpm install --frozen-lockfile` 和 `pnpm run build`。
在调用方项目中用 `pnpm add /绝对路径/local-model-cache` 接入。

## 从清单取得模型目录

```ts
import { createModelCache, defineModel, huggingFace } from '@miorin/local-model-cache'

const cache = createModelCache({
  namespace: 'dictation',
  sources: { hf: huggingFace('https://huggingface.co') },
})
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
  `canRemove` 同步执行。只读结果应隐藏删除操作。
  删除只涉及受管理的文件，保留空目录和无关文件。
  遇到 `invalid` 需先人工核对冲突文件。

## 下载源与错误

包不预设站点。`createModelCache` 的 `sources` 只在当前实例中注册，默认使用全部适用的注册源。
HTTPS 清单自带的直链和镜像优先，默认仅使用这些地址。
`download` 的 `sources` 可单独覆盖本次的完整列表，允许混用已注册名称和临时函数。
显式传空数组可禁止下载。候选源仍可通过 HTTPS 重定向到其他站点。

```ts
// 这次只用已注册的 hf。
await cache.download(model, { sources: ['hf'] })

// 这次只用下列两个站点，不会回退到 hf。
await cache.download(model, { sources: [
  huggingFace('https://mirror.example.org'),
  ({ sha256 }) => `https://store.example.org/objects/${sha256}`,
] })
```

自定义源是同步函数，接收 `modelId`、`source`、`path`、`remotePath`、`bytes` 和 `sha256`，
返回 HTTPS 地址，不适用时返回 `undefined`。
完全由函数确定地址时，模型可省略 `source`。
名称未知、地址非法或缺文件且没有适用源时，抛出 `code` 为 `source` 的错误。
切换来源仍能复用已有文件和下载片段。

多个来源会并行探测 HEAD，优先尝试最先成功的来源，全部失败则沿用配置顺序。
`probeTimeoutMs` 默认 3000，设为 0 可关闭探测。
网络、HTTP 或校验失败时尝试其他来源，网络故障、429 或服务端错误默认多试一轮，`retries: 0` 可关闭额外重试。
可注入兼容标准 `fetch` 的传输函数。

`ModelCacheError.code` 区分清单、路径、文件冲突和下载错误。
下载错误提供来源站点和可用的 HTTP 状态码。
文件系统错误和取消直接向调用方传递。

## 受管运行环境与常驻子进程

包同时导出纯 Node.js 的本地推理基础设施工具：

- `normalizeCacheRoot(path)` 拒绝相对路径，仅规范化系统临时目录别名（如 macOS `/var` → `/private/var`），
  保留用户目录下的符号链接拦截。
- `resolveUvTarget`、`probePythonRuntime`、
  `installUvRuntime` 与 `createPythonRuntime` 管理固定版本 `astral-sh/uv`（`UV_VERSION`）的 Python 3.12 虚拟环境，
  写盘前先校验压缩包 SHA-256，并提供单飞状态追踪；外部指定的 `pythonPath` 保持只读。
- `createJsonLineWorker`、`createWorkerCoordinator`、
  `parseIdleTimeoutMs` 与 `isWindowsAccessViolation` 监督 `stdio` JSON-lines 常驻子进程，
  支持可选软取消（保热态）、启动期 GPU→CPU 回退、`captureStderr: false` 隐私隔离、跨引擎单常驻互斥、
  空闲自动卸载与不抢占在途任务的 `wake()` 预热。

开发验证使用 `pnpm run check` 和 `pnpm pack --dry-run`。

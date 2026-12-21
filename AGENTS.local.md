# AGENTS.local

Project rules for `@miorin/local-model-cache` supplement [AGENTS.md](AGENTS.md).

- [DESIGN.md](DESIGN.md) describes the product scope and observable guarantees in Chinese.
- [README.md](README.md) and [README.zh.md](README.zh.md) explain the public API in English and Chinese.
- Keep this Node.js library independent of DSH and inference runtimes.
  Test the public package with disposable cache roots and fixture downloads.
  Never write to the user's actual cache during tests.
- Use Node.js 22.18+ and `pnpm install --frozen-lockfile`.
  Run `npm run check` and `npm pack --dry-run`.
  Format Markdown in the shared workspace with `python3 -B ../../tools/reflow/src md <path>`.
  Keep the generated `AGENTS.md` identical to the workspace template.

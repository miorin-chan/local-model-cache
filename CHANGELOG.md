# Changelog

All notable changes to `@miorin/local-model-cache` will be documented in this file.

## 0.1.0 (unreleased)

- Verified, resumable multi-file model downloads and local disk cache with SHA-256 verification,
  `O_NOFOLLOW` path guards, hard-link atomic publishing, cross-process locking and safe removal.
- Support caller-defined model sources (including `huggingFace` helper), read-only directory reuse,
  and per-download source overrides.

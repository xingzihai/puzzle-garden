# 变更记录

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.4.0-alpha.1] - 2026-12-08

### Changed

- 公开快照基于 `v5-wave9` 基准（2026-10-22）；后续未发布的修复不在此树中。
- 加入 Apache-2.0 `LICENSE`、`NOTICE`、`THIRD_PARTY_NOTICES.md` 与社区/CI 文件。
- 移除内部过程文档、官方纹理衍生图、`graphify-out/`、未被代码引用的 `assets/v02/registry/{tags,entities,palette,meta}.json`。
- `.githooks/post-*` 移除机器相关的硬编码 Python 路径；证据 fixture 的绝对路径改为 `<repo>` 占位。
- `zod` 4.6.5 → 4.6.7（GHSA-mrhx-c7xc-m3w5）；`ws` 固定 8.23.1。

## [Unreleased]

（后续开发）

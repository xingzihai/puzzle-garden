# 变更记录

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.4.0-alpha.3] - 草稿

### Changed

- 新增项目原创内容采用[拼图花园个人使用许可 1.0](LICENSE)，个人私人非商业使用免费，商业部署、企业内部使用、商业代码复用和有偿委托须另签付费合同。此前已按 Apache-2.0 提供的内容保留原授权，包括公开的 alpha.2 预览。
- 增加[授权指南](COMMERCIAL.md)、咨询入口和明确的贡献授权确认。单独保留历史条款及第三方许可。

### Added

- Studio 增加独立选案、施工中无题看图、活动与用途核对、长上下文折叠和原稿证据复核。
- 增加日间、黄昏及夜间开关光源对照，沿实际路线复查方块光、天空光和近景机位。
- 补充挖空覆盖、床门配对、钟的支承和床旁动线检查。生成稿仍须人工验看，详见[实测记录](docs/STUDIO-BEACON.md)。

## [0.4.0-alpha.2] - 2026-12-16

### Added

- 建筑工作室接入自研 Agent 循环，由 DeepSeek 通过 API 自主建造。支持并行候选、匿名复核和保留原始版本的定向修改。
- 增加结构和试放提示、游戏内交互验证、并发压力测试与可复核的评审记录。静态预检提供局部线索，美术效果仍需人工看图。
- 增加原版 Java 1.20.1 隔离复测工具。游戏文件、原版材质和运行记录仅在本机使用。

### Fixed

- 修正方块状态朝向、连接臂和纹理旋转。已有本地模型包需重新生成。
- 提示局部构件留空、珊瑚失水与箱盖被挡，保留原稿和失败记录供复核。

本次为预览版本，仍需真实用户评审和目标环境验证。

## [0.4.0-alpha.1] - 2026-12-08

### Changed

- 公开快照基于 `v5-wave9` 基准（2026-10-22）；后续未发布的修复不在此树中。
- 加入 Apache-2.0 `LICENSE`、`NOTICE`、`THIRD_PARTY_NOTICES.md` 与社区/CI 文件。
- 移除内部过程文档、官方纹理衍生图、`graphify-out/`、未被代码引用的 `assets/v02/registry/{tags,entities,palette,meta}.json`。
- `.githooks/post-*` 移除机器相关的硬编码 Python 路径；证据 fixture 的绝对路径改为 `<repo>` 占位。
- `zod` 4.6.5 → 4.6.7（GHSA-mrhx-c7xc-m3w5）；`ws` 固定 8.23.1。

## [Unreleased]

（后续开发）

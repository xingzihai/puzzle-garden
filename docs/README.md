# 文档

本目录收录当前工程和使用文档。

[个人使用与商业授权](../COMMERCIAL.md) · [建筑光环境报告](STUDIO-LIGHT.md) · [Studio 实测与开放条件](STUDIO-HORIZON.md) · [前轮记录](STUDIO-BEACON.md)

## 建议阅读路径

| 你的目标                 | 从这里开始                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------- |
| 第一次跑起来             | 根目录 [`README.md`](../README.md) → [`WORKFLOWS.md`](WORKFLOWS.md)                 |
| 理解系统设计             | [`ARCHITECTURE.md`](ARCHITECTURE.md)                                                |
| 规划建筑玩家能力与评测   | [`BUILDING-PLATFORM.md`](BUILDING-PLATFORM.md)                                      |
| 接设计层 / 构建层        | [`DESIGN-PIPELINE.md`](DESIGN-PIPELINE.md) → [`AGENT-RUNTIME.md`](AGENT-RUNTIME.md) |
| 改几何 / 建模 / 渲染     | [`GEOMETRY-RENDERING.md`](GEOMETRY-RENDERING.md)                                    |
| 查数据格式               | [`DATA-FORMATS.md`](DATA-FORMATS.md)                                                |
| 参与开发 / 跑门禁        | [`DEVELOPMENT.md`](DEVELOPMENT.md)                                                  |
| 查脚本、环境变量、包入口 | [`REFERENCE.md`](REFERENCE.md)                                                      |

## 文档清单

| 文件                                             | 说明                                                                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| [`ARCHITECTURE.md`](ARCHITECTURE.md)             | 分层与依赖规则、14 个包的职责、三条主数据流、核心不变量、入口地图。                                                                    |
| [`BUILDING-PLATFORM.md`](BUILDING-PLATFORM.md)   | 建筑玩家需求、Agent 能力规划、首批对照题和模型原稿核对口径。                                                                           |
| [`WORKFLOWS.md`](WORKFLOWS.md)                   | 从安装到设计会话、构建、建模、渲染、一致性检查的可执行流程与退出码。                                                                   |
| [`DATA-FORMATS.md`](DATA-FORMATS.md)             | RequirementGraph、DesignIntent、DesignScheme、BuildSpec / forbiddenRules、会话与内部 WebSummary、PGAR、ModelDocument、run 记录与版本。 |
| [`DEVELOPMENT.md`](DEVELOPMENT.md)               | Node / bwrap / Chrome 环境，并行质量门禁与缓存，新脚本，测试策略，编码约定，新增包 / 纯文件，Graphify 工作流。                         |
| [`AGENT-RUNTIME.md`](AGENT-RUNTIME.md)           | 单一 runner 的循环、工具连招与缓存、提示变体、质量事实、护栏与图片预算、LLM / SSE、沙箱、预算与停止原因。                              |
| [`DESIGN-PIPELINE.md`](DESIGN-PIPELINE.md)       | 交互层状态机、澄清、设计意图、质量卡与自检、方案、报告、预览、BuildBrief / BuildSeed、评审、禁项与证据。                               |
| [`GEOMETRY-RENDERING.md`](GEOMETRY-RENDERING.md) | 体素核心、World 构件 API、建模与体素化、测量与质量事实、一致性检查、渲染与模型无头渲染。                                               |
| [`REFERENCE.md`](REFERENCE.md)                   | npm scripts、环境变量、包导出、目录、资产、题库与许可证速查。                                                                          |

## 写作约定

- 正文用中文；代码标识、字段名、命令、路径保持英文原文。
- “必须 / 不得 / 只能”表示由代码或测试强制的约束，不是建议。
- 数字与上限以当前代码和 schema 为准；文档与代码冲突时先改代码或补测试，再改文档。
- 不把生成产物当手写文档：`generated/` 下的文件由脚本生成，修改后会被覆盖。

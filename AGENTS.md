## 项目边界（项目所有者于 2026-12-15 明确）

拼图花园的产品是**自研建筑 Agent 循环**。真实建造由循环通过 API 接入的 DeepSeek 完成。Codex 和所有子代理负责研发、测试和改进这个系统。把这条边界写入涉及建筑生成或评测的子任务。

- 当用户说“做巨构”“做精致小建筑”“看看最终效果”“提高建筑质量”时，默认目标是提升 DeepSeek 自主完成这些任务的能力。不得由 Codex 或子代理代写具体建筑、预制成品、替换模型提交物或手工精修后当作生成成果交付。
- 发现成品问题时，沿任务、提示、工具调用、执行、测量、渲染、反馈和提交记录定位原因。修改通用机制，再让 DeepSeek 通过同一循环重跑。保留原始提交与失败记录。可复用的几何工具与通用编译器可以改进，不得把题目答案藏进工具、种子或提示。
- 评价真实生成能力只用可追溯的原始模型产物。标明模型、任务、预置输入、运行记录、提交版本和验证范围。离线夹具、回放、人工样例单列，不能计作模型独立生成。未运行真实模型时明确说明。
- 已获授权在现有架构阻碍质量时重构、替换或删除过时实现。以系统的通用能力和可验证的质量收益为依据，保留用户数据和原始证据。详见 [架构原则](docs/ARCHITECTURE.md)。

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:

- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.

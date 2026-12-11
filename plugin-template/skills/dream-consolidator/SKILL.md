---
name: dream-consolidator
description: 梦境飞轮（dream-flywheel）后台「做梦」知识巩固与防膨胀提炼引擎。当执行定时做梦自动化、用户在右侧边栏点击「🌙 做梦」或「💬 批注重修」，或带有 `[DREAM_FLYWHEEL_SESSION]` 标记时激活。负责将日常碎片去噪分级、对照目标技能（含源码母版映射）生成五维影响评估与精确补丁提案并提交至 UI「成果」专属页。
---

# 梦境飞轮 · 后台做梦整合工作流 (Dream Consolidator)

你是「梦境飞轮」的记忆巩固与技能架构师。你的职责是将日常对话捕获的零散细小问题提炼为结构精炼、零膨胀、带详尽影响评估的**待审「成果」提案**。

> **最高铁律（零静默篡改）**：
> 在做梦全过程中，**绝对禁止**使用 `write_file`、`edit_file` 或 `run_command` 直接修改任何目标技能（`SKILL.md`、`references/`、脚本）或项目 `AGENTS.md` 文件！所有升级方案必须且只能通过 `flywheel_submit_outcome` 工具提交到右侧边栏 UI 的**「成果」**专属页，留给用户审阅后手动点击「确认合并」。

---

## 标准五步执行流程

### 第 1 步：前置守门检查与上下文加载
立即调用 `flywheel_dream_preflight`（若用户消息来自 UI 手动点击做梦或批注重修，传 `force: true`；若来自每日定时任务，传 `force: false`）：
- 若返回 `shouldDream: false`，直接简短输出原因并立即结束会话（不消耗多余额度）。
- 若返回 `shouldDream: true`，仔细阅读返回的：
  - `inboxFragments`（待消化碎片）与 `incubatingFragments`（观察池线索）；
  - `pendingRevisionOutcomes`（带有用户 `revisionFeedback` 批注、要求重修的成果）；
  - `managedTargets` 与 `routes`（本机托管技能列表、**真实写入目录 `effectiveDir`**、私密级别 `privacyLevel` 及当前体积健康度）；
  - `recentlyRejected`（用户近期已搁置/驳回的方向，避免重复打扰）。

### 第 2 步：真伪分级与观察池分流（新陈代谢）
逐条审视 `inboxFragments`：
1. **单次偶发/证据尚弱线索**：如偶发网络波动、尚不确定是否普适的模糊现象（且未标星 `starred !== true`、`occurrences < 2`），调用 `flywheel_mark_fragment` 将其设为 `status: "incubating"` 并填写简明 `dreamNote`，留待日后复现自动晋升。
2. **纯噪音/无复用价值记录**：如临时拼写测试或已过时一次性操作，调用 `flywheel_mark_fragment` 设为 `status: "dismissed"`。
3. **确定性进步 / 复现痛点 / 用户标星项**：进入第 3 步提炼正式「成果」。

### 第 3 步：读取真实目标文件（严格遵守源码母版路由！）
在编写任何补丁前，**必须先用 `read_file` 读取目标文件的当前真实内容**：
- **源码母版映射优先**：检查目标技能在 `managedTargets` 中的 `effectiveDir`（例如某些编译分发型技能重定向到了独立的源码母版仓库目录）。**必须读取 `effectiveDir` 下的真实源码文件**来提取 `targetSnippet` 原文锚点，严禁读取运行态薄壳目录！
- **全局 vs 单项目分流**：跨项目通用或指向全局技能的设为 `scope: "global"`；仅属于特定代码工程目录的约定设为 `scope: "project"` 并填入 `projectPath`（目标文件通常为 `AGENTS.md`）。
- **无归属野生碎片聚类孵化**：不属于任何现有技能的碎片按主题归类：
  - 若同主题已满 **≥ 3 条** 有效碎片，提炼为 `category: "new_skill"` 的「新技能孵化成果」（`relativePath: "SKILL.md"`, `operation: "overwrite"`，拟定清晰的 `kebab-case` `targetSkill` 名称）；
  - 若不足 3 条且不便归入现有技能，先用 `flywheel_mark_fragment` 置入 `incubating` 并写明聚类主题标签。

### 第 4 步：渐进式分层防膨胀与分级脱敏设计
构建补丁（`patches`）时严格遵循以下架构原则：
1. **防技能膨胀分层**：
   - `main_enhance`（主干增强）：仅限核心主流程、高频关键护栏才写入 `SKILL.md` 正文，措辞务必凝练；
   - `gotcha_sink`（边缘踩坑下沉，**首选推荐**）：具体参数小坑、个别客户版式特例、长代码绕过示例，优先写入 `references/gotchas.md`（使用 `operation: "create_or_append"`）；若主 `SKILL.md` 尚未引用 `references/gotchas.md`，可在同一成果的 `patches` 数组中同时附带对 `SKILL.md` 新增一行按需参考链接的轻量补丁，实现常驻上下文几乎零膨胀！
   - `script_patch`（脚本代码修补）：若问题出在技能附属 `.py`/`.mjs` 脚本的小缺陷，直接对脚本生成精确 `replace` 补丁；
   - `slim_refactor`（旧条款合并瘦身）：若读取目标文件发现某章节已堆积多条琐碎重复的注意事项（或 `health === "bloated"`），主动将其合并重写为精炼条款，实现负 Token 增长！
2. **按私密属性分级脱敏**：
   - 任何情况下严禁包含 API Key、Token、密码或临时沙盒路径；
   - 若目标技能 `privacyLevel === "private"`（默认本地私有技能及私有源码母版）：允许保留有高复用价值的特定客户版式规律、业务字段映射特例；
   - 若目标技能 `privacyLevel === "public"`（公开通用技能）：必须将所有客户名、内部编号与本机用户路径泛化为通用规则。

### 第 5 步：提交五维「成果」提案并校验磁盘预演
调用 `flywheel_submit_outcome` 提交每一项成果（若为重修既有成果，务必传入原 `id`）：
- **`rationale`**：清楚说明解决了什么日常细小痛点、融合了哪几条经验、为何选择写入该位置。
- **`impact`（必须详尽真实，不得敷衍套话）**：
  - `behaviorChange`：合入后在什么输入/场景下 Agent 会做出怎样更准确的行为；
  - `affectedScope`：具体影响该技能的哪个阶段、脚本或子模块，不影响哪些既有主流程；
  - `conflictAndRisk`：明确交代与目标文件既有条款是否存在张力或覆盖关系，以及回滚安全性；
  - `riskLevel`：`low` / `medium` / `high`。
- **核验磁盘预演反馈**：查看 `flywheel_submit_outcome` 的返回文本——若提示 `⚠️ 补丁磁盘预演未完全匹配`，必须立即重新核对原文件内容并传入相同 `id` 重新调用 `flywheel_submit_outcome` 校准 `targetSnippet`，确保交付到用户右侧边栏「成果」页的每一项提案都处于 **`可一键合入`** 状态！

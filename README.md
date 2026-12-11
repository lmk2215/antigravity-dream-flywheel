# 🌙 梦境飞轮 (Antigravity Dream Flywheel)

一款专为 **Antigravity** 打造的**跨对话知识飞轮与后台“做梦”巩固（Memory Consolidation）带 UI 插件**。

在日常与 Agent 协作时，往往会遇到大量**细小但有复利价值的摩擦、踩坑绕过方法、隐式偏好和用户纠偏**——它们太细碎了，不值得当场打断主线任务去大改 `SKILL.md`。**梦境飞轮** 负责在全机所有对话间无感收集这些碎片，定期或在后台一键“做梦”消化提炼，并将升级方案统一汇入面板专属的 **「成果」** 页，完整呈现同步目标、精确落盘路径、五维影响评估与行内 Diff，由你手动点击 **「确认合并」** 安全同步至各个技能。

---

## ✨ 核心特性

- **🌐 全机跨对话共享池 + 三轨无感收集**
  - **跨对话轨迹自动扫描**：自动增量扫描全机 `~/.gemini/antigravity/brain/` 下各独立对话的轨迹，提取「工具报错/护栏拦截 ➔ 成功绕过方案」与「用户中途纠偏/偏好微调」，标注来源对话并自动合并跨对话复现项；
  - **主 Agent 顺手静默速记**：内置 15 行超轻量常驻规则与 `flywheel_jot` 工具，不打断当前主线任务；
  - **生命周期钩子兜底 + 面板随手速记**：`PostToolUse` / `Stop` 钩子零 Token 实时捕获。
- **🔒 凭证硬拦截与按技能私密属性分级脱敏**
  - 入库前强制剥离 API Key、Bearer Token、密码及临时会话沙盒 UUID 路径；
  - 出库按目标技能 `private`（本地私有技能，保留可复用业务规律）或 `public`（公开通用技能，强制泛化脱敏并做路径/主体名称合规预警）分级审计。
- **🧠 省额度后台「做梦」与防技能膨胀新陈代谢**
  - 支持**每日定时智能定检**（未满阈值零消耗秒退）与**面板一键后台做梦**（复用内置模型，无需额外配置外部 API Key）；
  - **观察池缓冲**：偶发单次弱证据线索暂入观察池，跨对话复现自动晋升；
  - **渐进式分层防膨胀**：主干铁律进 `SKILL.md`，边缘踩坑优先下沉至 `references/gotchas.md`（常驻上下文零膨胀）或脚本补丁，主动产出「旧条款合并瘦身」与「新技能孵化」提案。
- **📋 专属「成果」五维审阅页 + 源码母版重定向 + 一键回滚**
  - **零静默篡改**：做梦绝不直接改写任何技能文件；
  - **五维详尽详情页**：清晰展示 ① 同步技能与精确落盘路径（支持为编译型技能配置**源码母版目录重定向**与**合并后一键构建命令**）、② 行为改变/影响范围/冲突风险/Token 账本/脱敏合规评估、③ 原始碎片溯源、④ 窄栏上下行内 Unified Diff（支持**直接改字微调**或**写批注派发重修**）；
  - **SHA-256 原文快照保护**：点击「✅ 确认合并」原子写入并备份原文，随时可在「回滚」页一键无损还原（自带外部脏修改防误覆盖检测）。
- **💬 新对话首屏 0-Token 轻提示**
  - 当后台有新提炼的待审「成果」时，仅在新开对话首屏通过 `metadata.user_markdown` 渲染一行模型不可见（0 Token 消耗）的提示条，日常进行中的对话零打扰。

---

## 🏗️ 飞轮闭环架构

```mermaid
flowchart TD
    subgraph Capture["1. 全机跨对话无感收集"]
        C1["跨对话轨迹增量采集器 (collector.mjs)"]
        C2["主 Agent 顺手记 (flywheel_jot) & 钩子嗅探"]
        C3["面板随手速记"]
    end

    San["凭证硬脱敏网关"] --> Pool[("全局共享碎片池 & 观察池")]
    C1 & C2 & C3 --> San

    subgraph Dream["2. 后台独立会话做梦"]
        D1["每日定时定检 / 面板一键后台做梦"]
        Consolidate["dream-consolidator 防膨胀分层提炼"]
    end

    Pool --> D1 --> Consolidate

    subgraph UI["3. 面板专属『成果』页 (零静默改文件)"]
        Detail["同步目标 / 源码重定向路径 / 五维影响报告 / Unified Diff"]
        Edit["在线改字微调 / 批注重修"]
        MergeBtn["用户手动点击『确认合并』"]
    end

    Consolidate --> Detail --> Edit --> MergeBtn
    MergeBtn --> Snap["SHA-256 快照备份 + 原子落盘 + 一键回滚"]
```

---

## 🚀 快速安装与部署

环境要求：**Node.js >= 20**（插件运行态服务端采用纯原生 Node ESM 实现，部署后零 `node_modules` 运行时依赖）。

```bash
git clone https://github.com/lmk2215/antigravity-dream-flywheel.git
cd antigravity-dream-flywheel
npm install
npm run deploy
```

执行全链路回归自检（11 项沙盒隔离测试）：

```bash
npm run verify
```

### 部署后使用方式

1. **打开面板**：开启一个新对话，在右侧边栏点击 **`+` ➔ `梦境飞轮`**（或从左侧全局导航栏进入 **梦境飞轮**）。
2. **开启后台守护与每日定检（可选）**：在 Antigravity 的 **Automations** 面板中：
   - 开启 **`梦境飞轮全局守护服务`**：解锁后台定时跨对话碎片同步，以及在任意无会话全局页面一键拉起后台做梦；
   - 开启 **`梦境飞轮每日智能定检做梦`**：每天早上 `09:00` 自动检查，未达阈值零消耗秒退。
3. **配置特殊技能源码映射（可选）**：若你有“运行态目录”与“源码母版仓库”分离的编译型技能，可在面板 **「技能映射」** 标签页添加重定向路径与合并后构建脚本（或写入本地 `~/.gemini/antigravity/plugin_data/dream-flywheel/preset-routes.json`）。

---

## 📂 工程结构

```text
├── src/
│   ├── core/
│   │   ├── sanitizer.mjs        # 凭证硬剥离与公开/私有分级合规审计
│   │   ├── router.mjs           # 技能自动发现、体积健康度与源码目录重定向
│   │   ├── store.mjs            # 全局单例原子存储、指纹去重与观察池晋升
│   │   ├── collector.mjs        # 跨全机对话 transcript.jsonl 增量采集引擎
│   │   └── merger.mjs           # Unified Diff 生成、原子合并与 SHA-256 快照回滚
│   ├── server/
│   │   └── mcp-server.mjs       # 原生 stdio MCP Server + MCP App UI 资源服务
│   ├── sidecar/
│   │   └── hub.mjs              # 全局常驻守护服务与官方会话创建桥
│   ├── hooks/                   # SessionStart / PostToolUse / Stop 生命周期钩子
│   └── ui/                      # 单列窄边栏深度优化 UI 源码
├── plugin-template/             # 插件清单、图标、常驻规则与 dream-consolidator 技能
└── scripts/                     # 单文件 HTML 打包 (build)、一键部署 (deploy) 与回归验证 (verify)
```

---

## 📄 许可证

[MIT](./LICENSE)

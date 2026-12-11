#!/usr/bin/env node
/**
 * 梦境飞轮 (dream-flywheel) 原生零外部运行时依赖 MCP Server + MCP App UI 资源服务
 * 同时承载：
 *  1. 模型可见工具：open_flywheel, flywheel_jot, flywheel_dream_preflight, flywheel_mark_fragment, flywheel_submit_outcome
 *  2. 侧边栏 App 专属工具 (visibility: ["app"])：app_get_dashboard, app_add_fragment, app_update_fragment, app_delete_fragment,
 *     app_update_outcome, app_merge_outcome, app_rollback_merge, app_save_route, app_delete_route, app_save_settings
 *  3. UI 资源：ui://dream-flywheel/app.html (text/html;profile=mcp-app)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectGlobalFragments } from '../core/collector.mjs';
import {
  executeOutcomeMerge,
  previewOutcomeOnDisk,
  rollbackSnapshotMerge
} from '../core/merger.mjs';
import { discoverManagedTargets } from '../core/router.mjs';
import { FlywheelStore } from '../core/store.mjs';
import { launchDreamConversationOfficial } from '../sidecar/hub.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_RESOURCE_URI = 'ui://dream-flywheel/app.html';

const PANE_META = {
  ui: {
    resourceUri: APP_RESOURCE_URI,
    visibility: ['model', 'app']
  },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: '梦境飞轮' },
      { type: 'global', title: '梦境飞轮' }
    ]
  }
};

const MODEL_ONLY_META = {
  ui: {
    visibility: ['model']
  }
};

const MODEL_AND_APP_META = {
  ui: {
    visibility: ['model', 'app']
  }
};

const APP_ONLY_META = {
  ui: {
    visibility: ['app']
  }
};

function resolveAppHtmlPath(explicitHtmlPath = '') {
  const candidates = [
    explicitHtmlPath,
    process.env.DREAM_FLYWHEEL_APP_HTML,
    path.resolve(__dirname, '../../ui/app.html'),
    path.resolve(__dirname, '../ui/dist/app.html'),
    path.resolve(__dirname, '../../dist/app.html')
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return path.resolve(__dirname, '../../ui/app.html');
}

async function dispatchDreamViaHubOrLocal(store, { prompt, title }) {
  // 1. 优先通过常驻 hub sidecar 调用官方 ConversationService / agentapi
  const rtPath = path.join(store.dataDir, 'hub-runtime.json');
  if (fs.existsSync(rtPath)) {
    try {
      const rt = JSON.parse(fs.readFileSync(rtPath, 'utf8'));
      if (rt?.port && rt?.token) {
        const res = await fetch(`http://127.0.0.1:${rt.port}/trigger-dream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rt.token}`
          },
          body: JSON.stringify({ prompt, title }),
          signal: AbortSignal.timeout(7000)
        });
        const body = await res.json().catch(() => ({}));
        if (res.ok && body?.ok) {
          return {
            launched: true,
            via: `hub-${body.via || 'sidecar'}`,
            conversationId: body.conversationId || ''
          };
        }
      }
    } catch {}
  }

  // 2. 若当前 MCP 进程自身已持有官方环境变量则直接调用
  const direct = await launchDreamConversationOfficial({ prompt, title });
  if (direct.ok) {
    return {
      launched: true,
      via: direct.via,
      conversationId: direct.conversationId || ''
    };
  }

  return {
    launched: false,
    needFrontendFallback: true,
    reason: direct.error || '后台守护服务尚未连接'
  };
}

export function buildDashboardPayload(store, extra = {}) {
  let syncStats = { scannedConversations: 0, totalTrackedConversations: 0, added: 0, updated: 0 };
  if (extra.skipAutoCollect !== true && !process.env.DREAM_FLYWHEEL_DISABLE_AUTO_COLLECT) {
    try {
      syncStats = collectGlobalFragments(store, {
        maxConversations: extra.forceRescan ? 40 : 25,
        forceRescan: Boolean(extra.forceRescan)
      });
    } catch {}
  } else {
    const cursorFile = path.join(store.dataDir, 'transcript_cursors.json');
    if (fs.existsSync(cursorFile)) {
      try {
        const cur = JSON.parse(fs.readFileSync(cursorFile, 'utf8'));
        syncStats.totalTrackedConversations = Object.keys(cur || {}).length;
      } catch {}
    }
  }

  const state = store.loadState();
  const managedTargets = discoverManagedTargets({
    routes: state.routes,
    workspacePaths: extra.workspacePaths || []
  });

  // 为所有成果附上实时磁盘 Unified Diff 预览与可合入检查
  const outcomesWithPreview = state.outcomes.map(out => {
    if (out.status === 'pending' || out.status === 'rolled_back') {
      try {
        const diskPreview = previewOutcomeOnDisk(out, state.routes);
        return {
          ...out,
          canApplyCleanly: diskPreview.canApplyCleanly,
          applyErrors: diskPreview.errors,
          patchPreviews: diskPreview.patchPreviews
        };
      } catch (err) {
        return {
          ...out,
          canApplyCleanly: false,
          applyErrors: [err?.message || String(err)],
          patchPreviews: []
        };
      }
    }
    return {
      ...out,
      canApplyCleanly: false,
      applyErrors: [],
      patchPreviews: []
    };
  });

  // 统计每个技能累计已合并成果数
  const mergeCountBySkill = {};
  for (const m of state.merges) {
    if (!m.rolledBackAt && m.targetSkill) {
      mergeCountBySkill[m.targetSkill] = (mergeCountBySkill[m.targetSkill] || 0) + 1;
    }
  }

  const enrichedTargets = managedTargets.map(t => ({
    ...t,
    evolvedCount: mergeCountBySkill[t.id] || mergeCountBySkill[t.dirName] || 0
  }));

  // 统计当前池中涉及的不同对话数
  const distinctConvs = new Set();
  for (const f of state.fragments) {
    if (f.conversationId) distinctConvs.add(f.conversationId);
    for (const cid of f.conversationIds || []) {
      if (cid) distinctConvs.add(cid);
    }
  }

  const counts = {
    pendingOutcomes: state.outcomes.filter(o => o.status === 'pending').length,
    mergedOutcomes: state.outcomes.filter(o => o.status === 'merged').length,
    inboxFragments: state.fragments.filter(f => f.status === 'inbox').length,
    incubatingFragments: state.fragments.filter(f => f.status === 'incubating').length,
    totalMerges: state.merges.filter(m => !m.rolledBackAt).length,
    trackedConversations: Math.max(syncStats.totalTrackedConversations || 0, distinctConvs.size),
    contributedConversations: distinctConvs.size
  };

  return {
    counts,
    syncStats,
    globalDataDir: store.dataDir,
    settings: state.settings,
    routes: state.routes,
    targets: enrichedTargets,
    outcomes: outcomesWithPreview,
    fragments: state.fragments.slice(0, 200),
    merges: state.merges.slice(0, 100),
    initialTab: extra.initialTab || 'outcomes',
    focusOutcomeId: extra.focusOutcomeId || ''
  };
}

export function getToolDefinitions() {
  return [
    {
      name: 'open_flywheel',
      title: '梦境飞轮',
      description:
        '打开或刷新「梦境飞轮」右侧边栏面板，查看待确认合并的技能提升「成果」详情、五维影响报告、Unified Diff 与日常碎片池。所有参数均可选。',
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['outcomes', 'fragments', 'routes', 'history'],
            description: '默认打开的标签页（默认 outcomes 成果页）'
          },
          outcomeId: {
            type: 'string',
            description: '可选：直接展开指定的成果详情卡片 ID'
          }
        }
      },
      _meta: PANE_META
    },
    {
      name: 'flywheel_jot',
      title: '记录飞轮碎片',
      description:
        '在日常对话中顺手静默记录一个细小的问题、用户纠正、命令参数踩坑绕过经验或特定客户业务特例到「梦境飞轮」待消化池（自动剥离密钥凭证，不改写任何技能文件，不打断主线任务）。',
      inputSchema: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '简明一句话标题（如“PowerShell 5.1 不支持 && 链式调用踩坑”或“某客户购销合同批号优先取 PI 列”）'
          },
          observation: {
            type: 'string',
            description: '详细现象、产生原因以及最终验证有效的解决方式/期望规则'
          },
          targetHint: {
            type: 'string',
            description: '可选：疑似关联的技能名（如 my-custom-skill）或留空待做梦聚类'
          },
          scope: {
            type: 'string',
            enum: ['global', 'project'],
            description: '作用域：跨项目通用或全局业务技能填 global；仅限当前代码仓库填 project'
          },
          projectPath: {
            type: 'string',
            description: '当 scope 为 project 时填入该项目根目录绝对路径'
          },
          confidence: {
            type: 'string',
            enum: ['confirmed', 'tentative'],
            description: '确定性经验填 confirmed（单次做梦即可出成果）；偶发待印证线索填 tentative'
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '可选主题标签数组，便于无归属碎片聚类孵化新技能'
          },
          starred: {
            type: 'boolean',
            description: '用户显式要求重点记录时设为 true'
          }
        },
        required: ['title', 'observation']
      },
      _meta: MODEL_AND_APP_META
    },
    {
      name: 'flywheel_dream_preflight',
      title: '做梦前置检查与拉取待消化池',
      description:
        '后台「做梦」会话第一步必须调用的守门与上下文加载工具。若未达做梦阈值（且非强制触发）则返回 shouldDream: false 以便零消耗退出；若达标则一次性返回待消化碎片、观察池线索、本机托管技能源码路径与体积健康度。',
      inputSchema: {
        type: 'object',
        properties: {
          force: {
            type: 'boolean',
            description: '由用户在 UI 手动点击“立即做梦”时传 true，忽略数量与天数门槛'
          }
        }
      },
      _meta: MODEL_ONLY_META
    },
    {
      name: 'flywheel_mark_fragment',
      title: '更新碎片消化状态',
      description:
        '供做梦引擎在消化过程中将证据尚弱的单次偶发碎片转入观察池 (incubating)，或将纯无效噪音标记为忽略 (dismissed)。',
      inputSchema: {
        type: 'object',
        properties: {
          fragmentId: { type: 'string', description: '碎片 ID (frag_...)' },
          status: {
            type: 'string',
            enum: ['incubating', 'dismissed', 'digested', 'inbox'],
            description: '目标状态'
          },
          dreamNote: {
            type: 'string',
            description: '简明记录为何暂留观察池或忽略的原因说明'
          }
        },
        required: ['fragmentId', 'status']
      },
      _meta: MODEL_ONLY_META
    },
    {
      name: 'flywheel_submit_outcome',
      title: '提交做梦提升成果提案',
      description:
        '供做梦引擎提交一项结构化的技能/规则提升「成果」到右侧边栏 UI 的「成果」专属页（严禁直接写目标技能文件）。提交时会自动预演磁盘补丁锚点、计算 Token 体积影响与公开/私有脱敏合规报告。',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: '可选：对既有成果进行批注重修时传入原成果 ID (out_...)'
          },
          title: { type: 'string', description: '成果简明中文标题' },
          category: {
            type: 'string',
            enum: ['main_enhance', 'gotcha_sink', 'script_patch', 'slim_refactor', 'new_skill', 'project_rule'],
            description:
              '成果类别：main_enhance(主干增强) / gotcha_sink(边缘踩坑下沉至 references) / script_patch(脚本代码修补) / slim_refactor(旧条款合并瘦身) / new_skill(新技能孵化) / project_rule(单项目规则)'
          },
          scope: {
            type: 'string',
            enum: ['global', 'project'],
            description: '作用域：global 或 project'
          },
          targetSkill: {
            type: 'string',
            description: '目标技能目录/标识名（新技能填拟建 kebab-case 目录名）'
          },
          targetDisplayName: {
            type: 'string',
            description: '目标技能友好显示名称'
          },
          projectPath: {
            type: 'string',
            description: '当 scope 为 project 时必填项目根目录绝对路径'
          },
          rationale: {
            type: 'string',
            description: '详尽说明此提升点源自哪些日常痛点、为什么选择该分层位置写入'
          },
          sourceFragmentIds: {
            type: 'array',
            items: { type: 'string' },
            description: '本次成果消费并融合的碎片 ID 列表'
          },
          patches: {
            type: 'array',
            description: '所见即所得精确补丁列表（可包含单文件或多文件协同补丁）',
            items: {
              type: 'object',
              properties: {
                relativePath: {
                  type: 'string',
                  description: '相对于目标技能根目录的文件路径，如 SKILL.md、references/gotchas.md、scripts/helper.py 或项目 AGENTS.md'
                },
                operation: {
                  type: 'string',
                  enum: ['replace', 'append_section', 'create_or_append', 'prepend', 'overwrite'],
                  description: '补丁操作方式：修改现有文件优先用 replace（提供精确 targetSnippet 锚点）或 append_section；下沉至 references/gotchas.md 推荐 create_or_append；新建技能用 overwrite'
                },
                sectionHeading: {
                  type: 'string',
                  description: '当 operation 为 append_section 时指定目标 Markdown 章节标题（如 ## 注意事项）'
                },
                targetSnippet: {
                  type: 'string',
                  description: '当 operation 为 replace 时必填：目标文件中真实存在的一段唯一原文上下文片段'
                },
                replacementSnippet: {
                  type: 'string',
                  description: '替换后或新增写入的完整精确文本内容'
                }
              },
              required: ['relativePath', 'operation', 'replacementSnippet']
            }
          },
          impact: {
            type: 'object',
            properties: {
              behaviorChange: { type: 'string', description: '合入后对 Agent 执行行为的具体正向改善说明' },
              affectedScope: { type: 'string', description: '具体影响哪些触发条件、子步骤或文件范围' },
              conflictAndRisk: { type: 'string', description: '与目标技能既有规则的冲突排查结论、潜在副作用及回滚安全性说明' },
              riskLevel: { type: 'string', enum: ['low', 'medium', 'high'], description: '变更风险评级' }
            },
            required: ['behaviorChange', 'affectedScope', 'conflictAndRisk']
          }
        },
        required: ['title', 'category', 'targetSkill', 'rationale', 'patches', 'impact']
      },
      _meta: MODEL_ONLY_META
    },
    // ==================== 以下为右侧边栏 UI 专属隐藏工具 ====================
    {
      name: 'app_get_dashboard',
      title: '读取飞轮全景状态',
      description: 'App 内部接口：拉取成果列表、实时磁盘 Diff、碎片池、技能路由与合并快照历史。',
      inputSchema: { type: 'object', properties: {} },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_add_fragment',
      title: 'UI 随手速记',
      description: 'App 内部接口：从右侧边栏手动添加碎片。',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          observation: { type: 'string' },
          targetHint: { type: 'string' },
          starred: { type: 'boolean' }
        },
        required: ['title']
      },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_update_fragment',
      title: 'UI 更新碎片',
      description: 'App 内部接口：标星、编辑或切换碎片状态。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          observation: { type: 'string' },
          targetHint: { type: 'string' },
          status: { type: 'string' },
          starred: { type: 'boolean' }
        },
        required: ['id']
      },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_delete_fragment',
      title: 'UI 删除碎片',
      description: 'App 内部接口：删除一条碎片。',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id']
      },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_update_outcome',
      title: 'UI 在线编辑微调或驳回成果',
      description: 'App 内部接口：在合并前直接改写补丁文本、标题，或搁置/驳回成果，并实时返回最新磁盘 Diff 与影响账本。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          rationale: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'rejected'] },
          rejectReason: { type: 'string' },
          revisionFeedback: { type: 'string' },
          patches: { type: 'array', items: { type: 'object' } }
        },
        required: ['id']
      },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_merge_outcome',
      title: 'UI 确认合并成果',
      description: 'App 内部接口：执行所见即所得原子合入并创建原文 SHA-256 快照备份。',
      inputSchema: {
        type: 'object',
        properties: { outcomeId: { type: 'string' } },
        required: ['outcomeId']
      },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_rollback_merge',
      title: 'UI 一键回滚合并快照',
      description: 'App 内部接口：通过快照安全还原已合并的目标文件。',
      inputSchema: {
        type: 'object',
        properties: {
          snapshotId: { type: 'string' },
          force: { type: 'boolean' }
        },
        required: ['snapshotId']
      },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_save_route',
      title: 'UI 保存技能源码路由映射',
      description: 'App 内部接口：新增或更新特殊技能源码母版目录重定向、私密属性与合并后置构建命令。',
      inputSchema: {
        type: 'object',
        properties: {
          targetSkill: { type: 'string' },
          displayName: { type: 'string' },
          enabled: { type: 'boolean' },
          privacyLevel: { type: 'string', enum: ['private', 'public'] },
          runtimeDir: { type: 'string' },
          sourceDir: { type: 'string' },
          postMergeLabel: { type: 'string' },
          postMergeCommand: { type: 'string' },
          notes: { type: 'string' }
        },
        required: ['targetSkill', 'sourceDir']
      },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_delete_route',
      title: 'UI 删除技能路由映射',
      description: 'App 内部接口：移除某条自定义路由映射。',
      inputSchema: {
        type: 'object',
        properties: { targetSkill: { type: 'string' } },
        required: ['targetSkill']
      },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_save_settings',
      title: 'UI 保存做梦阈值设置',
      description: 'App 内部接口：更新做梦触发碎片数量与间隔天数阈值。',
      inputSchema: {
        type: 'object',
        properties: {
          minFragmentsToDream: { type: 'number' },
          maxDaysBeforeDream: { type: 'number' },
          dailyCronTime: { type: 'string' }
        }
      },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_scan_conversations',
      title: 'UI 跨全部对话扫描同步碎片',
      description: 'App 内部接口：立即扫描全机所有近期对话轨迹并将细小改进与纠偏汇入全局共享碎片池。',
      inputSchema: {
        type: 'object',
        properties: {
          forceRescan: { type: 'boolean' }
        }
      },
      _meta: APP_ONLY_META
    },
    {
      name: 'app_trigger_dream',
      title: 'UI 跨视图启动全局后台做梦会话',
      description: 'App 内部接口：通过插件守护服务或官方会话接口直接创建独立后台做梦会话，不受当前面板是否绑定活跃对话限制。',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string' },
          title: { type: 'string' }
        },
        required: ['prompt']
      },
      _meta: APP_ONLY_META
    }
  ];
}

export class DreamFlywheelMcpServer {
  constructor({ dataDir = '', appHtmlPath = '' } = {}) {
    this.store = new FlywheelStore(dataDir);
    this.appHtmlPath = appHtmlPath;
  }

  readAppHtml() {
    const htmlFile = resolveAppHtmlPath(this.appHtmlPath);
    if (!fs.existsSync(htmlFile)) {
      return '<!doctype html><html><body style="font-family:sans-serif;padding:16px"><h3>梦境飞轮 UI 尚未构建</h3><p>请运行 npm run build 生成 app.html。</p></body></html>';
    }
    return fs.readFileSync(htmlFile, 'utf8');
  }

  async handleToolCall(name, args = {}) {
    switch (name) {
      case 'open_flywheel': {
        const dashboard = buildDashboardPayload(this.store, {
          initialTab: args.tab || 'outcomes',
          focusOutcomeId: args.outcomeId || ''
        });
        const summaryLine =
          `梦境飞轮面板已就绪：待确认合并「成果」 ${dashboard.counts.pendingOutcomes} 项，` +
          `待消化碎片 ${dashboard.counts.inboxFragments} 条，观察池 ${dashboard.counts.incubatingFragments} 条，` +
          `累计已进化合并 ${dashboard.counts.totalMerges} 次。`;
        return {
          content: [{ type: 'text', text: summaryLine }],
          structuredContent: dashboard
        };
      }

      case 'flywheel_jot': {
        const res = this.store.addFragment({
          title: args.title,
          observation: args.observation,
          targetHint: args.targetHint || '',
          scope: args.scope || 'global',
          projectPath: args.projectPath || '',
          confidence: args.confidence || 'confirmed',
          tags: args.tags || [],
          starred: Boolean(args.starred),
          source: 'agent_jot'
        });
        const msg = res.deduplicated
          ? `已归并至既有同类碎片 (${res.fragment.id})，累计出现 ${res.fragment.occurrences} 次${
              res.promoted ? '（已自动从观察池晋升至待提炼队列）' : ''
            }。`
          : `已静默记入梦境飞轮碎片池 (${res.fragment.id})${
              res.fragment.redactedCount > 0 ? `，自动剥离 ${res.fragment.redactedCount} 处敏感凭证/临时路径` : ''
            }。`;
        return {
          content: [{ type: 'text', text: msg }],
          structuredContent: res
        };
      }

      case 'flywheel_dream_preflight': {
        if (!process.env.DREAM_FLYWHEEL_DISABLE_AUTO_COLLECT) {
          try {
            collectGlobalFragments(this.store, { maxConversations: 30 });
          } catch {}
        }
        const gate = this.store.checkDreamGate({ force: Boolean(args.force) });
        if (!gate.shouldDream) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    shouldDream: false,
                    reason: gate.reason,
                    counts: gate.counts
                  },
                  null,
                  2
                )
              }
            ],
            structuredContent: gate
          };
        }

        const state = this.store.loadState();
        const targets = discoverManagedTargets({ routes: state.routes });
        const inboxFragments = state.fragments.filter(f => f.status === 'inbox');
        const incubatingFragments = state.fragments.filter(f => f.status === 'incubating');
        const rejectedOutcomes = state.outcomes
          .filter(o => o.status === 'rejected')
          .slice(0, 15)
          .map(o => ({ title: o.title, targetSkill: o.targetSkill, rejectReason: o.rejectReason }));
        const pendingRevisionOutcomes = state.outcomes
          .filter(o => o.status === 'pending' && o.revisionFeedback)
          .map(o => ({
            id: o.id,
            title: o.title,
            targetSkill: o.targetSkill,
            revisionFeedback: o.revisionFeedback,
            patches: o.patches
          }));

        const payload = {
          shouldDream: true,
          reason: gate.reason,
          inboxFragments,
          incubatingFragments,
          pendingRevisionOutcomes,
          managedTargets: targets,
          routes: state.routes,
          recentlyRejected: rejectedOutcomes
        };

        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload
        };
      }

      case 'flywheel_mark_fragment': {
        const updated = this.store.updateFragment(args.fragmentId, {
          status: args.status,
          dreamNote: args.dreamNote || ''
        });
        if (!updated) {
          return {
            isError: true,
            content: [{ type: 'text', text: `未找到碎片 ID: ${args.fragmentId}` }]
          };
        }
        return {
          content: [{ type: 'text', text: `已将碎片 ${updated.id} 更新为 ${updated.status}。` }],
          structuredContent: { fragment: updated }
        };
      }

      case 'flywheel_submit_outcome': {
        const outcome = this.store.submitOutcome(args);
        const diskCheck = previewOutcomeOnDisk(outcome, this.store.loadState().routes);
        const warningText = diskCheck.canApplyCleanly
          ? '磁盘补丁预演通过（可干净一键合入）。'
          : `⚠️ 注意：补丁磁盘预演未完全匹配 (${diskCheck.errors.join('；')})，请调用 flywheel_submit_outcome 传入相同 id="${outcome.id}" 修正 targetSnippet 原文锚点！`;

        return {
          content: [
            {
              type: 'text',
              text:
                `成果提案已提交至 UI「成果」页：${outcome.title} (${outcome.id})\n` +
                `- 同步目标：${outcome.targetDisplayName} (${outcome.patches.map(p => p.resolvedPath).join(', ')})\n` +
                `- 体积评估：${outcome.impact.tokenDelta.bloatAssessment}\n` +
                `- 合规核验：${outcome.impact.compliance.summary}\n` +
                `- 预演结果：${warningText}`
            }
          ],
          structuredContent: {
            outcome,
            canApplyCleanly: diskCheck.canApplyCleanly,
            errors: diskCheck.errors
          }
        };
      }

      // ==================== App UI 内部调用 ====================
      case 'app_get_dashboard': {
        const dashboard = buildDashboardPayload(this.store);
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: dashboard
        };
      }

      case 'app_add_fragment': {
        this.store.addFragment({
          title: args.title,
          observation: args.observation || args.title,
          targetHint: args.targetHint || '',
          starred: Boolean(args.starred),
          confidence: 'confirmed',
          source: 'manual_ui'
        });
        const dashboard = buildDashboardPayload(this.store, { initialTab: 'fragments' });
        return {
          content: [{ type: 'text', text: '已添加碎片' }],
          structuredContent: dashboard
        };
      }

      case 'app_update_fragment': {
        this.store.updateFragment(args.id, args);
        const dashboard = buildDashboardPayload(this.store, { initialTab: 'fragments' });
        return {
          content: [{ type: 'text', text: '已更新碎片' }],
          structuredContent: dashboard
        };
      }

      case 'app_delete_fragment': {
        this.store.deleteFragment(args.id);
        const dashboard = buildDashboardPayload(this.store, { initialTab: 'fragments' });
        return {
          content: [{ type: 'text', text: '已删除碎片' }],
          structuredContent: dashboard
        };
      }

      case 'app_update_outcome': {
        const updated = this.store.updateOutcome(args.id, args);
        if (!updated) {
          return {
            isError: true,
            content: [{ type: 'text', text: `未找到成果: ${args.id}` }]
          };
        }
        const dashboard = buildDashboardPayload(this.store, {
          initialTab: 'outcomes',
          focusOutcomeId: updated.id
        });
        return {
          content: [{ type: 'text', text: '已更新成果' }],
          structuredContent: dashboard
        };
      }

      case 'app_merge_outcome': {
        const mergeResult = executeOutcomeMerge(args.outcomeId, this.store);
        const dashboard = buildDashboardPayload(this.store, {
          initialTab: 'outcomes',
          focusOutcomeId: args.outcomeId
        });
        return {
          content: [{ type: 'text', text: `已成功合并成果: ${mergeResult.outcome.title}` }],
          structuredContent: {
            mergeResult,
            dashboard
          }
        };
      }

      case 'app_rollback_merge': {
        const rbResult = rollbackSnapshotMerge(args.snapshotId, this.store, {
          force: Boolean(args.force)
        });
        const dashboard = buildDashboardPayload(this.store, { initialTab: 'history' });
        return {
          content: [{ type: 'text', text: rbResult.rolledBack ? '已回滚快照' : rbResult.message }],
          structuredContent: {
            rollbackResult: rbResult,
            dashboard
          }
        };
      }

      case 'app_save_route': {
        this.store.saveRoute(args);
        const dashboard = buildDashboardPayload(this.store, { initialTab: 'routes' });
        return {
          content: [{ type: 'text', text: '已保存技能路由映射' }],
          structuredContent: dashboard
        };
      }

      case 'app_delete_route': {
        this.store.deleteRoute(args.targetSkill);
        const dashboard = buildDashboardPayload(this.store, { initialTab: 'routes' });
        return {
          content: [{ type: 'text', text: '已移除技能路由映射' }],
          structuredContent: dashboard
        };
      }

      case 'app_save_settings': {
        const state = this.store.loadState();
        if (Number.isFinite(args.minFragmentsToDream) && args.minFragmentsToDream >= 1) {
          state.settings.minFragmentsToDream = Math.floor(args.minFragmentsToDream);
        }
        if (Number.isFinite(args.maxDaysBeforeDream) && args.maxDaysBeforeDream >= 1) {
          state.settings.maxDaysBeforeDream = Math.floor(args.maxDaysBeforeDream);
        }
        if (typeof args.dailyCronTime === 'string' && /^\d{2}:\d{2}$/.test(args.dailyCronTime)) {
          state.settings.dailyCronTime = args.dailyCronTime;
        }
        this.store.saveState(state);
        const dashboard = buildDashboardPayload(this.store, { initialTab: 'routes' });
        return {
          content: [{ type: 'text', text: '已保存做梦阈值设置' }],
          structuredContent: dashboard
        };
      }

      case 'app_scan_conversations': {
        const dashboard = buildDashboardPayload(this.store, {
          initialTab: 'fragments',
          forceRescan: Boolean(args.forceRescan)
        });
        return {
          content: [{ type: 'text', text: '已完成全机对话轨迹同步' }],
          structuredContent: dashboard
        };
      }

      case 'app_trigger_dream': {
        const launchRes = await dispatchDreamViaHubOrLocal(this.store, {
          prompt: args.prompt,
          title: args.title || '🌙 梦境飞轮 · 后台知识消化'
        });
        return {
          content: [{ type: 'text', text: launchRes.launched ? '已在后台启动做梦会话' : launchRes.reason }],
          structuredContent: launchRes
        };
      }

      default:
        throw new Error(`未知工具: ${name}`);
    }
  }

  async dispatchRequest(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;
    const isNotification = !Object.hasOwn(msg, 'id');

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    try {
      let result;
      switch (method) {
        case 'initialize':
          result = {
            protocolVersion: params?.protocolVersion || '2025-03-26',
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false }
            },
            serverInfo: {
              name: 'dream-flywheel',
              version: '1.0.0'
            }
          };
          break;

        case 'ping':
          result = {};
          break;

        case 'resources/list':
          result = {
            resources: [
              {
                uri: APP_RESOURCE_URI,
                name: '梦境飞轮侧边栏工作台',
                description: '右侧边栏「成果」详情审阅、五维影响评估、Unified Diff 合并与碎片池界面',
                mimeType: 'text/html;profile=mcp-app',
                _meta: {
                  ui: {
                    prefersBorder: false
                  }
                }
              }
            ]
          };
          break;

        case 'resources/read': {
          if (params?.uri !== APP_RESOURCE_URI) {
            throw Object.assign(new Error(`未知资源 URI: ${params?.uri}`), { code: -32602 });
          }
          result = {
            contents: [
              {
                uri: APP_RESOURCE_URI,
                mimeType: 'text/html;profile=mcp-app',
                text: this.readAppHtml(),
                _meta: {
                  ui: {
                    prefersBorder: false
                  }
                }
              }
            ]
          };
          break;
        }

        case 'tools/list':
          result = {
            tools: getToolDefinitions()
          };
          break;

        case 'tools/call': {
          const toolName = params?.name;
          const toolArgs = params?.arguments || {};
          try {
            result = await this.handleToolCall(toolName, toolArgs);
          } catch (toolErr) {
            result = {
              isError: true,
              content: [{ type: 'text', text: `执行失败: ${toolErr?.message || String(toolErr)}` }]
            };
          }
          break;
        }

        default:
          if (isNotification) return null;
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` }
          };
      }

      if (isNotification) return null;
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: err?.code || -32603,
          message: err?.message || 'Internal error'
        }
      };
    }
  }
}

export function startStdioMcpServer(options = {}) {
  const server = new DreamFlywheelMcpServer(options);
  process.stdout.on('error', () => {});

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' }
          }) + '\n'
        );
        continue;
      }
      server.dispatchRequest(parsed).then(resp => {
        if (resp) {
          process.stdout.write(JSON.stringify(resp) + '\n');
        }
      });
    }
  });

  process.stdin.on('end', () => {
    const trailing = buffer.trim();
    if (!trailing) {
      process.exit(0);
      return;
    }
    try {
      const parsed = JSON.parse(trailing);
      server.dispatchRequest(parsed).then(resp => {
        if (resp) process.stdout.write(JSON.stringify(resp) + '\n');
        process.exit(0);
      });
    } catch {
      process.exit(0);
    }
  });
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  startStdioMcpServer();
}

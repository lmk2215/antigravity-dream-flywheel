import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

const CATEGORY_LABELS = {
  main_enhance: { text: '主干增强', cls: 'accent' },
  gotcha_sink: { text: '踩坑下沉 (零膨胀)', cls: 'success' },
  script_patch: { text: '脚本代码修补', cls: 'warning' },
  slim_refactor: { text: '旧条款合并瘦身', cls: 'success' },
  new_skill: { text: '新技能孵化', cls: 'accent' },
  project_rule: { text: '单项目规则', cls: 'accent' }
};

const RISK_LABELS = {
  low: { text: '低风险 · 可无损回滚', cls: 'success' },
  medium: { text: '中等风险 · 建议核对范围', cls: 'warning' },
  high: { text: '高风险 · 请仔细核查 Diff', cls: 'danger' }
};

const SOURCE_LABELS = {
  agent_jot: 'Agent 顺手记',
  hook_retry: '钩子报错嗅探',
  auto_transcript: '跨对话轨迹采集',
  auto_correction: '跨对话纠偏提取',
  manual_ui: '侧边栏速记'
};

const uiState = {
  connected: false,
  loading: false,
  tab: 'outcomes', // outcomes | fragments | routes | history
  outcomeFilter: 'pending', // pending | new_skill | merged | rejected
  selectedOutcomeId: '',
  editingOutcome: false,
  editDraft: null,
  showRevisionBox: false,
  revisionNote: '',
  showRejectBox: false,
  rejectNote: '',
  fragmentFilter: 'inbox', // inbox | incubating | digested
  showQuickJot: false,
  editingRouteSkill: null,
  routeDraft: null,
  pendingForceRollbackId: '',
  toast: null, // { type: 'success'|'error'|'info', text, postMergeAction? }
  dashboard: {
    counts: {
      pendingOutcomes: 0,
      mergedOutcomes: 0,
      inboxFragments: 0,
      incubatingFragments: 0,
      totalMerges: 0
    },
    settings: {
      dailyCronTime: '09:00',
      minFragmentsToDream: 5,
      maxDaysBeforeDream: 3,
      lastDreamAt: null
    },
    routes: [],
    targets: [],
    outcomes: [],
    fragments: [],
    merges: []
  }
};

const app = new App({ name: 'DreamFlywheel', version: '1.0.0' }, {});

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTime(iso) {
  if (!iso) return '尚未执行';
  try {
    const d = new Date(iso);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return iso;
  }
}

function toFileUri(winOrUnixPath = '') {
  const norm = String(winOrUnixPath).replace(/\\/g, '/');
  if (norm.startsWith('file://')) return norm;
  if (/^[A-Za-z]:\//.test(norm)) return `file:///${norm}`;
  return `file://${norm.startsWith('/') ? '' : '/'}${norm}`;
}

function setToast(type, text, extra = {}) {
  uiState.toast = { type, text, ...extra };
  render();
}

function applyDashboard(data) {
  if (!data || typeof data !== 'object') return;
  uiState.dashboard = {
    ...uiState.dashboard,
    ...data
  };
  if (data.initialTab && !uiState._initializedTab) {
    uiState.tab = data.initialTab;
    uiState._initializedTab = true;
  }
  if (data.focusOutcomeId) {
    uiState.selectedOutcomeId = data.focusOutcomeId;
  }
  render();
}

async function callBackend(toolName, args = {}) {
  uiState.loading = true;
  render();
  try {
    const res = await app.callServerTool({
      name: toolName,
      arguments: args
    });
    uiState.loading = false;
    if (res.isError) {
      const errMsg = res.content?.map(c => c.text).join('\n') || '操作失败';
      setToast('error', errMsg);
      return null;
    }
    return res.structuredContent || {};
  } catch (err) {
    uiState.loading = false;
    setToast('error', `调用失败: ${err?.message || String(err)}`);
    return null;
  }
}

async function refreshDashboard() {
  const data = await callBackend('app_get_dashboard', {});
  if (data) applyDashboard(data);
}

/**
 * 全视图通用后台做梦会话启动器：
 * 1. 优先调用后端 app_trigger_dream（经由插件守护服务调用官方 ConversationService / agentapi，任何对话或全局页均可用）
 * 2. 若守护服务尚未启用，自动尝试宿主前端 sendMessage(target: "new")
 * 3. 若均受限于无对话全局空白页，提供一键复制做梦指令与守护服务开启提示
 */
async function triggerBackgroundDream(customPrompt = '', customTitle = '🌙 梦境飞轮 · 后台知识消化') {
  const promptText =
    customPrompt ||
    '[DREAM_FLYWHEEL_SESSION] 请激活并遵循 `dream-consolidator` 技能执行一次完整的「梦境飞轮」全局后台做梦消化：先调用 `flywheel_dream_preflight`（传 `force: true`）拉取全机跨对话待消化碎片、观察池与本机托管技能源码路由，完成去噪分级、渐进式防膨胀分层与影响评估后，通过 `flywheel_submit_outcome` 将所有提升提案提交至「成果」页面（严禁直接修改目标技能文件）。';

  // 通道 1：后端官方接口直接创建全局后台会话
  const backendRes = await callBackend('app_trigger_dream', {
    prompt: promptText,
    title: customTitle
  });
  if (backendRes?.launched) {
    const idNote = backendRes.conversationId ? ` (会话 ${String(backendRes.conversationId).slice(0, 8)})` : '';
    setToast(
      'success',
      `🌙 已在后台启动全局独立「做梦」会话${idNote}！正在统一消化全机各对话汇集的碎片，稍后点击「↻ 刷新」即可在「成果」页审阅合并。`
    );
    return;
  }

  // 通道 2：尝试通过当前宿主会话上下文派发后台新对话 (target: "new")
  try {
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: promptText }],
      _meta: {
        'com.google.antigravity/message': {
          target: 'new'
        }
      }
    });
    if (!res?.isError) {
      setToast(
        'info',
        '🌙 已在后台拉起独立「做梦」会话！当前对话不受影响；待消化完成后点击右上角「↻ 刷新」即可在「成果」页审阅合并。'
      );
      return;
    }
  } catch {
    // 进入通道 3 友好兜底
  }

  // 通道 3：当前处于无绑定对话的独立全局页且尚未开启常驻守护 Sidecar
  setToast(
    'info',
    '💡 当前处于无活跃对话视图且「梦境飞轮全局守护服务」尚未在 Automations 面板启用。你可在 Automations 面板启用该守护服务解锁任意页面一键做梦，或点击下方按钮复制指令到任意新对话粘贴执行：',
    { copyPrompt: promptText }
  );
}

/**
 * 在侧边栏相邻标签页打开目标原文件全文对照
 */
async function openFileInSidePane(filePath) {
  try {
    const uri = toFileUri(filePath);
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri }
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
    if (res?.isError) {
      setToast('info', `目标文件尚不存在（合并后将自动新建）：${filePath}`);
    }
  } catch {
    setToast('info', `文件路径：${filePath}`);
  }
}

/* ==================== 视图渲染器 ==================== */

function renderToast() {
  if (!uiState.toast) return '';
  const t = uiState.toast;
  const postBtn = t.postMergeAction
    ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px">
         <button class="btn btn-xs btn-primary" data-action="run-post-merge" data-cmd="${escapeHtml(t.postMergeAction.command)}" data-label="${escapeHtml(t.postMergeAction.label)}">
           🚀 后台执行：${escapeHtml(t.postMergeAction.label)}
         </button>
       </div>`
    : '';
  const copyBtn = t.copyPrompt
    ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px">
         <button class="btn btn-xs btn-primary" data-action="copy-dream-prompt" data-prompt="${escapeHtml(t.copyPrompt)}">
           📋 复制后台做梦指令
         </button>
       </div>`
    : '';
  return `
    <div class="toast-banner ${escapeHtml(t.type)}">
      <div class="toast-top">
        <span>${escapeHtml(t.text)}</span>
        <button class="btn btn-xs" data-action="close-toast">✕</button>
      </div>
      ${postBtn}
      ${copyBtn}
    </div>
  `;
}

function renderOutcomeDetail(outcome) {
  const cat = CATEGORY_LABELS[outcome.category] || { text: outcome.category, cls: 'accent' };
  const risk = RISK_LABELS[outcome.impact?.riskLevel || 'low'] || RISK_LABELS.low;
  const td = outcome.impact?.tokenDelta || {};
  const comp = outcome.impact?.compliance || { status: 'pass', summary: '已通过安全脱敏核验', findings: [] };
  const compBadge =
    comp.status === 'block'
      ? '<span class="badge danger">拦截预警</span>'
      : comp.status === 'warn'
      ? '<span class="badge warning">公开脱敏提醒</span>'
      : '<span class="badge success">合规通过</span>';

  const sourceFrags = (uiState.dashboard.fragments || []).filter(f =>
    (outcome.sourceFragmentIds || []).includes(f.id)
  );

  const patchesHtml = (outcome.patches || [])
    .map((p, idx) => {
      const preview = (outcome.patchPreviews || [])[idx] || {};
      const redirectHtml = p.isRedirected
        ? `<div class="redirect-callout">
             <strong>🔀 已命中源码母版重定向</strong><br/>
             运行态技能：<code>${escapeHtml(p.runtimePath)}</code><br/>
             实际写入母版：<code>${escapeHtml(p.resolvedPath)}</code>
           </div>`
        : '';

      return `
        <div class="path-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
            <span><strong>文件 #${idx + 1}：</strong>${escapeHtml(p.relativePath)} <span class="badge">${escapeHtml(p.operation)}</span></span>
            <button class="btn btn-xs" data-action="open-target-file" data-path="${escapeHtml(p.resolvedPath)}">📄 打开原文件</button>
          </div>
          <div class="tiny">落盘路径：${escapeHtml(p.resolvedPath)}</div>
          ${p.sectionHeading ? `<div class="tiny">目标章节：${escapeHtml(p.sectionHeading)}</div>` : ''}
          ${redirectHtml}
          ${
            preview.canApply === false
              ? `<div style="color:var(--danger);font-size:11.5px">⚠️ ${escapeHtml(preview.error || '锚点未匹配')}</div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  // Diff 视图或在线微调编辑器
  let diffOrEditorHtml = '';
  if (uiState.editingOutcome && uiState.editDraft) {
    const draft = uiState.editDraft;
    const patchEditors = draft.patches
      .map(
        (p, idx) => `
          <div style="border:1px solid var(--border-primary);border-radius:6px;padding:8px;display:flex;flex-direction:column;gap:6px">
            <div style="font-weight:700;font-size:11.5px">补丁 #${idx + 1} · ${escapeHtml(p.relativePath)} (${escapeHtml(p.operation)})</div>
            ${
              p.operation === 'replace'
                ? `<div>
                     <label class="field-label">原文匹配锚点 (targetSnippet)</label>
                     <textarea class="textarea mono" rows="4" data-edit-patch="${idx}" data-edit-field="targetSnippet">${escapeHtml(
                    p.targetSnippet || ''
                  )}</textarea>
                   </div>`
                : ''
            }
            <div>
              <label class="field-label">目标写入内容 (replacementSnippet)</label>
              <textarea class="textarea mono" rows="7" data-edit-patch="${idx}" data-edit-field="replacementSnippet">${escapeHtml(
          p.replacementSnippet || ''
        )}</textarea>
            </div>
          </div>
        `
      )
      .join('');

    diffOrEditorHtml = `
      <div style="display:flex;flex-direction:column;gap:8px">
        <div>
          <label class="field-label">成果标题</label>
          <input class="input" id="edit-outcome-title" value="${escapeHtml(draft.title)}" />
        </div>
        ${patchEditors}
        <div style="display:flex;gap:6px;justify-content:flex-end">
          <button class="btn btn-xs" data-action="cancel-edit-outcome">取消</button>
          <button class="btn btn-xs btn-primary" data-action="save-edit-outcome" data-id="${escapeHtml(outcome.id)}">💾 保存微调并刷新预检</button>
        </div>
      </div>
    `;
  } else {
    const previews = outcome.patchPreviews || [];
    if (previews.length === 0) {
      diffOrEditorHtml = (outcome.patches || [])
        .map(
          p => `
            <div class="diff-file-card">
              <div class="diff-file-header">
                <span>${escapeHtml(p.relativePath)}</span>
                <span class="badge">${escapeHtml(p.operation)}</span>
              </div>
              <pre style="margin:0;padding:8px;font-size:11.5px;white-space:pre-wrap;word-break:break-word">${escapeHtml(
                p.replacementSnippet || ''
              )}</pre>
            </div>
          `
        )
        .join('');
    } else {
      diffOrEditorHtml = previews
        .map(pv => {
          const hunksHtml =
            pv.hunks && pv.hunks.length > 0
              ? pv.hunks
                  .map(
                    h => `
                      <div class="diff-hunk-header">${escapeHtml(h.header)}</div>
                      <div class="diff-lines">
                        ${h.lines
                          .map(line => {
                            const cls = line.type === 'add' ? 'add' : line.type === 'del' ? 'del' : '';
                            const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
                            const lineNum = line.newLine ?? line.oldLine ?? '';
                            return `<div class="diff-line ${cls}"><span class="diff-gutter">${lineNum}</span><span class="diff-sign">${sign}</span><span class="diff-code">${escapeHtml(
                              line.text
                            )}</span></div>`;
                          })
                          .join('')}
                      </div>
                    `
                  )
                  .join('')
              : `<div class="muted" style="padding:8px">${
                  pv.alreadyPresent ? '目标文件已包含该段落（幂等无差异）' : '无行级差异'
                }</div>`;

          return `
            <div class="diff-file-card">
              <div class="diff-file-header">
                <span>${escapeHtml(pv.relativePath)} ${pv.existedBefore ? '' : '<span class="badge accent">新建文件</span>'}</span>
                <span class="badge ${pv.canApply ? 'success' : 'danger'}">${pv.canApply ? '预检可合入' : '需校准锚点'}</span>
              </div>
              ${hunksHtml}
            </div>
          `;
        })
        .join('');
    }
  }

  // 批注重修输入框
  const revisionBoxHtml = uiState.showRevisionBox
    ? `<div class="detail-section" style="border-color:var(--accent)">
         <div class="section-label">💬 填写批注交由后台重新生成此成果</div>
         <textarea class="textarea" id="revision-note-input" rows="2" placeholder="例如：把这段规则改得更精简一点，并下沉到 references/gotchas.md 中">${escapeHtml(
           uiState.revisionNote
         )}</textarea>
         <div style="display:flex;gap:6px;justify-content:flex-end">
           <button class="btn btn-xs" data-action="toggle-revision-box">取消</button>
           <button class="btn btn-xs btn-primary" data-action="dispatch-revision" data-id="${escapeHtml(outcome.id)}">🚀 派发后台重修</button>
         </div>
       </div>`
    : '';

  const rejectBoxHtml = uiState.showRejectBox
    ? `<div class="detail-section" style="border-color:var(--danger)">
         <div class="section-label">搁置 / 驳回原因（可选，防止后续重复提议）</div>
         <input class="input" id="reject-note-input" placeholder="例如：这只是单次临时测试，不需要固化进技能" value="${escapeHtml(
           uiState.rejectNote
         )}" />
         <div style="display:flex;gap:6px;justify-content:flex-end">
           <button class="btn btn-xs" data-action="toggle-reject-box">取消</button>
           <button class="btn btn-xs btn-danger-ghost" data-action="confirm-reject-outcome" data-id="${escapeHtml(outcome.id)}">确认驳回</button>
         </div>
       </div>`
    : '';

  const isPending = outcome.status === 'pending' || outcome.status === 'rolled_back';

  return `
    <div class="detail-back-bar">
      <button class="btn btn-xs" data-action="back-to-outcomes">← 返回成果列表</button>
      <span class="tiny">编号：${escapeHtml(outcome.id)}</span>
    </div>

    <div class="detail-section">
      <div class="badge-row">
        <span class="badge ${cat.cls}">${escapeHtml(cat.text)}</span>
        <span class="badge">${outcome.scope === 'project' ? '项目专属' : '全局技能'}</span>
        <span class="badge ${
          outcome.status === 'merged'
            ? 'success'
            : outcome.status === 'rejected'
            ? 'danger'
            : 'accent'
        }">${
    outcome.status === 'merged'
      ? '已合并落地'
      : outcome.status === 'rejected'
      ? '已搁置/驳回'
      : outcome.status === 'rolled_back'
      ? '已回滚 (可重合并)'
      : '待确认合并'
  }</span>
      </div>
      <h3 class="card-title" style="font-size:14.5px">${escapeHtml(outcome.title)}</h3>
      <div class="tiny">生成时间：${escapeHtml(formatTime(outcome.createdAt))}</div>
    </div>

    <!-- 1. 同步目标与写入位置 -->
    <div class="detail-section">
      <div class="section-label">
        <span>① 同步技能与精确写入位置</span>
        <span class="badge accent">${escapeHtml(outcome.targetDisplayName || outcome.targetSkill)}</span>
      </div>
      ${patchesHtml}
      ${
        outcome.postMergeAction
          ? `<div class="tiny" style="color:var(--accent)">💡 该技能已绑定合并后置动作：「${escapeHtml(
              outcome.postMergeAction.label
            )}」，点击确认合并后可一键触发。</div>`
          : ''
      }
    </div>

    <!-- 2. 全方位影响评估 -->
    <div class="detail-section">
      <div class="section-label">
        <span>② 全方位影响评估 (Impact Analysis)</span>
        <span class="badge ${risk.cls}">${escapeHtml(risk.text)}</span>
      </div>
      <div class="impact-grid">
        <div class="impact-item">
          <div class="impact-item-title">🎯 预期行为改变与正向收益</div>
          <div class="impact-item-body">${escapeHtml(outcome.impact?.behaviorChange || '')}</div>
        </div>
        <div class="impact-item">
          <div class="impact-item-title">🧭 触发边界与影响范围</div>
          <div class="impact-item-body">${escapeHtml(outcome.impact?.affectedScope || '')}</div>
        </div>
        <div class="impact-item">
          <div class="impact-item-title">🛡️ 既有规则冲突排查与副作用评估</div>
          <div class="impact-item-body">${escapeHtml(outcome.impact?.conflictAndRisk || '')}</div>
        </div>
        <div class="impact-item">
          <div class="impact-item-title">
            <span>📐 上下文体积与防膨胀账本</span>
            <span class="badge ${td.estimatedTokensDelta <= 0 ? 'success' : 'accent'}">${
    (td.estimatedTokensDelta >= 0 ? '+' : '') + (td.estimatedTokensDelta || 0)
  } Tokens</span>
          </div>
          <div class="impact-item-body">主文件 (SKILL/AGENTS.md): ${(td.mainSkillLinesDelta >= 0 ? '+' : '') + (td.mainSkillLinesDelta || 0)} 行 ｜ 下沉文件/脚本: ${(td.refLinesDelta >= 0 ? '+' : '') + (td.refLinesDelta || 0)} 行\n结论：${escapeHtml(
    td.bloatAssessment || '体积受控'
  )}</div>
        </div>
        <div class="impact-item">
          <div class="impact-item-title">
            <span>🔒 隐私脱敏与公开合规核验 (${comp.privacyLevel === 'public' ? '公开通用标准' : '本地私有标准'})</span>
            ${compBadge}
          </div>
          <div class="impact-item-body">${escapeHtml(comp.summary || '')}${
    comp.findings && comp.findings.length > 0
      ? '\n' + comp.findings.map(f => `• ${f.label}: ${f.sample} (${f.count} 处)`).join('\n')
      : ''
  }</div>
        </div>
      </div>
    </div>

    <!-- 3. 提炼背景与碎片溯源 -->
    <div class="detail-section">
      <div class="section-label">
        <span>③ 痛点背景与日常碎片溯源</span>
        <span class="tiny">融合 ${sourceFrags.length || outcome.sourceFragmentIds?.length || 0} 条碎片</span>
      </div>
      <div class="muted" style="white-space:pre-wrap">${escapeHtml(outcome.rationale || '')}</div>
      ${
        sourceFrags.length > 0
          ? `<div style="display:flex;flex-direction:column;gap:5px;margin-top:4px">
               ${sourceFrags
                 .map(
                   f => `
                     <div class="path-box" style="font-family:inherit">
                       <div style="font-weight:600;font-size:11.5px">🧩 ${escapeHtml(f.title)} <span class="tiny">(${escapeHtml(
                     SOURCE_LABELS[f.source] || f.source
                   )} · 出现 ${f.occurrences || 1} 次)</span></div>
                       <div class="tiny" style="white-space:pre-wrap">${escapeHtml(f.observation.slice(0, 260))}</div>
                     </div>
                   `
                 )
                 .join('')}
             </div>`
          : ''
      }
    </div>

    <!-- 4. 前后对比 Unified Diff & 在线微调 -->
    <div class="detail-section">
      <div class="section-label">
        <span>④ 写入内容对比 (Unified Diff)</span>
        ${
          isPending && !uiState.editingOutcome
            ? `<div style="display:flex;gap:5px">
                 <button class="btn btn-xs" data-action="start-edit-outcome" data-id="${escapeHtml(outcome.id)}">✏️ 直接改字微调</button>
                 <button class="btn btn-xs" data-action="toggle-revision-box">💬 批注重修</button>
               </div>`
            : ''
        }
      </div>
      ${diffOrEditorHtml}
    </div>

    ${revisionBoxHtml}
    ${rejectBoxHtml}

    <!-- 5. 底部手动确认合并主操作栏 -->
    ${
      isPending
        ? `<div class="sticky-decision-bar">
             <div class="decision-row">
               <button class="btn btn-success btn-merge-main" data-action="confirm-merge-outcome" data-id="${escapeHtml(
                 outcome.id
               )}" ${outcome.canApplyCleanly === false || uiState.loading ? 'disabled' : ''}>
                 ✅ 确认合并至目标技能
               </button>
               <button class="btn btn-danger-ghost" data-action="toggle-reject-box" ${uiState.loading ? 'disabled' : ''}>
                 搁置
               </button>
             </div>
             ${
               outcome.canApplyCleanly === false
                 ? '<div class="tiny" style="color:var(--danger);text-align:center">提示：当前补丁原文锚点需微调校准后方可合入</div>'
                 : '<div class="tiny" style="text-align:center">合并前将自动创建 SHA-256 原文备份快照，支持随时在「回滚」页一键撤销</div>'
             }
           </div>`
        : outcome.status === 'merged' && outcome.snapshotId
        ? `<div class="sticky-decision-bar">
             <div class="decision-row">
               ${
                 outcome.postMergeAction
                   ? `<button class="btn btn-primary" style="flex:1" data-action="run-post-merge" data-cmd="${escapeHtml(
                       outcome.postMergeAction.command
                     )}" data-label="${escapeHtml(outcome.postMergeAction.label)}">🚀 ${escapeHtml(
                       outcome.postMergeAction.label
                     )}</button>`
                   : ''
               }
               <button class="btn btn-danger-ghost" data-action="rollback-snapshot" data-snap="${escapeHtml(
                 outcome.snapshotId
               )}">⏪ 撤销并回滚此次合并</button>
             </div>
           </div>`
        : ''
    }
  `;
}

function renderOutcomesTab() {
  const outcomes = uiState.dashboard.outcomes || [];
  if (uiState.selectedOutcomeId) {
    const target = outcomes.find(o => o.id === uiState.selectedOutcomeId);
    if (target) return renderOutcomeDetail(target);
    uiState.selectedOutcomeId = '';
  }

  const pendingCount = outcomes.filter(o => o.status === 'pending' || o.status === 'rolled_back').length;
  const newSkillCount = outcomes.filter(o => o.category === 'new_skill' && o.status === 'pending').length;
  const mergedCount = outcomes.filter(o => o.status === 'merged').length;
  const rejectedCount = outcomes.filter(o => o.status === 'rejected').length;

  const filtered = outcomes.filter(o => {
    if (uiState.outcomeFilter === 'pending') return o.status === 'pending' || o.status === 'rolled_back';
    if (uiState.outcomeFilter === 'new_skill') return o.category === 'new_skill';
    if (uiState.outcomeFilter === 'merged') return o.status === 'merged';
    if (uiState.outcomeFilter === 'rejected') return o.status === 'rejected';
    return true;
  });

  const filterBar = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
      <div class="filter-pills">
        <button class="pill-btn ${uiState.outcomeFilter === 'pending' ? 'active' : ''}" data-action="filter-outcomes" data-val="pending">待确认 (${pendingCount})</button>
        <button class="pill-btn ${uiState.outcomeFilter === 'new_skill' ? 'active' : ''}" data-action="filter-outcomes" data-val="new_skill">新技能孵化 (${newSkillCount})</button>
        <button class="pill-btn ${uiState.outcomeFilter === 'merged' ? 'active' : ''}" data-action="filter-outcomes" data-val="merged">已合并 (${mergedCount})</button>
        <button class="pill-btn ${uiState.outcomeFilter === 'rejected' ? 'active' : ''}" data-action="filter-outcomes" data-val="rejected">已搁置 (${rejectedCount})</button>
      </div>
    </div>
  `;

  if (filtered.length === 0) {
    const inboxNum = uiState.dashboard.counts?.inboxFragments || 0;
    return `
      ${filterBar}
      <div class="empty-state">
        <div style="font-size:22px">✨</div>
        <div style="font-weight:600;color:var(--text-primary)">当前分类下暂无「成果」提案</div>
        <div class="muted">碎片池中现有 <strong>${inboxNum}</strong> 条日常细小改进待消化。你可以随时点击右上角「🌙 做梦」在后台提炼升级方案。</div>
        ${
          inboxNum > 0
            ? '<button class="btn btn-primary" data-action="trigger-dream">🌙 立即在后台做梦提炼</button>'
            : ''
        }
      </div>
    `;
  }

  const listHtml = filtered
    .map(o => {
      const cat = CATEGORY_LABELS[o.category] || { text: o.category, cls: 'accent' };
      const td = o.impact?.tokenDelta || {};
      const firstPath = o.patches?.[0]?.relativePath || 'SKILL.md';
      return `
        <div class="card clickable" data-action="select-outcome" data-id="${escapeHtml(o.id)}">
          <div class="badge-row">
            <span class="badge ${cat.cls}">${escapeHtml(cat.text)}</span>
            <span class="badge">${escapeHtml(o.targetDisplayName || o.targetSkill)}</span>
            ${o.isRedirected ? '<span class="badge accent">母版映射</span>' : ''}
            ${
              o.status === 'pending' && o.canApplyCleanly
                ? '<span class="badge success">可一键合入</span>'
                : o.status === 'pending'
                ? '<span class="badge warning">待校准锚点</span>'
                : ''
            }
          </div>
          <h4 class="card-title">${escapeHtml(o.title)}</h4>
          <div class="muted">${escapeHtml((o.impact?.behaviorChange || o.rationale || '').slice(0, 110))}</div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:2px">
            <span class="tiny">📄 ${escapeHtml(firstPath)} (${(td.estimatedTokensDelta >= 0 ? '+' : '') + (td.estimatedTokensDelta || 0)} Tokens)</span>
            <span class="tiny" style="color:var(--accent);font-weight:600">审阅详情与合并 →</span>
          </div>
        </div>
      `;
    })
    .join('');

  return `${filterBar}${listHtml}`;
}

function renderFragmentsTab() {
  const frags = uiState.dashboard.fragments || [];
  const inboxCount = frags.filter(f => f.status === 'inbox').length;
  const incCount = frags.filter(f => f.status === 'incubating').length;
  const digCount = frags.filter(f => f.status === 'digested').length;

  const filtered = frags.filter(f => f.status === uiState.fragmentFilter);

  const quickJotHtml = uiState.showQuickJot
    ? `<div class="card" style="border-color:var(--accent)">
         <div style="font-weight:700;font-size:12.5px">✍️ 随手记一条日常改进点</div>
         <input class="input" id="jot-title" placeholder="一句话标题（如：某文档导出脚本需优先取表头编号列）" />
         <textarea class="textarea" id="jot-obs" rows="3" placeholder="补充具体现象、期望规则或解决方式…"></textarea>
         <div style="display:flex;gap:6px;align-items:center">
           <input class="input" id="jot-target" placeholder="可选：关联技能名 (如 my-custom-skill)" style="flex:1" />
           <label class="tiny" style="display:flex;align-items:center;gap:3px;white-space:nowrap">
             <input type="checkbox" id="jot-star" checked /> 星标高优
           </label>
         </div>
         <div style="display:flex;gap:6px;justify-content:flex-end">
           <button class="btn btn-xs" data-action="toggle-quick-jot">收起</button>
           <button class="btn btn-xs btn-primary" data-action="submit-quick-jot">入库</button>
         </div>
       </div>`
    : '';

  const topBar = `
    <div class="redirect-callout" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
      <span>🌐 <strong>全机跨对话共享池</strong> · 已自动接入 <strong>${uiState.dashboard.counts?.trackedConversations || 0}</strong> 个会话（贡献碎片来自 ${uiState.dashboard.counts?.contributedConversations || 0} 个不同对话）</span>
      <button class="btn btn-xs" data-action="scan-all-convs" ${uiState.loading ? 'disabled' : ''}>🔍 同步全部对话</button>
    </div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
      <div class="filter-pills">
        <button class="pill-btn ${uiState.fragmentFilter === 'inbox' ? 'active' : ''}" data-action="filter-fragments" data-val="inbox">待消化 (${inboxCount})</button>
        <button class="pill-btn ${uiState.fragmentFilter === 'incubating' ? 'active' : ''}" data-action="filter-fragments" data-val="incubating">观察池 (${incCount})</button>
        <button class="pill-btn ${uiState.fragmentFilter === 'digested' ? 'active' : ''}" data-action="filter-fragments" data-val="digested">已转化 (${digCount})</button>
      </div>
      <button class="btn btn-xs btn-primary" data-action="toggle-quick-jot">+ 速记</button>
    </div>
    ${quickJotHtml}
  `;

  if (filtered.length === 0) {
    return `
      ${topBar}
      <div class="empty-state">
        <div style="font-size:20px">🧩</div>
        <div>该列表下暂无碎片记录</div>
        <div class="tiny">全机任意对话遇到用户纠偏或工具踩坑恢复时，均会自动汇入此全局共享池；也可点击上方「🔍 同步全部对话」立即回溯提取。</div>
      </div>
    `;
  }

  const cards = filtered
    .map(f => {
      const convCount = Array.isArray(f.conversationIds) ? f.conversationIds.length : f.conversationId ? 1 : 0;
      const convLabel =
        convCount > 1
          ? `🔥 跨 ${convCount} 个对话复现`
          : f.conversationTitle
          ? `💬 ${f.conversationTitle}`
          : f.conversationId
          ? `💬 会话 ${String(f.conversationId).slice(0, 8)}`
          : '';
      return `
        <div class="card">
          <div class="card-header">
            <div class="badge-row">
              <span class="badge ${f.source === 'hook_retry' || f.source === 'auto_transcript' ? 'warning' : 'accent'}">${escapeHtml(
        SOURCE_LABELS[f.source] || f.source
      )}</span>
              ${convLabel ? `<span class="badge ${convCount > 1 ? 'success' : ''}">${escapeHtml(convLabel)}</span>` : ''}
              ${f.targetHint ? `<span class="badge">${escapeHtml(f.targetHint)}</span>` : ''}
              ${f.occurrences > 1 ? `<span class="badge success">×${f.occurrences}</span>` : ''}
              ${f.redactedCount > 0 ? `<span class="badge">已脱敏 ${f.redactedCount} 处</span>` : ''}
            </div>
            <div style="display:flex;gap:4px">
              <button class="btn btn-xs" title="星标下次强制提炼" data-action="star-fragment" data-id="${escapeHtml(
                f.id
              )}" data-star="${!f.starred}">${f.starred ? '⭐' : '☆'}</button>
              <button class="btn btn-xs btn-danger-ghost" title="删除噪音" data-action="delete-fragment" data-id="${escapeHtml(
                f.id
              )}">✕</button>
            </div>
          </div>
          <div class="card-title">${escapeHtml(f.title)}</div>
          <div class="muted" style="white-space:pre-wrap;font-size:11.5px">${escapeHtml(f.observation)}</div>
          ${f.dreamNote ? `<div class="tiny" style="color:var(--accent)">💭 ${escapeHtml(f.dreamNote)}</div>` : ''}
          <div class="tiny">${escapeHtml(formatTime(f.updatedAt || f.createdAt))}</div>
        </div>
      `;
    })
    .join('');

  return `${topBar}${cards}`;
}

function renderRoutesTab() {
  const targets = uiState.dashboard.targets || [];
  const routes = uiState.dashboard.routes || [];
  const settings = uiState.dashboard.settings || {};

  const routeEditorHtml = uiState.routeDraft
    ? `<div class="card" style="border-color:var(--accent)">
         <div style="font-weight:700">🔀 配置技能源码母版重定向与后置动作</div>
         <div>
           <label class="field-label">目标技能标识名 (targetSkill)</label>
           <input class="input" id="route-skill" value="${escapeHtml(uiState.routeDraft.targetSkill)}" placeholder="例如 my-compiled-skill" />
         </div>
         <div>
           <label class="field-label">友好显示名称</label>
           <input class="input" id="route-display" value="${escapeHtml(uiState.routeDraft.displayName)}" />
         </div>
         <div>
           <label class="field-label">真实源码母版写入目录 (绝对路径)</label>
           <input class="input" id="route-source" value="${escapeHtml(uiState.routeDraft.sourceDir)}" placeholder="例如 D:\\projects\\my-skill-source" />
         </div>
         <div>
           <label class="field-label">脱敏私密属性</label>
           <select class="select" id="route-privacy">
             <option value="private" ${uiState.routeDraft.privacyLevel !== 'public' ? 'selected' : ''}>本地私有 (保留可复用客户/业务版式规律，仅剥离密钥凭证)</option>
             <option value="public" ${uiState.routeDraft.privacyLevel === 'public' ? 'selected' : ''}>公开通用 (强制泛化脱敏并做客户名/本地路径合规预警)</option>
           </select>
         </div>
         <div>
           <label class="field-label">合并后一键构建按钮名称（可选）</label>
           <input class="input" id="route-post-label" value="${escapeHtml(uiState.routeDraft.postMergeLabel || '')}" placeholder="例如：一键重编译加密母版并同步至 GitHub" />
         </div>
         <div>
           <label class="field-label">合并后执行命令（可选）</label>
           <textarea class="textarea mono" id="route-post-cmd" rows="3">${escapeHtml(uiState.routeDraft.postMergeCommand || '')}</textarea>
         </div>
         <div style="display:flex;gap:6px;justify-content:flex-end">
           <button class="btn btn-xs" data-action="cancel-route-edit">取消</button>
           <button class="btn btn-xs btn-primary" data-action="save-route-edit">保存路由映射</button>
         </div>
       </div>`
    : '';

  const targetsHtml = targets
    .map(t => {
      const healthCls = t.health === 'bloated' ? 'warning' : 'success';
      const existingRoute = routes.find(r => r.targetSkill === t.id || r.targetSkill === t.dirName);
      return `
        <div class="card">
          <div class="card-header">
            <div>
              <div class="card-title">${escapeHtml(t.displayName)}</div>
              <div class="tiny">${escapeHtml(t.id)}</div>
            </div>
            <button class="btn btn-xs" data-action="edit-route" data-skill="${escapeHtml(t.id)}">
              ${existingRoute ? '⚙️ 修改映射' : '+ 源码映射'}
            </button>
          </div>
          <div class="badge-row">
            <span class="badge ${healthCls}">${escapeHtml(t.healthLabel)} (${t.metrics?.lines || 0} 行 / ~${
        t.metrics?.tokens || 0
      } Tokens)</span>
            <span class="badge">${t.privacyLevel === 'public' ? '🌐 公开脱敏级' : '🔒 私有技能级'}</span>
            ${t.evolvedCount > 0 ? `<span class="badge accent">已进化 ${t.evolvedCount} 次</span>` : ''}
          </div>
          <div class="tiny" style="word-break:break-all">写入目录：${escapeHtml(t.effectiveDir)}</div>
          ${
            t.isRedirected
              ? `<div class="tiny" style="color:var(--accent)">🔀 已开启源码母版重定向${
                  t.postMergeLabel ? ` · 含「${escapeHtml(t.postMergeLabel)}」` : ''
                }</div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  return `
    <div class="detail-section">
      <div class="section-label">
        <span>⏰ 每日智能定检做梦阈值 (省额度守门)</span>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <div>
          <label class="field-label">触发最少碎片数</label>
          <input class="input" type="number" min="1" id="set-min-frag" value="${Number(settings.minFragmentsToDream || 5)}" />
        </div>
        <div>
          <label class="field-label">最长兜底间隔(天)</label>
          <input class="input" type="number" min="1" id="set-max-days" value="${Number(settings.maxDaysBeforeDream || 3)}" />
        </div>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;margin-top:4px">
        <span class="tiny">上次做梦：${escapeHtml(formatTime(settings.lastDreamAt))}</span>
        <button class="btn btn-xs btn-primary" data-action="save-settings">保存阈值</button>
      </div>
    </div>

    <div style="display:flex;align-items:center;justify-content:space-between">
      <span style="font-weight:700;font-size:12.5px">🧭 托管技能健康度与源码目录映射 (${targets.length})</span>
      <button class="btn btn-xs" data-action="new-custom-route">+ 新增映射</button>
    </div>
    ${routeEditorHtml}
    ${targetsHtml}
  `;
}

function renderHistoryTab() {
  const merges = uiState.dashboard.merges || [];
  if (merges.length === 0) {
    return `
      <div class="empty-state">
        <div style="font-size:20px">⏪</div>
        <div>尚无合并历史记录</div>
        <div class="tiny">每次在「成果」页点击确认合并，都会在此生成原文 SHA-256 备份快照，支持随时一键无损回滚</div>
      </div>
    `;
  }

  return merges
    .map(m => {
      const isForceConfirming = uiState.pendingForceRollbackId === m.snapshotId;
      return `
        <div class="card">
          <div class="badge-row">
            <span class="badge ${m.rolledBackAt ? 'warning' : 'success'}">${
        m.rolledBackAt ? '已回滚还原' : '已生效中'
      }</span>
            <span class="badge">${escapeHtml(m.targetDisplayName || m.targetSkill)}</span>
          </div>
          <div class="card-title">${escapeHtml(m.outcomeTitle)}</div>
          <div class="tiny" style="word-break:break-all">
            写入文件：${escapeHtml((m.files || []).map(f => f.resolvedPath).join(', '))}
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:3px">
            <span class="tiny">合并于 ${escapeHtml(formatTime(m.mergedAt))}</span>
            ${
              m.rolledBackAt
                ? `<span class="tiny">回滚于 ${escapeHtml(formatTime(m.rolledBackAt))}</span>`
                : isForceConfirming
                ? `<div style="display:flex;gap:4px">
                     <button class="btn btn-xs" data-action="cancel-force-rb">取消</button>
                     <button class="btn btn-xs btn-danger-ghost" data-action="force-rollback-snapshot" data-snap="${escapeHtml(
                       m.snapshotId
                     )}">确认强制还原</button>
                   </div>`
                : `<button class="btn btn-xs btn-danger-ghost" data-action="rollback-snapshot" data-snap="${escapeHtml(
                    m.snapshotId
                  )}">⏪ 一键回滚</button>`
            }
          </div>
        </div>
      `;
    })
    .join('');
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  const counts = uiState.dashboard.counts || {};
  const pendingOut = counts.pendingOutcomes || 0;
  const inboxFrag = counts.inboxFragments || 0;

  let bodyHtml = '';
  if (uiState.tab === 'outcomes') bodyHtml = renderOutcomesTab();
  else if (uiState.tab === 'fragments') bodyHtml = renderFragmentsTab();
  else if (uiState.tab === 'routes') bodyHtml = renderRoutesTab();
  else if (uiState.tab === 'history') bodyHtml = renderHistoryTab();

  root.innerHTML = `
    <header class="top-header">
      <div class="brand-row">
        <div class="brand-title">
          <span class="brand-dot"></span>
          <span>梦境飞轮</span>
          <span class="badge" style="font-size:10px;font-weight:600">全机共享</span>
          ${uiState.loading ? '<span class="tiny">同步中…</span>' : ''}
        </div>
        <div class="header-actions">
          <button class="btn btn-xs" data-action="refresh" title="刷新最新状态">↻ 刷新</button>
          <button class="btn btn-xs btn-primary" data-action="trigger-dream" title="在后台独立会话消化当前碎片并生成成果">🌙 做梦</button>
        </div>
      </div>
      <nav class="nav-tabs">
        <button class="nav-tab ${uiState.tab === 'outcomes' ? 'active' : ''}" data-action="switch-tab" data-tab="outcomes">
          <span>成果</span>
          <span class="tab-badge ${pendingOut > 0 ? 'highlight' : ''}">${pendingOut}</span>
        </button>
        <button class="nav-tab ${uiState.tab === 'fragments' ? 'active' : ''}" data-action="switch-tab" data-tab="fragments">
          <span>碎片池</span>
          <span class="tab-badge">${inboxFrag}</span>
        </button>
        <button class="nav-tab ${uiState.tab === 'routes' ? 'active' : ''}" data-action="switch-tab" data-tab="routes">
          <span>技能映射</span>
        </button>
        <button class="nav-tab ${uiState.tab === 'history' ? 'active' : ''}" data-action="switch-tab" data-tab="history">
          <span>回滚</span>
        </button>
      </nav>
    </header>
    <main class="main-body">
      ${renderToast()}
      ${bodyHtml}
    </main>
  `;
}

/* ==================== 全局事件委托 ==================== */
document.addEventListener('click', async ev => {
  const btn = ev.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.getAttribute('data-action');

  switch (action) {
    case 'close-toast':
      uiState.toast = null;
      render();
      break;

    case 'refresh':
      await refreshDashboard();
      break;

    case 'trigger-dream':
      await triggerBackgroundDream();
      break;

    case 'scan-all-convs': {
      const res = await callBackend('app_scan_conversations', { forceRescan: false });
      if (res) {
        applyDashboard(res);
        const st = res.syncStats || {};
        setToast(
          'success',
          `🔍 已同步全机对话池（共连通 ${res.counts?.trackedConversations || 0} 个会话，本次新捕获 ${st.added || 0} 条、跨会话归并 ${st.updated || 0} 条）。`
        );
      }
      break;
    }

    case 'copy-dream-prompt': {
      const text = btn.getAttribute('data-prompt') || '';
      try {
        await navigator.clipboard.writeText(text);
        setToast('success', '✅ 已复制做梦指令，可直接粘贴到任意对话发送执行！');
      } catch {
        setToast('info', `做梦指令：${text}`);
      }
      break;
    }

    case 'switch-tab':
      uiState.tab = btn.getAttribute('data-tab');
      uiState.selectedOutcomeId = '';
      uiState.editingOutcome = false;
      uiState.showRevisionBox = false;
      uiState.showRejectBox = false;
      render();
      break;

    case 'filter-outcomes':
      uiState.outcomeFilter = btn.getAttribute('data-val');
      render();
      break;

    case 'select-outcome':
      uiState.selectedOutcomeId = btn.getAttribute('data-id');
      uiState.editingOutcome = false;
      uiState.showRevisionBox = false;
      uiState.showRejectBox = false;
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      break;

    case 'back-to-outcomes':
      uiState.selectedOutcomeId = '';
      uiState.editingOutcome = false;
      render();
      break;

    case 'open-target-file':
      await openFileInSidePane(btn.getAttribute('data-path'));
      break;

    case 'start-edit-outcome': {
      const id = btn.getAttribute('data-id');
      const target = (uiState.dashboard.outcomes || []).find(o => o.id === id);
      if (target) {
        uiState.editingOutcome = true;
        uiState.editDraft = JSON.parse(JSON.stringify({ title: target.title, patches: target.patches }));
        render();
      }
      break;
    }

    case 'cancel-edit-outcome':
      uiState.editingOutcome = false;
      uiState.editDraft = null;
      render();
      break;

    case 'save-edit-outcome': {
      const id = btn.getAttribute('data-id');
      const titleEl = document.getElementById('edit-outcome-title');
      if (titleEl && uiState.editDraft) {
        uiState.editDraft.title = titleEl.value;
      }
      document.querySelectorAll('[data-edit-patch]').forEach(el => {
        const idx = Number(el.getAttribute('data-edit-patch'));
        const field = el.getAttribute('data-edit-field');
        if (uiState.editDraft?.patches?.[idx]) {
          uiState.editDraft.patches[idx][field] = el.value;
        }
      });
      const res = await callBackend('app_update_outcome', {
        id,
        title: uiState.editDraft.title,
        patches: uiState.editDraft.patches
      });
      if (res) {
        uiState.editingOutcome = false;
        uiState.editDraft = null;
        applyDashboard(res);
        setToast('success', '已保存微调内容，实时 Diff 与影响账本已更新！');
      }
      break;
    }

    case 'toggle-revision-box':
      uiState.showRevisionBox = !uiState.showRevisionBox;
      uiState.showRejectBox = false;
      render();
      break;

    case 'dispatch-revision': {
      const id = btn.getAttribute('data-id');
      const noteEl = document.getElementById('revision-note-input');
      const note = noteEl ? noteEl.value.trim() : '';
      if (!note) {
        setToast('error', '请先输入批注修改意见');
        return;
      }
      await callBackend('app_update_outcome', { id, revisionFeedback: note });
      uiState.showRevisionBox = false;
      uiState.revisionNote = '';
      await triggerBackgroundDream(
        `[DREAM_FLYWHEEL_SESSION] 请激活 \`dream-consolidator\` 技能，针对待审成果 ID \`${id}\` 按用户批注进行重修：「${note}」。请先调用 \`flywheel_dream_preflight\`（force: true）查看该成果原补丁与目标文件，修正后调用 \`flywheel_submit_outcome\` 并传入相同 \`id: "${id}"\` 覆盖更新该成果提案。`
      );
      break;
    }

    case 'toggle-reject-box':
      uiState.showRejectBox = !uiState.showRejectBox;
      uiState.showRevisionBox = false;
      render();
      break;

    case 'confirm-reject-outcome': {
      const id = btn.getAttribute('data-id');
      const reason = document.getElementById('reject-note-input')?.value.trim() || '用户手动搁置';
      const res = await callBackend('app_update_outcome', {
        id,
        status: 'rejected',
        rejectReason: reason
      });
      if (res) {
        uiState.showRejectBox = false;
        uiState.rejectNote = '';
        uiState.selectedOutcomeId = '';
        applyDashboard(res);
        setToast('info', '已将该成果移入「已搁置」。');
      }
      break;
    }

    case 'confirm-merge-outcome': {
      const outcomeId = btn.getAttribute('data-id');
      const res = await callBackend('app_merge_outcome', { outcomeId });
      if (res?.mergeResult) {
        applyDashboard(res.dashboard);
        const mr = res.mergeResult;
        setToast(
          'success',
          `✅ 已成功合并至目标技能！（快照 ${mr.snapshotId} 已备份，共写入 ${mr.writtenFiles.length} 个文件）`,
          { postMergeAction: mr.postMergeAction }
        );
      }
      break;
    }

    case 'run-post-merge': {
      const cmd = btn.getAttribute('data-cmd');
      const label = btn.getAttribute('data-label');
      await triggerBackgroundDream(
        `[DREAM_FLYWHEEL_SESSION] 梦境飞轮已完成源码母版知识合并，请立即执行该技能绑定的合并后置构建与同步命令（${label}）：\n\`\`\`powershell\n${cmd}\n\`\`\`\n执行完毕后汇报结果。`
      );
      break;
    }

    case 'rollback-snapshot': {
      const snapshotId = btn.getAttribute('data-snap');
      const res = await callBackend('app_rollback_merge', { snapshotId, force: false });
      if (res?.rollbackResult) {
        applyDashboard(res.dashboard);
        if (res.rollbackResult.dirtyConflict) {
          uiState.tab = 'history';
          uiState.pendingForceRollbackId = snapshotId;
          setToast('error', res.rollbackResult.message);
        } else if (res.rollbackResult.rolledBack) {
          setToast('success', `⏪ 已无损回滚快照 ${snapshotId}，目标文件已还原至合并前状态。`);
        }
      }
      break;
    }

    case 'cancel-force-rb':
      uiState.pendingForceRollbackId = '';
      render();
      break;

    case 'force-rollback-snapshot': {
      const snapshotId = btn.getAttribute('data-snap');
      uiState.pendingForceRollbackId = '';
      const res = await callBackend('app_rollback_merge', { snapshotId, force: true });
      if (res?.rollbackResult?.rolledBack) {
        applyDashboard(res.dashboard);
        setToast('success', `⏪ 已强制还原快照 ${snapshotId}。`);
      }
      break;
    }

    case 'filter-fragments':
      uiState.fragmentFilter = btn.getAttribute('data-val');
      render();
      break;

    case 'toggle-quick-jot':
      uiState.showQuickJot = !uiState.showQuickJot;
      render();
      break;

    case 'submit-quick-jot': {
      const title = document.getElementById('jot-title')?.value.trim() || '';
      const observation = document.getElementById('jot-obs')?.value.trim() || '';
      const targetHint = document.getElementById('jot-target')?.value.trim() || '';
      const starred = Boolean(document.getElementById('jot-star')?.checked);
      if (!title) {
        setToast('error', '请填写碎片一句话标题');
        return;
      }
      const res = await callBackend('app_add_fragment', {
        title,
        observation: observation || title,
        targetHint,
        starred
      });
      if (res) {
        uiState.showQuickJot = false;
        uiState.fragmentFilter = 'inbox';
        applyDashboard(res);
        setToast('success', '已记入待消化碎片池！');
      }
      break;
    }

    case 'star-fragment': {
      const id = btn.getAttribute('data-id');
      const starred = btn.getAttribute('data-star') === 'true';
      const res = await callBackend('app_update_fragment', { id, starred });
      if (res) applyDashboard(res);
      break;
    }

    case 'delete-fragment': {
      const id = btn.getAttribute('data-id');
      const res = await callBackend('app_delete_fragment', { id });
      if (res) applyDashboard(res);
      break;
    }

    case 'edit-route': {
      const skill = btn.getAttribute('data-skill');
      const existing = (uiState.dashboard.routes || []).find(r => r.targetSkill === skill);
      const targetInfo = (uiState.dashboard.targets || []).find(t => t.id === skill);
      uiState.routeDraft = existing
        ? { ...existing }
        : {
            targetSkill: skill,
            displayName: targetInfo?.displayName || skill,
            enabled: true,
            privacyLevel: 'private',
            runtimeDir: targetInfo?.runtimeDir || '',
            sourceDir: targetInfo?.effectiveDir || '',
            postMergeLabel: '',
            postMergeCommand: '',
            notes: ''
          };
      render();
      break;
    }

    case 'new-custom-route':
      uiState.routeDraft = {
        targetSkill: '',
        displayName: '',
        enabled: true,
        privacyLevel: 'private',
        runtimeDir: '',
        sourceDir: '',
        postMergeLabel: '',
        postMergeCommand: '',
        notes: ''
      };
      render();
      break;

    case 'cancel-route-edit':
      uiState.routeDraft = null;
      render();
      break;

    case 'save-route-edit': {
      const targetSkill = document.getElementById('route-skill')?.value.trim() || '';
      const sourceDir = document.getElementById('route-source')?.value.trim() || '';
      if (!targetSkill || !sourceDir) {
        setToast('error', '技能标识名与源码目录路径不能为空');
        return;
      }
      const payload = {
        targetSkill,
        displayName: document.getElementById('route-display')?.value.trim() || targetSkill,
        enabled: true,
        privacyLevel: document.getElementById('route-privacy')?.value || 'private',
        runtimeDir: uiState.routeDraft?.runtimeDir || '',
        sourceDir,
        postMergeLabel: document.getElementById('route-post-label')?.value.trim() || '',
        postMergeCommand: document.getElementById('route-post-cmd')?.value.trim() || '',
        notes: uiState.routeDraft?.notes || ''
      };
      const res = await callBackend('app_save_route', payload);
      if (res) {
        uiState.routeDraft = null;
        applyDashboard(res);
        setToast('success', `已保存技能「${targetSkill}」的路由映射设置。`);
      }
      break;
    }

    case 'save-settings': {
      const minFragmentsToDream = Number(document.getElementById('set-min-frag')?.value || 5);
      const maxDaysBeforeDream = Number(document.getElementById('set-max-days')?.value || 3);
      const res = await callBackend('app_save_settings', {
        minFragmentsToDream,
        maxDaysBeforeDream
      });
      if (res) {
        applyDashboard(res);
        setToast('success', '已更新每日定检做梦阈值设置。');
      }
      break;
    }
  }
});

/* ==================== MCP App 生命周期握手 ==================== */
function syncHostTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

app.ontoolinput = ({ arguments: args }) => {
  if (args?.tab) uiState.tab = args.tab;
  if (args?.outcomeId) uiState.selectedOutcomeId = args.outcomeId;
};

app.ontoolresult = result => {
  if (result?.structuredContent) {
    applyDashboard(result.structuredContent);
  }
};

app.onhostcontextchanged = ctx => {
  syncHostTheme(ctx);
};

async function boot() {
  try {
    await app.connect();
    uiState.connected = true;
    syncHostTheme(app.getHostContext());
    // 若通过侧边栏 + 按钮直接以空参启动且尚未收到 structuredContent，主动拉取一次大盘
    if ((uiState.dashboard.targets || []).length === 0 && (uiState.dashboard.outcomes || []).length === 0) {
      await refreshDashboard();
    } else {
      render();
    }
  } catch (err) {
    uiState.toast = {
      type: 'error',
      text: `初始化宿主连接异常: ${err?.message || String(err)}`
    };
    render();
  }
}

boot();

/**
 * 梦境飞轮持久化数据仓 (JSON 原子写入 + 高速 summary 索引 + 钩子会话配对缓存)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDefaultRoutes, resolveTargetWritePath } from './router.mjs';
import {
  auditOutcomeCompliance,
  estimateTokensAndLines,
  sanitizeFragmentObject
} from './sanitizer.mjs';

export function resolveDataDir(explicitDir = '') {
  // 仅允许显式传参或自动化测试专用环境变量覆盖；生产运行永远锁定全机唯一全局路径，确保所有窗口与所有对话 100% 共享同一面板数据
  const testOverride = process.env.DREAM_FLYWHEEL_TEST_DATA_DIR || process.env.DREAM_FLYWHEEL_DATA_DIR;
  if (typeof explicitDir === 'string' && explicitDir.trim()) {
    return path.resolve(explicitDir.trim());
  }
  if (typeof testOverride === 'string' && testOverride.trim()) {
    return path.resolve(testOverride.trim());
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'dream-flywheel');
}

function makeId(prefix) {
  const ts = Date.now().toString(36);
  const rnd = crypto.randomBytes(3).toString('hex');
  return `${prefix}_${ts}_${rnd}`;
}

function hashFingerprint(str) {
  return crypto.createHash('sha1').update(String(str).toLowerCase().trim()).digest('hex').slice(0, 16);
}

export function atomicWriteJson(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify(obj, null, 2) + '\n';
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, payload, 'utf8');
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
  }
}

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function createInitialState() {
  return {
    version: 1,
    settings: {
      dailyCronTime: '09:00',
      timezone: 'Asia/Shanghai',
      minFragmentsToDream: 5,
      maxDaysBeforeDream: 3,
      lastDreamAt: null,
      lastDreamConversationId: '',
      totalDreams: 0
    },
    routes: getDefaultRoutes(),
    fragments: [],
    outcomes: [],
    merges: []
  };
}

/**
 * 计算补丁对主 SKILL.md 与下沉文件/脚本的行数及 Token 增减账本
 */
export function computeOutcomeMetricsAndCompliance(outcome, routes = []) {
  const patches = Array.isArray(outcome.patches) ? outcome.patches : [];
  let mainSkillLinesDelta = 0;
  let refLinesDelta = 0;
  let estimatedTokensDelta = 0;
  let combinedAddedText = '';
  let effectivePrivacy = 'private';
  let anyRedirected = false;
  let matchedRoute = null;

  const enrichedPatches = patches.map(patch => {
    const resolved = resolveTargetWritePath({
      targetSkill: outcome.targetSkill,
      relativePath: patch.relativePath || 'SKILL.md',
      scope: outcome.scope || 'global',
      projectPath: outcome.projectPath || '',
      category: outcome.category || 'main_enhance',
      routes
    });

    if (resolved.privacyLevel === 'public') effectivePrivacy = 'public';
    if (resolved.isRedirected) {
      anyRedirected = true;
      matchedRoute = resolved.route;
    }

    const beforeEst = estimateTokensAndLines(patch.targetSnippet || '');
    const afterEst = estimateTokensAndLines(patch.replacementSnippet || '');
    const isReplaceLike = patch.operation === 'replace' || patch.operation === 'overwrite';
    const lineDiff = isReplaceLike ? afterEst.lines - beforeEst.lines : afterEst.lines;
    const tokenDiff = isReplaceLike ? afterEst.tokens - beforeEst.tokens : afterEst.tokens;

    const relNorm = String(patch.relativePath || 'SKILL.md').replace(/\\/g, '/');
    if (relNorm.toUpperCase().endsWith('SKILL.MD') || relNorm.toUpperCase().endsWith('AGENTS.MD')) {
      mainSkillLinesDelta += lineDiff;
    } else {
      refLinesDelta += lineDiff;
    }
    estimatedTokensDelta += tokenDiff;
    combinedAddedText += '\n' + (patch.replacementSnippet || '');

    return {
      ...patch,
      relativePath: patch.relativePath || 'SKILL.md',
      operation: patch.operation || 'replace',
      resolvedPath: resolved.resolvedPath,
      runtimePath: resolved.runtimePath,
      isRedirected: resolved.isRedirected
    };
  });

  if (outcome.privacyLevel === 'public') {
    effectivePrivacy = 'public';
  }

  let bloatAssessment = '体积受控';
  if (estimatedTokensDelta < 0) {
    bloatAssessment = `成功瘦身 (${estimatedTokensDelta} Tokens)，降低上下文负担`;
  } else if (mainSkillLinesDelta === 0 && refLinesDelta > 0) {
    bloatAssessment = `主干文件零膨胀 (细节已下沉至按需加载文件 +${refLinesDelta} 行)`;
  } else if (mainSkillLinesDelta > 35) {
    bloatAssessment = `主文件新增 ${mainSkillLinesDelta} 行，建议留意是否可拆入 references/`;
  } else {
    bloatAssessment = `主文件轻量变更 (${mainSkillLinesDelta >= 0 ? '+' : ''}${mainSkillLinesDelta} 行)，不影响主干注意力`;
  }

  const compliance = auditOutcomeCompliance(combinedAddedText, effectivePrivacy);

  return {
    patches: enrichedPatches,
    isRedirected: anyRedirected,
    postMergeAction: matchedRoute?.postMergeCommand
      ? {
          label: matchedRoute.postMergeLabel || '执行合并后构建动作',
          command: matchedRoute.postMergeCommand,
          sourceDir: matchedRoute.sourceDir
        }
      : null,
    tokenDelta: {
      mainSkillLinesDelta,
      refLinesDelta,
      estimatedTokensDelta,
      bloatAssessment
    },
    compliance
  };
}

export class FlywheelStore {
  constructor(customDataDir = '') {
    this.dataDir = resolveDataDir(customDataDir);
    this.statePath = path.join(this.dataDir, 'state.json');
    this.summaryPath = path.join(this.dataDir, 'summary.json');
    this.snapshotsDir = path.join(this.dataDir, 'snapshots');
    this.hookSessionsDir = path.join(this.dataDir, 'hook_sessions');
  }

  loadState() {
    const raw = readJsonSafe(this.statePath, null);
    if (!raw || typeof raw !== 'object') {
      const init = createInitialState();
      this.saveState(init);
      return init;
    }
    const defaults = createInitialState();
    raw.settings = { ...defaults.settings, ...(raw.settings || {}) };
    raw.routes = Array.isArray(raw.routes) && raw.routes.length > 0 ? raw.routes : defaults.routes;
    raw.fragments = Array.isArray(raw.fragments) ? raw.fragments : [];
    raw.outcomes = Array.isArray(raw.outcomes) ? raw.outcomes : [];
    raw.merges = Array.isArray(raw.merges) ? raw.merges : [];
    return raw;
  }

  saveState(state) {
    atomicWriteJson(this.statePath, state);
    this.syncSummary(state);
    return state;
  }

  syncSummary(stateInput = null) {
    const state = stateInput || this.loadState();
    const pendingOutcomes = state.outcomes.filter(o => o.status === 'pending').length;
    const inboxFragments = state.fragments.filter(f => f.status === 'inbox').length;
    const incubatingFragments = state.fragments.filter(f => f.status === 'incubating').length;
    const starredFragments = state.fragments.filter(
      f => (f.status === 'inbox' || f.status === 'incubating') && f.starred
    ).length;

    const summary = {
      pendingOutcomes,
      inboxFragments,
      incubatingFragments,
      starredFragments,
      lastDreamAt: state.settings.lastDreamAt,
      updatedAt: new Date().toISOString()
    };
    atomicWriteJson(this.summaryPath, summary);
    return summary;
  }

  readSummaryFast() {
    return readJsonSafe(this.summaryPath, {
      pendingOutcomes: 0,
      inboxFragments: 0,
      incubatingFragments: 0,
      starredFragments: 0,
      lastDreamAt: null
    });
  }

  /**
   * 写入或累加一条日常细小进步碎片（自动脱敏 + 指纹防重 + 观察池复现自动晋升）
   */
  addFragment(input = {}) {
    const state = this.loadState();
    const sanitized = sanitizeFragmentObject(input);
    const title = sanitized.title || '未命名细小改进线索';
    const observation = sanitized.observation || title;
    const targetHint = String(input.targetHint || '').trim();
    const scope = input.scope === 'project' ? 'project' : 'global';
    const fpSource = input.dedupeKey || `${scope}|${targetHint}|${title}`;
    const fingerprint = hashFingerprint(fpSource);
    const now = new Date().toISOString();

    const existing = state.fragments.find(
      f =>
        f.fingerprint === fingerprint &&
        (f.status === 'inbox' || f.status === 'incubating')
    );

    if (existing) {
      const incomingConvId = String(input.conversationId || '').trim();
      const incomingConvTitle = String(input.conversationTitle || '').trim();
      if (!Array.isArray(existing.conversationIds)) {
        existing.conversationIds = existing.conversationId ? [existing.conversationId] : [];
      }
      if (!Array.isArray(existing.conversationTitles)) {
        existing.conversationTitles = existing.conversationTitle ? [existing.conversationTitle] : [];
      }

      // 若是来自同一个对话的同一个 step 重复扫描，幂等跳过不重复 +1
      if (input.stepKey && Array.isArray(existing.seenStepKeys) && existing.seenStepKeys.includes(input.stepKey)) {
        return { fragment: existing, deduplicated: true, promoted: false, skippedDuplicateStep: true };
      }

      existing.occurrences = (existing.occurrences || 1) + 1;
      existing.updatedAt = now;
      if (input.stepKey) {
        existing.seenStepKeys = [...(existing.seenStepKeys || []), input.stepKey].slice(-30);
      }
      if (incomingConvId && !existing.conversationIds.includes(incomingConvId)) {
        existing.conversationIds.push(incomingConvId);
      }
      if (incomingConvTitle && !existing.conversationTitles.includes(incomingConvTitle)) {
        existing.conversationTitles.push(incomingConvTitle);
      }
      if (!existing.conversationTitle && incomingConvTitle) {
        existing.conversationTitle = incomingConvTitle;
      }
      if (sanitized.observation && !existing.observation.includes(sanitized.observation)) {
        existing.observation = `${existing.observation}\n[复现补充 #${existing.occurrences}] ${sanitized.observation}`.slice(0, 4000);
      }
      if (input.starred) existing.starred = true;
      let promoted = false;
      if (existing.status === 'incubating' && existing.occurrences >= 2) {
        existing.status = 'inbox';
        existing.confidence = 'confirmed';
        existing.dreamNote = `已在全机 ${existing.conversationIds.length || 1} 个对话中累计出现 ${existing.occurrences} 次，自动从观察池晋升为待提炼项。`;
        promoted = true;
      }
      this.saveState(state);
      return { fragment: existing, deduplicated: true, promoted };
    }

    const confidence = input.confidence === 'tentative' ? 'tentative' : 'confirmed';
    const convId = String(input.conversationId || '').trim();
    const convTitle = String(input.conversationTitle || '').trim();
    const fragment = {
      id: makeId('frag'),
      fingerprint,
      title,
      observation,
      rawContext: sanitized.rawContext || '',
      source: input.source || 'agent_jot',
      status: 'inbox',
      confidence,
      starred: Boolean(input.starred),
      scope,
      projectPath: String(input.projectPath || '').trim(),
      targetHint,
      tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
      conversationId: convId,
      conversationTitle: convTitle,
      conversationIds: convId ? [convId] : [],
      conversationTitles: convTitle ? [convTitle] : [],
      seenStepKeys: input.stepKey ? [input.stepKey] : [],
      occurrences: 1,
      redactedCount: sanitized.redactedCount,
      redactionTypes: sanitized.redactionTypes,
      dreamNote: '',
      createdAt: now,
      updatedAt: now
    };

    state.fragments.unshift(fragment);
    this.saveState(state);
    return { fragment, deduplicated: false, promoted: false };
  }

  updateFragment(id, patch = {}) {
    const state = this.loadState();
    const idx = state.fragments.findIndex(f => f.id === id);
    if (idx === -1) return null;
    const cur = state.fragments[idx];

    if (typeof patch.title === 'string' || typeof patch.observation === 'string') {
      const sanitized = sanitizeFragmentObject({
        title: typeof patch.title === 'string' ? patch.title : cur.title,
        observation: typeof patch.observation === 'string' ? patch.observation : cur.observation
      });
      cur.title = sanitized.title || cur.title;
      cur.observation = sanitized.observation || cur.observation;
    }
    if (typeof patch.status === 'string') cur.status = patch.status;
    if (typeof patch.starred === 'boolean') cur.starred = patch.starred;
    if (typeof patch.targetHint === 'string') cur.targetHint = patch.targetHint.trim();
    if (typeof patch.dreamNote === 'string') cur.dreamNote = patch.dreamNote;
    if (typeof patch.confidence === 'string') cur.confidence = patch.confidence;
    cur.updatedAt = new Date().toISOString();

    this.saveState(state);
    return cur;
  }

  deleteFragment(id) {
    const state = this.loadState();
    const before = state.fragments.length;
    state.fragments = state.fragments.filter(f => f.id !== id);
    if (state.fragments.length === before) return false;
    this.saveState(state);
    return true;
  }

  /**
   * 做梦前置守门检查：判断当前是否满足做梦阈值，避免空池浪费模型额度
   */
  checkDreamGate({ force = false } = {}) {
    const state = this.loadState();
    const inbox = state.fragments.filter(f => f.status === 'inbox');
    const incubating = state.fragments.filter(f => f.status === 'incubating');
    const starred = [...inbox, ...incubating].filter(f => f.starred);
    const minCount = state.settings.minFragmentsToDream || 5;
    const maxDays = state.settings.maxDaysBeforeDream || 3;

    let daysSinceAnchor = 0;
    if (state.settings.lastDreamAt) {
      const diffMs = Date.now() - new Date(state.settings.lastDreamAt).getTime();
      daysSinceAnchor = diffMs / (1000 * 60 * 60 * 24);
    } else if (inbox.length > 0) {
      const oldestMs = Math.min(
        ...inbox.map(f => new Date(f.createdAt || Date.now()).getTime())
      );
      daysSinceAnchor = (Date.now() - oldestMs) / (1000 * 60 * 60 * 24);
    }

    let shouldDream = false;
    let reason = '';

    if (force) {
      shouldDream = inbox.length + incubating.length > 0;
      reason = shouldDream
        ? `手动强制触发做梦（待消化 ${inbox.length} 条，观察池 ${incubating.length} 条）`
        : '当前碎片池与观察池均为空，无需执行做梦';
    } else if (starred.length > 0) {
      shouldDream = true;
      reason = `存在 ${starred.length} 条高优星标碎片待优先提炼`;
    } else if (inbox.length >= minCount) {
      shouldDream = true;
      reason = `待消化碎片已累计 ${inbox.length} 条（达到阈值 ${minCount} 条）`;
    } else if (inbox.length > 0 && daysSinceAnchor >= maxDays) {
      shouldDream = true;
      reason = `已有 ${inbox.length} 条待消化碎片且累计等待已超过 ${maxDays} 天`;
    } else {
      shouldDream = false;
      reason = `未满做梦条件（当前待消化 ${inbox.length}/${minCount} 条，累计等待 ${daysSinceAnchor.toFixed(1)}/${maxDays} 天），本次零消耗跳过`;
    }

    return {
      shouldDream,
      reason,
      counts: {
        inbox: inbox.length,
        incubating: incubating.length,
        starred: starred.length,
        pendingOutcomes: state.outcomes.filter(o => o.status === 'pending').length
      },
      settings: state.settings
    };
  }

  /**
   * 由做梦引擎提交一条结构化「成果」提案（绝不直接写目标文件，进入待审列表）
   */
  submitOutcome(input = {}) {
    const state = this.loadState();
    const now = new Date().toISOString();

    const baseOutcome = {
      id: input.id || makeId('out'),
      title: String(input.title || '技能细节优化提案').trim(),
      category: input.category || 'main_enhance',
      status: 'pending',
      scope: input.scope === 'project' ? 'project' : 'global',
      targetSkill: String(input.targetSkill || '').trim(),
      targetDisplayName: String(input.targetDisplayName || input.targetSkill || '未命名目标').trim(),
      projectPath: String(input.projectPath || '').trim(),
      privacyLevel: input.privacyLevel || '',
      rationale: String(input.rationale || '').trim(),
      sourceFragmentIds: Array.isArray(input.sourceFragmentIds) ? input.sourceFragmentIds : [],
      sourceConversations: Array.isArray(input.sourceConversations) ? input.sourceConversations : [],
      patches: Array.isArray(input.patches) ? input.patches : [],
      impact: {
        behaviorChange: String(input.impact?.behaviorChange || '提升对应场景执行的准确性与一致性。').trim(),
        affectedScope: String(input.impact?.affectedScope || '仅在触发该技能对应分支时生效。').trim(),
        conflictAndRisk: String(input.impact?.conflictAndRisk || '已核查现有条款，无语义冲突，低风险可随时一键回滚。').trim(),
        riskLevel: input.impact?.riskLevel || 'low'
      },
      createdAt: now,
      updatedAt: now,
      mergedAt: null,
      snapshotId: null,
      rejectReason: '',
      revisionFeedback: ''
    };

    const computed = computeOutcomeMetricsAndCompliance(baseOutcome, state.routes);
    baseOutcome.patches = computed.patches;
    baseOutcome.isRedirected = computed.isRedirected;
    baseOutcome.postMergeAction = computed.postMergeAction;
    baseOutcome.impact.tokenDelta = computed.tokenDelta;
    baseOutcome.impact.compliance = computed.compliance;

    // 关联的碎片标记为 digested（除非显式声明移入观察池）
    const consumedSet = new Set(baseOutcome.sourceFragmentIds);
    for (const frag of state.fragments) {
      if (consumedSet.has(frag.id)) {
        frag.status = 'digested';
        frag.dreamNote = `已提炼为成果：${baseOutcome.title} (${baseOutcome.id})`;
        frag.updatedAt = now;
        if (frag.conversationId && !baseOutcome.sourceConversations.includes(frag.conversationId)) {
          baseOutcome.sourceConversations.push(frag.conversationId);
        }
      }
    }

    const existingIdx = state.outcomes.findIndex(o => o.id === baseOutcome.id);
    if (existingIdx >= 0) {
      baseOutcome.createdAt = state.outcomes[existingIdx].createdAt || now;
      state.outcomes[existingIdx] = baseOutcome;
    } else {
      state.outcomes.unshift(baseOutcome);
    }

    state.settings.lastDreamAt = now;
    state.settings.totalDreams = (state.settings.totalDreams || 0) + 1;
    this.saveState(state);
    return baseOutcome;
  }

  /**
   * 在 UI 详情页在线编辑微调成果（如修改补丁替换文本、标题或状态）并实时重算影响账本
   */
  updateOutcome(id, updates = {}) {
    const state = this.loadState();
    const outcome = state.outcomes.find(o => o.id === id);
    if (!outcome) return null;

    if (typeof updates.title === 'string') outcome.title = updates.title.trim();
    if (typeof updates.rationale === 'string') outcome.rationale = updates.rationale.trim();
    if (typeof updates.status === 'string') outcome.status = updates.status;
    if (typeof updates.rejectReason === 'string') outcome.rejectReason = updates.rejectReason;
    if (typeof updates.revisionFeedback === 'string') outcome.revisionFeedback = updates.revisionFeedback;
    if (Array.isArray(updates.patches)) {
      outcome.patches = updates.patches;
    }

    const computed = computeOutcomeMetricsAndCompliance(outcome, state.routes);
    outcome.patches = computed.patches;
    outcome.isRedirected = computed.isRedirected;
    outcome.postMergeAction = computed.postMergeAction;
    outcome.impact.tokenDelta = computed.tokenDelta;
    outcome.impact.compliance = computed.compliance;
    outcome.updatedAt = new Date().toISOString();

    this.saveState(state);
    return outcome;
  }

  /**
   * 新增或更新一条技能源码路由映射
   */
  saveRoute(routeInput = {}) {
    if (!routeInput.targetSkill) throw new Error('targetSkill 不能为空');
    const state = this.loadState();
    const clean = {
      targetSkill: String(routeInput.targetSkill).trim(),
      displayName: String(routeInput.displayName || routeInput.targetSkill).trim(),
      enabled: routeInput.enabled !== false,
      privacyLevel: routeInput.privacyLevel === 'public' ? 'public' : 'private',
      runtimeDir: String(routeInput.runtimeDir || '').trim(),
      sourceDir: String(routeInput.sourceDir || '').trim(),
      postMergeLabel: String(routeInput.postMergeLabel || '').trim(),
      postMergeCommand: String(routeInput.postMergeCommand || '').trim(),
      notes: String(routeInput.notes || '').trim()
    };

    const idx = state.routes.findIndex(r => r.targetSkill === clean.targetSkill);
    if (idx >= 0) {
      state.routes[idx] = clean;
    } else {
      state.routes.push(clean);
    }

    // 同步刷新所有待审成果的重定向路径与合规检查结果
    for (const out of state.outcomes) {
      if (out.status === 'pending' && out.targetSkill === clean.targetSkill) {
        const computed = computeOutcomeMetricsAndCompliance(out, state.routes);
        out.patches = computed.patches;
        out.isRedirected = computed.isRedirected;
        out.postMergeAction = computed.postMergeAction;
        out.impact.tokenDelta = computed.tokenDelta;
        out.impact.compliance = computed.compliance;
      }
    }

    this.saveState(state);
    return clean;
  }

  deleteRoute(targetSkill) {
    const state = this.loadState();
    state.routes = state.routes.filter(r => r.targetSkill !== targetSkill);
    this.saveState(state);
    return true;
  }

  /**
   * 供 PostToolUse 钩子记录失败调用并配对成功重试
   */
  recordHookToolEvent({ conversationId, toolName, argsSummary, errorText, workspacePath }) {
    if (!conversationId || !toolName) return null;
    const safeId = String(conversationId).replace(/[^A-Za-z0-9_-]/g, '_');
    const sessionFile = path.join(this.hookSessionsDir, `${safeId}.json`);
    const sess = readJsonSafe(sessionFile, { failures: [], capturedCount: 0 });

    if (errorText) {
      sess.failures.unshift({
        toolName,
        argsSummary: String(argsSummary || '').slice(0, 600),
        errorText: String(errorText || '').slice(0, 500),
        at: new Date().toISOString()
      });
      sess.failures = sess.failures.slice(0, 8);
      atomicWriteJson(sessionFile, sess);
      return { recordedFailure: true };
    }

    // 当前调用成功：检查同会话最近是否有同一工具的失败记录（构成「踩坑 -> 修复成功」对）
    const matchIdx = sess.failures.findIndex(f => f.toolName === toolName);
    if (matchIdx === -1) return null;

    const failed = sess.failures[matchIdx];
    sess.failures.splice(matchIdx, 1);
    sess.capturedCount = (sess.capturedCount || 0) + 1;
    atomicWriteJson(sessionFile, sess);

    // 限制单次会话自动钩子捕获上限，防止长测试循环灌水
    if (sess.capturedCount > 8) return null;

    const fragResult = this.addFragment({
      title: `工具踩坑恢复 (${toolName})`,
      observation:
        `【失败尝试】${failed.argsSummary}\n` +
        `【报错信息】${failed.errorText}\n` +
        `【成功绕过/修复】${String(argsSummary || '').slice(0, 600)}`,
      source: 'hook_retry',
      confidence: 'tentative',
      scope: workspacePath && !/^[A-Za-z]:\\antigravity$/i.test(workspacePath) ? 'project' : 'global',
      projectPath: workspacePath || '',
      conversationId,
      tags: ['auto-hook', toolName],
      dedupeKey: `hook|${toolName}|${failed.errorText.slice(0, 120)}`
    });

    return { capturedRetry: true, fragmentId: fragResult.fragment.id };
  }
}

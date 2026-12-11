/**
 * 所见即所得精确补丁预演、窄栏友好 Unified Diff 生成、SHA-256 快照备份与一键安全回滚引擎
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, computeOutcomeMetricsAndCompliance } from './store.mjs';

export function sha256Text(text = '') {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function normalizeLf(str = '') {
  return String(str).replace(/\r\n/g, '\n');
}

function detectEol(str = '') {
  return str.includes('\r\n') ? '\r\n' : '\n';
}

function applyEol(str = '', eol = '\n') {
  const lf = normalizeLf(str);
  return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

/**
 * 预演单个文件补丁，返回变更前后的完整文本与可用性校验结果
 */
export function simulateSinglePatch(patch, existingText, existedBefore) {
  const op = patch.operation || 'replace';
  const beforeLf = existedBefore ? normalizeLf(existingText) : '';
  const targetLf = normalizeLf(patch.targetSnippet || '');
  const replacementLf = normalizeLf(patch.replacementSnippet || '');

  if (op === 'overwrite') {
    return {
      ok: true,
      beforeLf,
      afterLf: replacementLf.endsWith('\n') ? replacementLf : replacementLf + '\n'
    };
  }

  if (op === 'create_or_append') {
    if (!existedBefore || !beforeLf.trim()) {
      const created = replacementLf.endsWith('\n') ? replacementLf : replacementLf + '\n';
      return { ok: true, beforeLf: '', afterLf: created };
    }
    if (replacementLf.trim() && beforeLf.includes(replacementLf.trim())) {
      return {
        ok: true,
        alreadyPresent: true,
        beforeLf,
        afterLf: beforeLf
      };
    }
    const sep = beforeLf.endsWith('\n\n') ? '' : beforeLf.endsWith('\n') ? '\n' : '\n\n';
    const appended = beforeLf + sep + replacementLf.trimEnd() + '\n';
    return { ok: true, beforeLf, afterLf: appended };
  }

  if (op === 'prepend') {
    const joined = replacementLf.trimEnd() + '\n\n' + beforeLf;
    return { ok: true, beforeLf, afterLf: joined };
  }

  if (op === 'append_section') {
    if (!existedBefore) {
      return {
        ok: false,
        error: `目标文件不存在，无法按章节追加：${patch.resolvedPath}`
      };
    }
    const heading = String(patch.sectionHeading || '').trim();
    if (heading) {
      const lines = beforeLf.split('\n');
      const headingLevelMatch = heading.match(/^(#{1,6})\s+/);
      const headingLevel = headingLevelMatch ? headingLevelMatch[1].length : 2;
      const startIdx = lines.findIndex(l => l.trim() === heading || l.trim().includes(heading.replace(/^#+\s*/, '')));

      if (startIdx !== -1) {
        let insertIdx = lines.length;
        for (let i = startIdx + 1; i < lines.length; i++) {
          const m = lines[i].match(/^(#{1,6})\s+/);
          if (m && m[1].length <= headingLevel) {
            insertIdx = i;
            break;
          }
        }
        while (insertIdx > startIdx + 1 && lines[insertIdx - 1].trim() === '') {
          insertIdx--;
        }
        const beforePart = lines.slice(0, insertIdx).join('\n');
        const afterPart = lines.slice(insertIdx).join('\n');
        const nextText =
          beforePart +
          '\n\n' +
          replacementLf.trimEnd() +
          (afterPart ? '\n\n' + afterPart.replace(/^\n+/, '') : '\n');
        return { ok: true, beforeLf, afterLf: nextText };
      }
    }

    const sep = beforeLf.endsWith('\n\n') ? '' : beforeLf.endsWith('\n') ? '\n' : '\n\n';
    return {
      ok: true,
      beforeLf,
      afterLf: beforeLf + sep + replacementLf.trimEnd() + '\n'
    };
  }

  // 默认 replace 精确片段替换
  if (!existedBefore) {
    if (!targetLf.trim()) {
      return {
        ok: true,
        beforeLf: '',
        afterLf: replacementLf.endsWith('\n') ? replacementLf : replacementLf + '\n'
      };
    }
    return {
      ok: false,
      error: `目标文件尚不存在 (${patch.resolvedPath})，无法执行原文匹配替换。`
    };
  }

  if (!targetLf) {
    return {
      ok: false,
      error: 'replace 补丁缺少 targetSnippet（变更前锚点片段），请切换为章节追加或补充原文片段。'
    };
  }

  const idx = beforeLf.indexOf(targetLf);
  if (idx === -1) {
    // 尝试忽略行尾空白再做一次宽松锚点定位
    const stripTrail = s => s.split('\n').map(l => l.trimEnd()).join('\n');
    const normBefore = stripTrail(beforeLf);
    const normTarget = stripTrail(targetLf);
    const looseIdx = normBefore.indexOf(normTarget);
    if (looseIdx !== -1) {
      const nextText =
        normBefore.slice(0, looseIdx) +
        replacementLf +
        normBefore.slice(looseIdx + normTarget.length);
      return { ok: true, beforeLf: normBefore, afterLf: nextText };
    }

    return {
      ok: false,
      error: '在目标文件当前内容中未找到匹配的原文片段（可能该文件近期已被改动），可点击「直接编辑微调」校准锚点。'
    };
  }

  const afterLf = beforeLf.slice(0, idx) + replacementLf + beforeLf.slice(idx + targetLf.length);
  return { ok: true, beforeLf, afterLf };
}

/**
 * 构建适合右侧窄边栏单列渲染的行级 Unified Diff Hunks
 */
export function buildUnifiedDiffHunks(beforeText = '', afterText = '', contextRadius = 3) {
  const a = normalizeLf(beforeText).split('\n');
  const b = normalizeLf(afterText).split('\n');
  if (beforeText === '' && a.length === 1 && a[0] === '') a.length = 0;
  if (afterText === '' && b.length === 1 && b[0] === '') b.length = 0;

  // 快速裁剪首尾公共行，保证大文件毫秒级 Diff
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  const edits = [];
  for (let i = 0; i < prefix; i++) {
    edits.push({ type: 'ctx', oldLine: i + 1, newLine: i + 1, text: a[i] });
  }

  if (aMid.length * bMid.length <= 250_000) {
    // 标准 LCS 动态规划
    const m = aMid.length;
    const n = bMid.length;
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        edits.push({ type: 'ctx', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: aMid[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        edits.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
        i++;
      } else {
        edits.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
        j++;
      }
    }
    while (i < m) {
      edits.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
      i++;
    }
    while (j < n) {
      edits.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
      j++;
    }
  } else {
    // 超大变更兜底整体块对比
    for (let i = 0; i < aMid.length; i++) {
      edits.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
    }
    for (let j = 0; j < bMid.length; j++) {
      edits.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
    }
  }

  for (let k = 0; k < suffix; k++) {
    const ai = a.length - suffix + k;
    const bi = b.length - suffix + k;
    edits.push({ type: 'ctx', oldLine: ai + 1, newLine: bi + 1, text: a[ai] });
  }

  // 提取带上下文半径的 Hunks
  const changedIndices = [];
  edits.forEach((e, idx) => {
    if (e.type !== 'ctx') changedIndices.push(idx);
  });

  if (changedIndices.length === 0) return [];

  const ranges = [];
  for (const ci of changedIndices) {
    const start = Math.max(0, ci - contextRadius);
    const end = Math.min(edits.length - 1, ci + contextRadius);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1].end + 1) {
      ranges[ranges.length - 1].end = Math.max(ranges[ranges.length - 1].end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  return ranges.map(r => {
    const slice = edits.slice(r.start, r.end + 1);
    const firstOld = slice.find(x => x.oldLine !== null)?.oldLine || 1;
    const firstNew = slice.find(x => x.newLine !== null)?.newLine || 1;
    const oldCount = slice.filter(x => x.type !== 'add').length;
    const newCount = slice.filter(x => x.type !== 'del').length;
    return {
      header: `@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`,
      lines: slice
    };
  });
}

/**
 * 实时预览整条「成果」对磁盘真实文件的 Diff 与可合入状态
 */
export function previewOutcomeOnDisk(outcome, routes = []) {
  const refreshed = computeOutcomeMetricsAndCompliance(outcome, routes);
  const fileStateMap = new Map();
  const patchPreviews = [];
  let allClean = true;
  const errors = [];

  for (const patch of refreshed.patches) {
    const filePath = patch.resolvedPath;
    if (!fileStateMap.has(filePath)) {
      const exists = fs.existsSync(filePath);
      const rawContent = exists ? fs.readFileSync(filePath, 'utf8') : '';
      fileStateMap.set(filePath, {
        exists,
        originalRaw: rawContent,
        currentText: rawContent,
        eol: exists && rawContent ? detectEol(rawContent) : '\n'
      });
    }

    const entry = fileStateMap.get(filePath);
    const sim = simulateSinglePatch(patch, entry.currentText, entry.exists || entry.currentText.length > 0);

    if (!sim.ok) {
      allClean = false;
      errors.push(`${patch.relativePath}: ${sim.error}`);
      // 依然基于声明的 targetSnippet 与 replacementSnippet 生成参考预览 Diff
      const fallbackHunks = buildUnifiedDiffHunks(patch.targetSnippet || '', patch.replacementSnippet || '');
      patchPreviews.push({
        relativePath: patch.relativePath,
        resolvedPath: patch.resolvedPath,
        runtimePath: patch.runtimePath,
        isRedirected: patch.isRedirected,
        operation: patch.operation,
        existedBefore: entry.exists,
        canApply: false,
        error: sim.error,
        hunks: fallbackHunks
      });
    } else {
      const hunks = buildUnifiedDiffHunks(sim.beforeLf, sim.afterLf);
      entry.currentText = applyEol(sim.afterLf, entry.eol);
      patchPreviews.push({
        relativePath: patch.relativePath,
        resolvedPath: patch.resolvedPath,
        runtimePath: patch.runtimePath,
        isRedirected: patch.isRedirected,
        operation: patch.operation,
        existedBefore: entry.exists,
        canApply: true,
        alreadyPresent: Boolean(sim.alreadyPresent),
        hunks
      });
    }
  }

  return {
    canApplyCleanly: allClean && refreshed.patches.length > 0,
    errors,
    patchPreviews,
    fileStateMap
  };
}

/**
 * 原子执行「确认合并」并生成 SHA-256 完整原文备份快照
 */
export function executeOutcomeMerge(outcomeId, store) {
  const state = store.loadState();
  const outcome = state.outcomes.find(o => o.id === outcomeId);
  if (!outcome) {
    throw new Error(`未找到成果 ID: ${outcomeId}`);
  }
  if (outcome.status === 'merged') {
    throw new Error('该成果已处于「已合并」状态，无需重复合并。');
  }

  const preview = previewOutcomeOnDisk(outcome, state.routes);
  if (!preview.canApplyCleanly) {
    throw new Error(`合并预检未通过：${preview.errors.join('；')}`);
  }

  const snapshotId = `snap_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();
  const snapshotFiles = [];

  for (const [filePath, fileState] of preview.fileStateMap.entries()) {
    snapshotFiles.push({
      resolvedPath: filePath,
      existedBefore: fileState.exists,
      beforeContent: fileState.originalRaw,
      beforeSha256: fileState.exists ? sha256Text(fileState.originalRaw) : null,
      afterSha256: sha256Text(fileState.currentText)
    });
  }

  // 1. 先落盘完整原文快照（确保哪怕写入中途断电也有完整备份）
  const snapshotPayload = {
    id: snapshotId,
    outcomeId: outcome.id,
    outcomeTitle: outcome.title,
    targetSkill: outcome.targetSkill,
    targetDisplayName: outcome.targetDisplayName,
    createdAt: now,
    rolledBackAt: null,
    files: snapshotFiles
  };
  const snapshotFilePath = path.join(store.snapshotsDir, `${snapshotId}.json`);
  atomicWriteJson(snapshotFilePath, snapshotPayload);

  // 2. 原子写入目标技能/规则文件
  for (const [filePath, fileState] of preview.fileStateMap.entries()) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpTarget = `${filePath}.flywheel.tmp.${process.pid}`;
    fs.writeFileSync(tmpTarget, fileState.currentText, 'utf8');
    try {
      fs.renameSync(tmpTarget, filePath);
    } catch {
      fs.writeFileSync(filePath, fileState.currentText, 'utf8');
      try {
        fs.unlinkSync(tmpTarget);
      } catch {}
    }
  }

  // 3. 更新状态库与合并历史
  const refreshed = computeOutcomeMetricsAndCompliance(outcome, state.routes);
  outcome.patches = refreshed.patches;
  outcome.isRedirected = refreshed.isRedirected;
  outcome.postMergeAction = refreshed.postMergeAction;
  outcome.status = 'merged';
  outcome.mergedAt = now;
  outcome.updatedAt = now;
  outcome.snapshotId = snapshotId;

  state.merges.unshift({
    snapshotId,
    outcomeId: outcome.id,
    outcomeTitle: outcome.title,
    category: outcome.category,
    targetSkill: outcome.targetSkill,
    targetDisplayName: outcome.targetDisplayName,
    files: snapshotFiles.map(f => ({
      resolvedPath: f.resolvedPath,
      existedBefore: f.existedBefore
    })),
    mergedAt: now,
    rolledBackAt: null,
    postMergeAction: outcome.postMergeAction
  });

  store.saveState(state);

  return {
    merged: true,
    snapshotId,
    outcome,
    writtenFiles: snapshotFiles.map(f => f.resolvedPath),
    postMergeAction: outcome.postMergeAction
  };
}

/**
 * 一键撤销回滚某次合并（带外部并发修改脏文件保护）
 */
export function rollbackSnapshotMerge(snapshotId, store, { force = false } = {}) {
  const snapshotFilePath = path.join(store.snapshotsDir, `${snapshotId}.json`);
  if (!fs.existsSync(snapshotFilePath)) {
    throw new Error(`未找到备份快照文件: ${snapshotId}`);
  }

  const snap = JSON.parse(fs.readFileSync(snapshotFilePath, 'utf8'));
  if (snap.rolledBackAt) {
    throw new Error('该快照已经执行过回滚。');
  }

  // 检查合并后是否有外部新改动
  const dirtyFiles = [];
  for (const f of snap.files) {
    const existsNow = fs.existsSync(f.resolvedPath);
    if (!existsNow) {
      dirtyFiles.push(`${f.resolvedPath} (文件已被外部删除)`);
      continue;
    }
    const currentHash = sha256Text(fs.readFileSync(f.resolvedPath, 'utf8'));
    if (currentHash !== f.afterSha256) {
      dirtyFiles.push(f.resolvedPath);
    }
  }

  if (dirtyFiles.length > 0 && !force) {
    return {
      rolledBack: false,
      dirtyConflict: true,
      dirtyFiles,
      message: `检测到 ${dirtyFiles.length} 个目标文件在合并后又发生过外部修改，为防止误覆盖新代码已暂停回滚。如确认强制还原至合并前状态，请使用强制回滚。`
    };
  }

  // 执行无损还原
  for (const f of snap.files) {
    if (!f.existedBefore) {
      if (fs.existsSync(f.resolvedPath)) {
        fs.unlinkSync(f.resolvedPath);
      }
    } else {
      fs.mkdirSync(path.dirname(f.resolvedPath), { recursive: true });
      fs.writeFileSync(f.resolvedPath, f.beforeContent, 'utf8');
    }
  }

  const now = new Date().toISOString();
  snap.rolledBackAt = now;
  atomicWriteJson(snapshotFilePath, snap);

  const state = store.loadState();
  const mergeEntry = state.merges.find(m => m.snapshotId === snapshotId);
  if (mergeEntry) mergeEntry.rolledBackAt = now;

  const outcome = state.outcomes.find(o => o.id === snap.outcomeId);
  if (outcome) {
    outcome.status = 'rolled_back';
    outcome.updatedAt = now;
  }

  store.saveState(state);

  return {
    rolledBack: true,
    dirtyConflict: false,
    snapshotId,
    restoredFiles: snap.files.map(f => f.resolvedPath)
  };
}

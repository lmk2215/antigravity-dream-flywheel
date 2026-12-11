/**
 * 技能与规则目录发现、全局/项目作用域分流、源码母版重定向引擎
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateTokensAndLines } from './sanitizer.mjs';

export function getHomeConfigDir() {
  return path.join(os.homedir(), '.gemini', 'config');
}

export function getGlobalSkillsDir() {
  return path.join(getHomeConfigDir(), 'skills');
}

export function getGlobalPluginsDir() {
  return path.join(getHomeConfigDir(), 'plugins');
}

/**
 * 读取本机可选的预设源码母版映射配置（位于本地 plugin_data/dream-flywheel/preset-routes.json，不在公开代码仓硬编码任何个人路径）
 */
export function getDefaultRoutes() {
  const localPresetPath = path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'dream-flywheel',
    'preset-routes.json'
  );
  if (fs.existsSync(localPresetPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localPresetPath, 'utf8'));
      if (Array.isArray(parsed)) {
        return parsed.map(item => ({
          ...item,
          enabled: item.enabled !== false && (!item.sourceDir || fs.existsSync(item.sourceDir))
        }));
      }
    } catch {}
  }
  return [];
}

function parseFrontmatterField(markdown, fieldName) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return '';
  const block = match[1];
  const lineRe = new RegExp(`^${fieldName}:\\s*(.+)$`, 'm');
  const m = block.match(lineRe);
  if (!m) return '';
  return m[1].trim().replace(/^["']|["']$/g, '');
}

function inspectSkillDirectory(skillDir, fallbackId, routeMap) {
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) return null;

  let content = '';
  try {
    content = fs.readFileSync(skillMdPath, 'utf8');
  } catch {
    return null;
  }

  const id = parseFrontmatterField(content, 'name') || fallbackId;
  const description = parseFrontmatterField(content, 'description') || '';
  const route = routeMap.get(id) || routeMap.get(fallbackId) || null;
  const effectiveRoot = route && route.enabled && route.sourceDir && fs.existsSync(route.sourceDir)
    ? route.sourceDir
    : skillDir;

  const effectiveSkillMd = path.join(effectiveRoot, 'SKILL.md');
  let metricsContent = content;
  if (effectiveSkillMd !== skillMdPath && fs.existsSync(effectiveSkillMd)) {
    try {
      metricsContent = fs.readFileSync(effectiveSkillMd, 'utf8');
    } catch {}
  }

  const metrics = estimateTokensAndLines(metricsContent);
  const hasReferences = fs.existsSync(path.join(effectiveRoot, 'references'));
  const hasScripts = fs.existsSync(path.join(effectiveRoot, 'scripts'));

  let health = 'healthy';
  let healthLabel = '精炼健康';
  if (metrics.lines > 450 || metrics.tokens > 5500) {
    health = 'bloated';
    healthLabel = '体积偏大 (建议下沉 references 或瘦身)';
  } else if (metrics.lines > 250 || metrics.tokens > 3000) {
    health = 'moderate';
    healthLabel = '体量适中';
  }

  return {
    id,
    dirName: fallbackId,
    displayName: route?.displayName || id,
    description: description.slice(0, 180),
    scope: 'global',
    kind: 'skill',
    runtimeDir: skillDir,
    effectiveDir: effectiveRoot,
    isRedirected: Boolean(route && route.enabled && route.sourceDir),
    privacyLevel: route?.privacyLevel || 'private',
    postMergeLabel: route?.postMergeLabel || '',
    postMergeCommand: route?.postMergeCommand || '',
    routeNotes: route?.notes || '',
    metrics,
    hasReferences,
    hasScripts,
    health,
    healthLabel
  };
}

/**
 * 扫描所有可同步的本地自建技能与项目规则（自动跳过官方/市场只读第三方插件）
 */
export function discoverManagedTargets({ routes = [], workspacePaths = [] } = {}) {
  const routeMap = new Map();
  for (const r of routes) {
    if (r && r.targetSkill) routeMap.set(r.targetSkill, r);
  }

  const targets = [];
  const skillsDir = getGlobalSkillsDir();
  if (fs.existsSync(skillsDir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    } catch {}
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const info = inspectSkillDirectory(path.join(skillsDir, ent.name), ent.name, routeMap);
      if (info) targets.push(info);
    }
  }

  // 若配置中有额外声明但尚未在全局 skills 目录出现的自定义目标，也一并展示
  for (const r of routes) {
    if (!r?.targetSkill) continue;
    const existsAlready = targets.some(t => t.id === r.targetSkill || t.dirName === r.targetSkill);
    if (!existsAlready && r.sourceDir && fs.existsSync(r.sourceDir)) {
      const info = inspectSkillDirectory(r.sourceDir, r.targetSkill, routeMap);
      if (info) {
        targets.push(info);
      } else {
        targets.push({
          id: r.targetSkill,
          dirName: r.targetSkill,
          displayName: r.displayName || r.targetSkill,
          description: r.notes || '自定义路由托管目录',
          scope: 'global',
          kind: 'custom_dir',
          runtimeDir: r.runtimeDir || r.sourceDir,
          effectiveDir: r.sourceDir,
          isRedirected: true,
          privacyLevel: r.privacyLevel || 'private',
          postMergeLabel: r.postMergeLabel || '',
          postMergeCommand: r.postMergeCommand || '',
          routeNotes: r.notes || '',
          metrics: { lines: 0, tokens: 0, bytes: 0 },
          hasReferences: fs.existsSync(path.join(r.sourceDir, 'references')),
          hasScripts: fs.existsSync(path.join(r.sourceDir, 'scripts')),
          health: 'healthy',
          healthLabel: '源码目录已就绪'
        });
      }
    }
  }

  // 扫描当前打开的工作区项目级规则 (如跳过 D:\antigravity 根占位目录)
  for (const ws of workspacePaths || []) {
    if (!ws || typeof ws !== 'string') continue;
    const normalizedWs = path.resolve(ws);
    if (/^[A-Za-z]:\\antigravity$/i.test(normalizedWs)) continue;
    if (!fs.existsSync(normalizedWs)) continue;

    const agentsMd = path.join(normalizedWs, 'AGENTS.md');
    const metrics = fs.existsSync(agentsMd)
      ? estimateTokensAndLines(fs.readFileSync(agentsMd, 'utf8'))
      : { lines: 0, tokens: 0, bytes: 0 };

    targets.push({
      id: `project:${path.basename(normalizedWs)}`,
      dirName: path.basename(normalizedWs),
      displayName: `项目规则 (${path.basename(normalizedWs)})`,
      description: `单项目作用域专属约定：${normalizedWs}`,
      scope: 'project',
      kind: 'project_rule',
      runtimeDir: normalizedWs,
      effectiveDir: normalizedWs,
      isRedirected: false,
      privacyLevel: 'private',
      postMergeLabel: '',
      postMergeCommand: '',
      routeNotes: '',
      metrics,
      hasReferences: fs.existsSync(path.join(normalizedWs, '.agents')),
      hasScripts: false,
      health: metrics.lines > 400 ? 'bloated' : 'healthy',
      healthLabel: fs.existsSync(agentsMd) ? '已有 AGENTS.md' : '按需创建 AGENTS.md'
    });
  }

  return targets;
}

/**
 * 将「成果」声明的目标技能与相对路径解析为最终落盘的真实绝对路径
 */
export function resolveTargetWritePath({
  targetSkill = '',
  relativePath = 'SKILL.md',
  scope = 'global',
  projectPath = '',
  category = 'main_enhance',
  routes = []
} = {}) {
  const cleanRel = String(relativePath || 'SKILL.md')
    .replace(/^[/\\]+/, '')
    .replace(/\.\.[/\\]/g, '');

  // 1. 项目级规则/技能分流
  if (scope === 'project' && projectPath) {
    const baseDir = path.resolve(projectPath);
    const resolvedPath = path.join(baseDir, cleanRel || 'AGENTS.md');
    return {
      resolvedPath,
      runtimePath: resolvedPath,
      baseDir,
      isRedirected: false,
      privacyLevel: 'private',
      route: null
    };
  }

  // 2. 检查是否命中自定义源码母版路由映射
  const matchedRoute = (routes || []).find(
    r => r && r.enabled !== false && r.targetSkill === targetSkill && r.sourceDir
  );

  const safeSkillName = String(targetSkill || 'incubated-skill')
    .trim()
    .replace(/[<>:"/\\|?*]+/g, '-');

  const defaultRuntimeBase = path.join(getGlobalSkillsDir(), safeSkillName);
  const runtimePath = path.join(defaultRuntimeBase, cleanRel);

  if (matchedRoute) {
    const baseDir = path.resolve(matchedRoute.sourceDir);
    const resolvedPath = path.join(baseDir, cleanRel);
    return {
      resolvedPath,
      runtimePath,
      baseDir,
      isRedirected: true,
      privacyLevel: matchedRoute.privacyLevel || 'private',
      route: matchedRoute
    };
  }

  // 3. 常规全局技能（含新技能孵化 category === 'new_skill'）
  return {
    resolvedPath: runtimePath,
    runtimePath,
    baseDir: defaultRuntimeBase,
    isRedirected: false,
    privacyLevel: 'private',
    route: null
  };
}

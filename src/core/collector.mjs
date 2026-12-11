/**
 * 全机跨对话轨迹自动收集引擎 (Global Multi-Conversation Transcript Collector)
 * 扫描 ~/.gemini/antigravity/brain/<conv-id>/.system_generated/logs/transcript.jsonl
 * 维护增量游标 transcript_cursors.json，自动将全机各个独立对话中出现的：
 *   1. 工具调用报错 / Pre-tool Hook 拦截 -> 随后成功绕过修复的经验对
 *   2. 对话中途用户的纠正、规则补充与偏好微调反馈
 * 汇总到全局唯一的梦境飞轮碎片池，并标注来源对话标题与跨对话复现次数。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJson } from './store.mjs';

export function getDefaultBrainDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

function extractUserRequestClean(raw = '') {
  const str = String(raw || '');
  const m = str.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const body = m ? m[1] : str;
  return body
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/@\[Quote\]\s*/g, '')
    .trim();
}

function deriveConversationTitle(steps = [], convId = '') {
  for (const s of steps) {
    if (s?.type === 'USER_INPUT' && typeof s.content === 'string') {
      const req = extractUserRequestClean(s.content)
        .replace(/^\/[a-zA-Z0-9_-]+\s+/, '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (req) {
        return req.length > 22 ? req.slice(0, 22) + '…' : req;
      }
    }
  }
  return `会话 ${String(convId).slice(0, 8)}`;
}

function isIgnoredConversation(steps = []) {
  for (let i = 0; i < Math.min(steps.length, 6); i++) {
    const c = String(steps[i]?.content || '');
    if (c.includes('[DREAM_FLYWHEEL_SESSION]')) return true;
    // 跳过只读 research / browser 等子智能体的系统模板会话
    if (i === 0 && steps[i]?.type === 'SYSTEM_MESSAGE' && c.includes('You are a research subagent')) {
      return true;
    }
  }
  return false;
}

let cachedInstalledSkillIds = null;

function getInstalledSkillIds() {
  if (cachedInstalledSkillIds) return cachedInstalledSkillIds;
  const skillsDir = path.join(os.homedir(), '.gemini', 'config', 'skills');
  if (!fs.existsSync(skillsDir)) {
    cachedInstalledSkillIds = [];
    return cachedInstalledSkillIds;
  }
  try {
    cachedInstalledSkillIds = fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name);
  } catch {
    cachedInstalledSkillIds = [];
  }
  return cachedInstalledSkillIds;
}

function inferSkillHintFromText(text = '') {
  const s = String(text).toLowerCase();
  for (const skillId of getInstalledSkillIds()) {
    if (skillId && s.includes(skillId.toLowerCase())) {
      return skillId;
    }
  }
  if (s.includes('sidecar') || s.includes('mcp-app') || s.includes('plugin.json') || s.includes('hooks.json')) {
    return 'agy-customizations';
  }
  return '';
}

function summarizeToolCall(tc) {
  if (!tc || typeof tc !== 'object') return '';
  const args = tc.args || {};
  if (tc.name === 'run_command' && args.CommandLine) {
    return `${tc.name}: ${String(args.CommandLine).replace(/\s+/g, ' ').slice(0, 220)}`;
  }
  if (args.Path) {
    const range = args.StartLine || args.EndLine ? ` (L${args.StartLine || 1}-${args.EndLine || 'end'})` : '';
    return `${tc.name}: ${args.Path}${range}`;
  }
  try {
    return `${tc.name}: ${JSON.stringify(args).slice(0, 180)}`;
  } catch {
    return tc.name || 'tool';
  }
}

function stripStepTimestamps(content = '') {
  return String(content)
    .replace(/^Created At:.*\r?\n/gm, '')
    .replace(/^Completed At:.*\r?\n/gm, '')
    .trim();
}

/**
 * 判断工具错误是否值得作为飞轮细小经验采集（排除常规文件不存在探测等无害探测）
 */
function classifyValuableToolError(cleanErrText = '') {
  if (!cleanErrText) return null;

  // 1. Pre-tool hook 策略拦截（极具价值的常见工具链踩坑）
  if (cleanErrText.includes('tool call denied by pre-tool hook')) {
    const msg = cleanErrText.replace(/^Encountered error in (?:tool|step) execution:\s*/i, '').slice(0, 320);
    return { kind: 'hook_denial', summary: msg };
  }

  // 2. 命令退出码非 0 或脚本语法/权限报错
  if (/Command exited with code [1-9]\d*/.test(cleanErrText)) {
    // 排除我们自己的单测故意断言调试帧
    if (cleanErrText.includes('dream-flywheel-verify-')) return null;
    const lines = cleanErrText
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && l !== 'Command output:');
    return {
      kind: 'cmd_error',
      summary: lines.slice(0, 5).join(' | ').slice(0, 340)
    };
  }

  // 3. 参数/Schema 校验错误、权限不足、编码/编辑匹配失败
  if (
    /edit_file|Failed to find target|invalid argument|permission|scope|delete_repo|SyntaxError|UnicodeDecodeError/i.test(
      cleanErrText
    ) &&
    !/file does not exist/i.test(cleanErrText)
  ) {
    return {
      kind: 'tool_friction',
      summary: cleanErrText.slice(0, 320)
    };
  }

  return null;
}

// 典型“用户对话中纠偏 / 提出隐式规则或改进要求”的高信噪比特征模式
const USER_CORRECTION_RE =
  /(?:不对|不是这样|不应当|不应该|不能只|不要直接|不要用|别用|搞错了|弄错了|漏了|漏掉|怀疑现在|应该是所有|应当是|以后(?:遇到|每次|统一|默认|都)|默认(?:应该|应当|改成|用)|改成用|统一改为|优先(?:使用|读取|采用)|注意(?:不要|不能|必须|这里)|记得(?:先|把|要))/;

const TRIVIAL_REPLY_RE =
  /^(?:确认|继续|好的|好|行|可以|是的|没问题|开始|执行|ok|yes|proceed|1|2|3)$/i;

function isValuableUserCorrection(reqText = '') {
  if (!reqText || reqText.length < 10 || reqText.length > 500) return false;
  if (reqText.startsWith('/')) return false; // 斜杠初始命令不是中途纠偏
  if (TRIVIAL_REPLY_RE.test(reqText.trim())) return false;
  // 排除大段代码/JSON粘贴
  if ((reqText.match(/\n/g) || []).length > 8) return false;
  return USER_CORRECTION_RE.test(reqText);
}

/**
 * 解析单个会话 transcript.jsonl 的新增步骤，提取高价值碎片
 */
export function extractFragmentsFromSteps({
  steps = [],
  startIndex = 0,
  conversationId = '',
  conversationTitle = '',
  maxPerConversation = 4
} = {}) {
  const results = [];

  for (let i = Math.max(0, startIndex); i < steps.length; i++) {
    if (results.length >= maxPerConversation) break;
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const stepIdx = Number.isFinite(step.step_index) ? step.step_index : i;

    // 轨道 1：检测工具报错 / 钩子拦截 -> 紧随其后的成功绕过恢复
    if (step.type === 'GENERIC') {
      const body = stripStepTimestamps(step.content || '');
      const isErrStep = step.status === 'ERROR' || /Command exited with code [1-9]|tool call denied/i.test(body);
      if (isErrStep) {
        const errInfo = classifyValuableToolError(body);
        if (errInfo) {
          // 向前找触发该错误的 PLANNER_RESPONSE 工具调用
          let failedCallSummary = '';
          let failedToolName = 'tool';
          for (let back = i - 1; back >= Math.max(0, i - 6); back--) {
            const prev = steps[back];
            if (prev?.type === 'PLANNER_RESPONSE' && Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0) {
              const tc = prev.tool_calls[prev.tool_calls.length - 1];
              failedToolName = tc?.name || 'tool';
              failedCallSummary = summarizeToolCall(tc);
              break;
            }
          }

          // 向后找 Agent 的恢复操作与说明
          let recoverySummary = '';
          for (let fwd = i + 1; fwd <= Math.min(steps.length - 1, i + 6); fwd++) {
            const nxt = steps[fwd];
            if (nxt?.type === 'PLANNER_RESPONSE') {
              const note = String(nxt.content || '').trim().slice(0, 180);
              const nextCalls = Array.isArray(nxt.tool_calls)
                ? nxt.tool_calls
                    .filter(t => t.name !== 'update_focus' && t.name !== 'update_steps')
                    .map(summarizeToolCall)
                    .join(' ; ')
                : '';
              if (nextCalls || note) {
                recoverySummary = [note, nextCalls ? `改用 -> ${nextCalls}` : ''].filter(Boolean).join(' ');
                break;
              }
            }
          }

          const shortReason = errInfo.summary.slice(0, 56).replace(/\s+/g, ' ');
          const hint = inferSkillHintFromText(`${failedCallSummary} ${errInfo.summary}`);
          results.push({
            title:
              errInfo.kind === 'hook_denial'
                ? `工具护栏拦截绕过 (${failedToolName})`
                : `命令/工具踩坑修复 (${failedToolName})`,
            observation:
              `【来源对话】${conversationTitle}\n` +
              (failedCallSummary ? `【踩坑调用】${failedCallSummary}\n` : '') +
              `【报错/拦截】${errInfo.summary}\n` +
              (recoverySummary ? `【验证绕过方案】${recoverySummary}` : ''),
            source: 'auto_transcript',
            confidence: errInfo.kind === 'hook_denial' ? 'confirmed' : 'tentative',
            targetHint: hint,
            conversationId,
            conversationTitle,
            tags: ['跨对话自动采集', errInfo.kind, failedToolName],
            stepKey: `${conversationId}:${stepIdx}`,
            dedupeKey: `transcript_err|${failedToolName}|${shortReason.slice(0, 42)}`
          });
        }
      }
    }

    // 轨道 2：检测对话中途（step_index > 0）用户的纠偏与规则微调反馈
    if (step.type === 'USER_INPUT' && stepIdx > 0) {
      const reqText = extractUserRequestClean(step.content || '');
      if (isValuableUserCorrection(reqText)) {
        let agentAck = '';
        for (let fwd = i + 1; fwd <= Math.min(steps.length - 1, i + 5); fwd++) {
          if (steps[fwd]?.type === 'PLANNER_RESPONSE' && String(steps[fwd].content || '').trim()) {
            agentAck = String(steps[fwd].content).trim().replace(/\s+/g, ' ').slice(0, 200);
            break;
          }
        }
        const hint = inferSkillHintFromText(`${conversationTitle} ${reqText} ${agentAck}`);
        const cleanTitleLine = reqText.replace(/\s+/g, ' ').slice(0, 34);
        results.push({
          title: `用户纠偏/期望校准：${cleanTitleLine}${reqText.length > 34 ? '…' : ''}`,
          observation:
            `【来源对话】${conversationTitle}\n` +
            `【用户指出问题/偏好】${reqText}\n` +
            (agentAck ? `【处理响应】${agentAck}` : ''),
          source: 'auto_correction',
          confidence: 'confirmed',
          targetHint: hint,
          conversationId,
          conversationTitle,
          tags: ['跨对话自动采集', '用户纠偏'],
          stepKey: `${conversationId}:${stepIdx}`,
          dedupeKey: `transcript_corr|${cleanTitleLine}`
        });
      }
    }
  }

  return results;
}

function readJsonlStepsSafe(filePath, maxBytes = 2 * 1024 * 1024) {
  if (!fs.existsSync(filePath)) return [];
  const st = fs.statSync(filePath);
  let raw = '';
  if (st.size <= maxBytes) {
    raw = fs.readFileSync(filePath, 'utf8');
  } else {
    // 超大会话日志：读取头部 64KB（拿会话标题）+ 尾部 1.5MB（拿最新进展）
    const fd = fs.openSync(filePath, 'r');
    try {
      const headBuf = Buffer.alloc(64 * 1024);
      const headRead = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
      const tailLen = 1536 * 1024;
      const tailBuf = Buffer.alloc(tailLen);
      const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, st.size - tailLen));
      raw =
        headBuf.toString('utf8', 0, headRead) +
        '\n' +
        tailBuf.toString('utf8', 0, tailRead);
    } finally {
      fs.closeSync(fd);
    }
  }

  const steps = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || !t.startsWith('{')) continue;
    try {
      steps.push(JSON.parse(t));
    } catch {}
  }
  return steps;
}

/**
 * 扫描全机近期活跃对话（增量游标控制，毫秒级返回），自动汇入全局共享碎片池
 */
export function collectGlobalFragments(
  store,
  { brainDir = getDefaultBrainDir(), maxConversations = 25, forceRescan = false } = {}
) {
  if (!fs.existsSync(brainDir)) {
    return { scannedConversations: 0, totalTrackedConversations: 0, added: 0, updated: 0 };
  }

  const cursorPath = path.join(store.dataDir, 'transcript_cursors.json');
  let cursors = {};
  if (!forceRescan && fs.existsSync(cursorPath)) {
    try {
      cursors = JSON.parse(fs.readFileSync(cursorPath, 'utf8')) || {};
    } catch {
      cursors = {};
    }
  }

  const convEntries = [];
  for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const tp = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(tp)) continue;
    try {
      const st = fs.statSync(tp);
      convEntries.push({
        conversationId: d.name,
        transcriptPath: tp,
        mtimeMs: st.mtimeMs,
        size: st.size
      });
    } catch {}
  }

  // 按最近活跃时间排序，优先扫描最活跃的 maxConversations 个对话
  convEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const candidates = convEntries.slice(0, maxConversations);

  let scannedConversations = 0;
  let added = 0;
  let updated = 0;

  for (const item of candidates) {
    const prev = cursors[item.conversationId];
    if (prev?.ignored) continue;
    if (!forceRescan && prev && prev.size === item.size && prev.mtimeMs === item.mtimeMs) {
      continue;
    }

    const steps = readJsonlStepsSafe(item.transcriptPath);
    scannedConversations++;

    if (steps.length === 0) continue;
    if (isIgnoredConversation(steps)) {
      cursors[item.conversationId] = {
        ignored: true,
        mtimeMs: item.mtimeMs,
        size: item.size,
        updatedAt: new Date().toISOString()
      };
      continue;
    }

    const title = prev?.title || deriveConversationTitle(steps, item.conversationId);
    const startIdx = !forceRescan && prev?.lastArrayLen ? Math.max(0, prev.lastArrayLen - 2) : 0;

    const extracted = extractFragmentsFromSteps({
      steps,
      startIndex: startIdx,
      conversationId: item.conversationId,
      conversationTitle: title,
      maxPerConversation: 4
    });

    for (const fragInput of extracted) {
      const res = store.addFragment(fragInput);
      if (res.skippedDuplicateStep) continue;
      if (res.deduplicated) updated++;
      else added++;
    }

    cursors[item.conversationId] = {
      ignored: false,
      title,
      mtimeMs: item.mtimeMs,
      size: item.size,
      lastArrayLen: steps.length,
      updatedAt: new Date().toISOString()
    };
  }

  atomicWriteJson(cursorPath, cursors);
  const trackedCount = Object.values(cursors).filter(c => c && !c.ignored).length;

  return {
    scannedConversations,
    totalTrackedConversations: Math.max(trackedCount, convEntries.length),
    added,
    updated
  };
}

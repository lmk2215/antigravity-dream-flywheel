#!/usr/bin/env node
/**
 * PostToolUse 钩子：零 Token 嗅探「工具调用报错 -> 同会话修复重试成功」序列
 * 严格遵循 protojson 输出契约：始终输出 {}\n 并 fail-open
 */
import { FlywheelStore } from '../core/store.mjs';

const EMPTY_OK = '{}\n';

function readStdin(timeoutMs = 1500) {
  return new Promise(resolve => {
    let buf = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(buf);
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      buf += chunk;
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

function summarizeArgs(toolName, args = {}) {
  if (!args || typeof args !== 'object') return toolName;
  if (toolName === 'run_command' && args.CommandLine) {
    return `CommandLine: ${String(args.CommandLine).slice(0, 360)}`;
  }
  if (args.Path) {
    return `Path: ${args.Path}`;
  }
  try {
    return JSON.stringify(args).slice(0, 360);
  } catch {
    return toolName;
  }
}

async function main() {
  try {
    if (process.env.ANTIGRAVITY_PARENT_CONVERSATION_ID) {
      process.stdout.write(EMPTY_OK);
      return;
    }

    const raw = await readStdin(1500);
    if (!raw.trim()) {
      process.stdout.write(EMPTY_OK);
      return;
    }

    const payload = JSON.parse(raw);
    const lastInput = String(payload.lastUserInput || '');
    // 跳过做梦后台会话自身，避免自我递归捕获
    if (lastInput.includes('[DREAM_FLYWHEEL_SESSION]')) {
      process.stdout.write(EMPTY_OK);
      return;
    }

    const toolName = String(payload.toolCall?.name || '').trim();
    // 跳过飞轮自身的工具调用
    if (!toolName || toolName.includes('flywheel') || toolName.startsWith('app_')) {
      process.stdout.write(EMPTY_OK);
      return;
    }

    const store = new FlywheelStore();
    const workspacePath = Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0
      ? payload.workspacePaths[0]
      : payload.cwd || '';

    store.recordHookToolEvent({
      conversationId: payload.conversationId || '',
      toolName,
      argsSummary: summarizeArgs(toolName, payload.toolCall?.args),
      errorText: payload.error ? String(payload.error) : '',
      workspacePath
    });
  } catch {
    // 严格 fail-open，绝不阻塞主流程
  }
  process.stdout.write(EMPTY_OK);
}

main();

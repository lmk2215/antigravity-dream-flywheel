#!/usr/bin/env node
/**
 * Stop 钩子：任意对话每轮回复结束时，立即触发一次全局跨对话增量采集，将本轮及近期其他会话产生的细小踩坑/纠偏汇入全局共享碎片池
 * 严格遵循 StopHookResult protojson 契约：输出 {"decision":"allow"}\n
 */
import { collectGlobalFragments } from '../core/collector.mjs';
import { FlywheelStore } from '../core/store.mjs';

const ALLOW_STOP = '{"decision":"allow"}\n';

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

async function main() {
  try {
    if (process.env.ANTIGRAVITY_PARENT_CONVERSATION_ID) {
      process.stdout.write(ALLOW_STOP);
      return;
    }

    const raw = await readStdin(1500);
    if (!raw.trim()) {
      process.stdout.write(ALLOW_STOP);
      return;
    }

    const payload = JSON.parse(raw);
    const lastInput = String(payload.lastUserInput || '');
    if (lastInput.includes('[DREAM_FLYWHEEL_SESSION]')) {
      process.stdout.write(ALLOW_STOP);
      return;
    }

    const store = new FlywheelStore();
    collectGlobalFragments(store, { maxConversations: 15 });
  } catch {
    // 严格 fail-open
  }
  process.stdout.write(ALLOW_STOP);
}

main();

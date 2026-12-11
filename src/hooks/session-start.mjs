#!/usr/bin/env node
/**
 * SessionStart 钩子：新开对话首屏零 Token 轻提示
 * 仅当存在待确认合并的新「成果」时，通过 metadata.user_markdown 向用户渲染一行纯前端提示（systemMessage 为空字符串，模型完全不可见，0 Token 消耗）
 */
import { FlywheelStore } from '../core/store.mjs';

const EMPTY_OK = '{}\n';

function readStdin(timeoutMs = 1200) {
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
      process.stdout.write(EMPTY_OK);
      return;
    }

    const raw = await readStdin(1200);
    if (raw.trim()) {
      const payload = JSON.parse(raw);
      const lastInput = String(payload.lastUserInput || '');
      if (lastInput.includes('[DREAM_FLYWHEEL_SESSION]')) {
        process.stdout.write(EMPTY_OK);
        return;
      }
    }

    const store = new FlywheelStore();
    const summary = store.readSummaryFast();
    const pending = Number(summary?.pendingOutcomes || 0);

    if (pending > 0) {
      const notice =
        `> ✨ **梦境飞轮**：后台做梦已提炼出 **${pending} 项** 技能提升成果待审阅，可在对话右侧边栏 **「+ ➔ 梦境飞轮 ➔ 成果」** 查看详细影响评估并确认合并。`;

      const out = {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: '',
              metadata: {
                user_markdown: notice
              }
            }
          }
        ]
      };
      process.stdout.write(JSON.stringify(out) + '\n');
      return;
    }
  } catch {
    // 严格 fail-open
  }
  process.stdout.write(EMPTY_OK);
}

main();

#!/usr/bin/env node
/**
 * 一键构建并部署「梦境飞轮」(dream-flywheel) 插件与每日定时做梦 Sidecar 配置
 * 1. 执行 build.mjs 生成最新单文件 plugin-template/ui/app.html
 * 2. 同步纯净运行态文件至 ~/.gemini/config/plugins/dream-flywheel/
 * 3. 生成/更新 ~/.gemini/config/sidecars/dream-flywheel-daily/sidecar.json
 * 4. 若当前位于 Antigravity 终端环境，通知 Language Server 热刷新 MCP 服务
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectGlobalFragments } from '../src/core/collector.mjs';
import { FlywheelStore } from '../src/core/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const PLUGIN_ID = 'dream-flywheel';
const CONFIG_DIR = path.join(os.homedir(), '.gemini', 'config');
const TARGET_PLUGIN_DIR = path.join(CONFIG_DIR, 'plugins', PLUGIN_ID);
const TARGET_SIDECAR_FILE = path.join(CONFIG_DIR, 'sidecars', 'dream-flywheel-daily', 'sidecar.json');

function copyDirRecursive(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

function normSlash(p) {
  return p.replace(/\\/g, '/');
}

async function tryRefreshMcpServer() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return false;

  try {
    const res = await fetch(
      `http://${addr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': csrf
        },
        body: JSON.stringify({ serverName: 'dream-flywheel_flywheel' })
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

async function main() {
  // 1. 构建单文件前端 HTML
  execFileSync(process.execPath, [path.join(__dirname, 'build.mjs')], {
    stdio: 'inherit',
    cwd: ROOT
  });

  // 2. 部署运行态插件包（零 node_modules 依赖，极速启动）
  fs.mkdirSync(TARGET_PLUGIN_DIR, { recursive: true });
  copyDirRecursive(path.join(ROOT, 'plugin-template'), TARGET_PLUGIN_DIR);
  copyDirRecursive(path.join(ROOT, 'src', 'core'), path.join(TARGET_PLUGIN_DIR, 'src', 'core'));
  copyDirRecursive(path.join(ROOT, 'src', 'server'), path.join(TARGET_PLUGIN_DIR, 'src', 'server'));
  copyDirRecursive(path.join(ROOT, 'src', 'hooks'), path.join(TARGET_PLUGIN_DIR, 'src', 'hooks'));
  copyDirRecursive(path.join(ROOT, 'src', 'sidecar'), path.join(TARGET_PLUGIN_DIR, 'src', 'sidecar'));

  console.log(`[deploy] 插件运行包已部署至: ${TARGET_PLUGIN_DIR}`);

  // 2.5 立即执行一次全机跨对话历史轨迹初始化采集，确保打开面板即可看到全机近期对话的真实碎片
  const prodStore = new FlywheelStore();
  const initSync = collectGlobalFragments(prodStore, { maxConversations: 25 });
  console.log(
    `[deploy] 全机跨对话碎片池同步完成: 连通 ${initSync.totalTrackedConversations} 个会话，本次扫描 ${initSync.scannedConversations} 个会话，新增 ${initSync.added} 条碎片，归并 ${initSync.updated} 条`
  );

  // 3. 生成每日 09:00 智能定检做梦定时自动化 sidecar.json（不私自开启，由用户在 Automations 面板启用）
  const skillMdPosix = normSlash(
    path.join(TARGET_PLUGIN_DIR, 'skills', 'dream-consolidator', 'SKILL.md')
  );
  const globalSkillsPosix = normSlash(path.join(CONFIG_DIR, 'skills'));
  const pluginDirPosix = normSlash(TARGET_PLUGIN_DIR);

  const accessGrants = [
    'mcp(dream-flywheel_flywheel/flywheel_dream_preflight)',
    'mcp(dream-flywheel_flywheel/flywheel_mark_fragment)',
    'mcp(dream-flywheel_flywheel/flywheel_submit_outcome)',
    `read_file(${pluginDirPosix})`,
    `read_file(${globalSkillsPosix})`
  ];

  // 动态按本地已启用的源码母版路由追加只读检视权限，不在仓库硬编码任何个人路径
  const localState = prodStore.loadState();
  for (const route of localState.routes || []) {
    if (route?.enabled && route?.sourceDir && fs.existsSync(route.sourceDir)) {
      const grant = `read_file(${normSlash(path.resolve(route.sourceDir))})`;
      if (!accessGrants.includes(grant)) {
        accessGrants.push(grant);
      }
    }
  }

  const dailyPrompt =
    `[DREAM_FLYWHEEL_SESSION] 请先读取并激活做梦整合技能 ${skillMdPosix}，执行每日知识飞轮定检做梦：` +
    `第一步调用 flywheel_dream_preflight（force 设为 false），若返回 shouldDream 为 false 请立即结束会话（零额外消耗）；` +
    `若返回 shouldDream 为 true，请按技能五步规范完成碎片真伪分级、读取目标技能真实路径（遵守源码母版映射）、设计防膨胀分层补丁与五维影响评估，` +
    `并通过 flywheel_submit_outcome 将提案提交至右侧边栏「成果」页面待用户确认合并（严禁直接修改任何目标技能文件）。`;

  const sidecarConfig = {
    builtin: 'schedule',
    args: [
      'CRON_TZ=Asia/Shanghai 0 9 * * *',
      'agentapi',
      'new-conversation',
      '--',
      dailyPrompt
    ],
    restart_policy: 'always',
    display_name: '梦境飞轮每日智能定检做梦',
    description:
      '每天早上 09:00 (Asia/Shanghai) 自动检查梦境飞轮碎片池；未达阈值零消耗秒退，达标则在后台提炼技能升级提案至右侧边栏「成果」页待手动确认合并。',
    agent_permissions: {
      access_grants: accessGrants
    }
  };

  fs.mkdirSync(path.dirname(TARGET_SIDECAR_FILE), { recursive: true });
  fs.writeFileSync(TARGET_SIDECAR_FILE, JSON.stringify(sidecarConfig, null, 2) + '\n', 'utf8');
  console.log(`[deploy] 每日定时做梦配置已生成: ${TARGET_SIDECAR_FILE}`);

  // 4. 尝试通知运行中的 Language Server 热重载 MCP 服务
  const refreshed = await tryRefreshMcpServer();
  console.log(`[deploy] MCP 服务热刷新通知: ${refreshed ? '已送达' : '待下次会话自动挂载'}`);
}

main().catch(err => {
  console.error('[deploy] 部署失败:', err);
  process.exit(1);
});

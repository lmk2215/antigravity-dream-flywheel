#!/usr/bin/env node
/**
 * 梦境飞轮全局守护 Sidecar (hub.mjs)
 * 1. 每 25 秒增量扫描全机 ~/.gemini/antigravity/brain/ 下所有对话轨迹，将细小踩坑与用户纠偏自动汇入全局唯一碎片池
 * 2. 接收来自 MCP Server 的本机回环鉴权请求 (/trigger-dream)，使用宿主注入的官方 ConversationService 或 agentapi 在后台拉起全局独立做梦会话
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectGlobalFragments } from '../core/collector.mjs';
import { atomicWriteJson, FlywheelStore } from '../core/store.mjs';

export async function launchDreamConversationOfficial({
  prompt,
  title = '🌙 梦境飞轮 · 后台知识消化',
  env = process.env
} = {}) {
  const lsAddr = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const agentApiExe = String(env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();

  // 通道 1：优先调用官方 documented ConversationService/CreateConversation HTTP+JSON API
  if (lsAddr && csrfToken) {
    try {
      const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/CreateConversation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken
        },
        body: JSON.stringify({
          title,
          tags: ['dream-flywheel'],
          prompt: [{ text: prompt }]
        }),
        signal: AbortSignal.timeout(6000)
      });
      if (res.ok) {
        const data = await res.json();
        const convId = data?.conversation?.id || data?.id || '';
        return {
          ok: true,
          via: 'ConversationService',
          conversationId: convId
        };
      }
    } catch {
      // 回退至 agentapi
    }
  }

  // 通道 2：调用宿主官方注入的 ANTIGRAVITY_AGENTAPI_EXE (agentapi new-conversation -- <prompt>)
  if (agentApiExe && lsAddr) {
    return await new Promise(resolve => {
      let settled = false;
      try {
        const child = spawn(agentApiExe, ['agentapi', 'new-conversation', '--', prompt], {
          env,
          windowsHide: true,
          stdio: 'ignore'
        });
        child.once('error', err => {
          if (settled) return;
          settled = true;
          resolve({ ok: false, code: 'spawn_error', error: err.message });
        });
        // 成功拉起 450ms 未报错即视为已在后台启动，避免阻塞前端 UI 等待整场做梦结束
        setTimeout(() => {
          if (settled) return;
          settled = true;
          child.unref?.();
          resolve({ ok: true, via: 'agentapi', conversationId: '' });
        }, 450);
      } catch (err) {
        if (!settled) {
          settled = true;
          resolve({ ok: false, code: 'spawn_exception', error: err?.message || String(err) });
        }
      }
    });
  }

  return {
    ok: false,
    code: 'official_env_unavailable',
    error: '当前进程未获取到 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_AGENTAPI_EXE'
  };
}

function readBodyJson(req, maxBytes = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > maxBytes) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export function startHubDaemon({ dataDir = '' } = {}) {
  const store = new FlywheelStore(dataDir);
  const token = crypto.randomBytes(24).toString('hex');
  const runtimePath = path.join(store.dataDir, 'hub-runtime.json');

  // 启动即刻做一次全机跨对话增量收集
  try {
    collectGlobalFragments(store);
  } catch {}

  // 每 25 秒后台静默增量同步所有对话的新碎片
  const pollTimer = setInterval(() => {
    try {
      collectGlobalFragments(store);
    } catch {}
  }, 25_000);
  pollTimer.unref?.();

  const server = http.createServer(async (req, res) => {
    const auth = String(req.headers.authorization || '');
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          id: 'dream-flywheel-hub',
          hasLsEnv: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && (process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.ANTIGRAVITY_AGENTAPI_EXE))
        })
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/trigger-dream') {
      try {
        const body = await readBodyJson(req);
        try {
          collectGlobalFragments(store);
        } catch {}
        const result = await launchDreamConversationOfficial({
          prompt: String(body.prompt || ''),
          title: String(body.title || '🌙 梦境飞轮 · 后台知识消化')
        });
        res.writeHead(result.ok ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    atomicWriteJson(runtimePath, {
      pid: process.pid,
      port: addr.port,
      token,
      startedAt: new Date().toISOString()
    });
  });

  const cleanup = () => {
    clearInterval(pollTimer);
    try {
      if (fs.existsSync(runtimePath)) {
        const cur = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
        if (cur?.pid === process.pid) fs.unlinkSync(runtimePath);
      }
    } catch {}
    process.exit(0);
  };

  process.once('SIGTERM', cleanup);
  process.once('SIGINT', cleanup);

  return server;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  startHubDaemon();
}

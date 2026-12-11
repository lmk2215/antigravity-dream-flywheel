#!/usr/bin/env node
/**
 * 向本地 Antigravity Language Server 查询 dream-flywheel 插件挂载状态摘要
 */
async function checkPluginRegistered() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  const res = await fetch(
    `http://${addr}/exa.language_server_pb.LanguageServerService/GetAllPlugins`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': csrf
      },
      body: JSON.stringify({})
    }
  );
  if (!res.ok) {
    throw new Error(`GetAllPlugins HTTP ${res.status}`);
  }
  const data = await res.json();
  const list = Array.isArray(data.plugins) ? data.plugins : [];
  const target = list.find(
    p => p.name === 'dream-flywheel' || String(p.path || '').replace(/\\/g, '/').endsWith('/dream-flywheel')
  );
  if (!target) {
    console.log(JSON.stringify({ registered: false, totalPlugins: list.length }, null, 2));
    process.exit(1);
  }
  const summary = {
    registered: true,
    name: target.name,
    displayName: target.displayName,
    dir: String(target.path || '').replace(/\\/g, '/').split('/').pop(),
    disabled: Boolean(target.disabled),
    isGlobal: Boolean(target.isGlobal),
    skills: (target.skills || []).map(s => s.name),
    rules: (target.rules || []).map(r => r.absolutePath),
    hasHooks: Boolean(target.hooksJson && target.hooksJson.length > 0),
    mcpServers: (target.mcpServers || []).map(m => m.name)
  };
  console.log(JSON.stringify(summary, null, 2));
}

checkPluginRegistered().catch(err => {
  console.error('核验失败:', err.message);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * 将 src/ui/app.mjs + @modelcontextprotocol/ext-apps + styles.css 内联打包为单文件自包含 HTML
 * 零外部网络请求，完全满足 Antigravity MCP App 默认严格 CSP (default-src 'none')
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function ensureEsbuildReady() {
  try {
    const esbuild = await import('esbuild');
    await esbuild.transform('const x = 1;', { loader: 'js' });
    return esbuild;
  } catch {
    const installScript = path.join(ROOT, 'node_modules', 'esbuild', 'install.js');
    if (fs.existsSync(installScript)) {
      execFileSync(process.execPath, [installScript], { stdio: 'inherit', cwd: ROOT });
    }
    return await import('esbuild');
  }
}

async function buildAppHtml() {
  const esbuild = await ensureEsbuildReady();
  const entryJs = path.join(ROOT, 'src', 'ui', 'app.mjs');
  const cssPath = path.join(ROOT, 'src', 'ui', 'styles.css');
  const htmlTplPath = path.join(ROOT, 'src', 'ui', 'index.html');
  const outHtmlPath = path.join(ROOT, 'plugin-template', 'ui', 'app.html');

  const bundleResult = await esbuild.build({
    entryPoints: [entryJs],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    write: false,
    legalComments: 'none'
  });

  const jsCode = bundleResult.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const cssCode = fs.readFileSync(cssPath, 'utf8');
  const tpl = fs.readFileSync(htmlTplPath, 'utf8');

  // 使用函数替换避免压缩 JS 中的 $& / $$ 触发正则特殊替换损坏代码
  const finalHtml = tpl
    .replace('/*__INLINE_CSS__*/', () => cssCode)
    .replace('/*__INLINE_JS__*/', () => jsCode);

  fs.mkdirSync(path.dirname(outHtmlPath), { recursive: true });
  fs.writeFileSync(outHtmlPath, finalHtml, 'utf8');

  const kb = (Buffer.byteLength(finalHtml, 'utf8') / 1024).toFixed(1);
  console.log(`[build] 单文件 MCP App UI 构建完成: ${outHtmlPath} (${kb} KiB)`);
}

buildAppHtml().catch(err => {
  console.error('[build] 构建失败:', err);
  process.exit(1);
});

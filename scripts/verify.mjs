#!/usr/bin/env node
/**
 * 梦境飞轮 (dream-flywheel) 10 项全链路端到端回归自检脚本
 * 使用独立临时沙盒目录验证，绝不污染真实生产技能文件或用户正式飞轮库
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FlywheelStore } from '../src/core/store.mjs';
import { collectGlobalFragments } from '../src/core/collector.mjs';
import { APP_RESOURCE_URI, DreamFlywheelMcpServer } from '../src/server/mcp-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function runHookProcess(scriptRelPath, stdinObj, envOverrides = {}) {
  const scriptPath = path.join(ROOT, scriptRelPath);
  const res = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(stdinObj),
    encoding: 'utf8',
    env: {
      ...process.env,
      ...envOverrides
    },
    timeout: 5000
  });
  assert.equal(res.status, 0, `钩子 ${scriptRelPath} 退出码异常: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

async function runVerification() {
  process.env.DREAM_FLYWHEEL_DISABLE_AUTO_COLLECT = '1';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-flywheel-verify-'));
  const dataDir = path.join(tmpRoot, 'plugin_data');
  const fakeMasterDir = path.join(tmpRoot, 'fake_master_skill');
  fs.mkdirSync(fakeMasterDir, { recursive: true });

  const initialSkillContent = [
    '---',
    'name: demo-workflow-skill',
    'description: 测试用自动化工艺工作流技能',
    '---',
    '',
    '# 文档导出核心流程',
    '',
    '## 编号规则',
    '- 默认读取订单号作为文档编号。',
    ''
  ].join('\n');
  const targetSkillFile = path.join(fakeMasterDir, 'SKILL.md');
  fs.writeFileSync(targetSkillContentPath(fakeMasterDir), initialSkillContent, 'utf8');

  function targetSkillContentPath(dir) {
    return path.join(dir, 'SKILL.md');
  }

  try {
    const store = new FlywheelStore(dataDir);
    const htmlPath = path.join(ROOT, 'plugin-template', 'ui', 'app.html');
    assert.ok(fs.existsSync(htmlPath), '单文件 UI app.html 必须已构建存在');

    const server = new DreamFlywheelMcpServer({
      dataDir,
      appHtmlPath: htmlPath
    });

    // 1. 验证 MCP 协议握手与 UI 资源声明
    const initResp = await server.dispatchRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' }
    });
    assert.ok(initResp.result.capabilities.resources, '必须声明 resources capability');
    assert.ok(initResp.result.capabilities.tools, '必须声明 tools capability');

    const resRead = await server.dispatchRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: APP_RESOURCE_URI }
    });
    const htmlContent = resRead.result.contents[0];
    assert.equal(htmlContent.mimeType, 'text/html;profile=mcp-app');
    assert.ok(htmlContent.text.length > 10_000, '单文件内联 UI HTML 应包含完整打包脚本');
    assert.ok(!htmlContent.text.includes('/*__INLINE_JS__*/'), '内联占位符必须已被完全替换');
    console.log('✅ [1/10] MCP App 资源握手与单文件 HTML 自包含核验通过');

    // 2. 验证凭证硬拦截与临时沙盒 UUID 路径剥离
    const jotResp = await server.handleToolCall('flywheel_jot', {
      title: '调试接口带 sk-proj-AbCdEfGhIjKlMnOpQrSt123456 报错',
      observation:
        '使用 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload 访问失败，临时文件位于 C:\\Users\\devuser\\.gemini\\antigravity\\brain\\8112ebce-2f40-4658-a522-a18ffd8a9b62\\scratch\\tmp.py',
      targetHint: 'demo-workflow-skill',
      confidence: 'tentative'
    });
    const frag1 = jotResp.structuredContent.fragment;
    assert.ok(!frag1.title.includes('sk-proj-'), 'API Key 必须被硬脱敏剥离');
    assert.ok(frag1.observation.includes('[REDACTED_TOKEN]'), 'Bearer Token 必须被掩码');
    assert.ok(frag1.observation.includes('<ArtifactDir>'), '会话沙盒 UUID 路径必须被泛化');
    console.log('✅ [2/10] 入库凭证硬剥离与临时沙盒路径泛化核验通过');

    // 3. 验证观察池复现自动晋升 (incubating -> 复现第 2 次 -> 自动晋升回 inbox)
    await server.handleToolCall('flywheel_mark_fragment', {
      fragmentId: frag1.id,
      status: 'incubating',
      dreamNote: '首次偶发，暂入观察池'
    });
    const jotRepeat = await server.handleToolCall('flywheel_jot', {
      title: '调试接口带 sk-proj-AbCdEfGhIjKlMnOpQrSt123456 报错',
      observation: '第二次复现同类现象',
      targetHint: 'demo-workflow-skill'
    });
    assert.equal(jotRepeat.structuredContent.deduplicated, true);
    assert.equal(jotRepeat.structuredContent.promoted, true);
    assert.equal(jotRepeat.structuredContent.fragment.status, 'inbox');
    assert.equal(jotRepeat.structuredContent.fragment.occurrences, 2);
    console.log('✅ [3/10] 碎片指纹防重与观察池复现自动催熟晋升核验通过');

    // 4. 验证 PostToolUse 钩子零 Token 捕获「报错 -> 修复重试」序列及防递归
    const envWithData = { DREAM_FLYWHEEL_DATA_DIR: dataDir };
    const hookOut1 = runHookProcess(
      'src/hooks/post-tool-use.mjs',
      {
        conversationId: 'conv_test_001',
        lastUserInput: '帮我查一下目录',
        toolCall: { name: 'run_command', args: { CommandLine: 'dir && echo ok' } },
        error: '标记“&&”不是此版本中的有效语句分隔符'
      },
      envWithData
    );
    assert.deepEqual(hookOut1, {}, 'PostToolUse 必须输出严格空对象 {}');

    const hookOut2 = runHookProcess(
      'src/hooks/post-tool-use.mjs',
      {
        conversationId: 'conv_test_001',
        lastUserInput: '帮我查一下目录',
        toolCall: { name: 'run_command', args: { CommandLine: 'dir; if ($?) { echo ok }' } }
      },
      envWithData
    );
    assert.deepEqual(hookOut2, {});
    const afterHookState = store.loadState();
    assert.ok(
      afterHookState.fragments.some(f => f.source === 'hook_retry'),
      '报错后成功恢复应自动生成 hook_retry 碎片'
    );

    // 验证带 [DREAM_FLYWHEEL_SESSION] 的后台做梦会话不会自我递归捕获
    const beforeCount = store.loadState().fragments.length;
    runHookProcess(
      'src/hooks/post-tool-use.mjs',
      {
        conversationId: 'conv_dream_bg',
        lastUserInput: '[DREAM_FLYWHEEL_SESSION] 开始做梦',
        toolCall: { name: 'run_command', args: { CommandLine: 'bad_cmd' } },
        error: 'fail'
      },
      envWithData
    );
    assert.equal(store.loadState().fragments.length, beforeCount, '做梦后台会话自身严禁被钩子递归捕获');
    console.log('✅ [4/10] PostToolUse 钩子报错配对捕获与防递归契约核验通过');

    // 5. 验证做梦前置守门员省额度逻辑 (2 条未标星 < 默认阈值 5 条 -> 跳过；force=true -> 放行)
    const gateAuto = await server.handleToolCall('flywheel_dream_preflight', { force: false });
    assert.equal(gateAuto.structuredContent.shouldDream, false, '未满阈值时自动定检应零消耗跳过');
    const gateForce = await server.handleToolCall('flywheel_dream_preflight', { force: true });
    assert.equal(gateForce.structuredContent.shouldDream, true, '手动强制做梦应正常放行并返回完整上下文');
    console.log('✅ [5/10] 每日定检省额度守门员与强制做梦放行核验通过');

    // 6. 验证源码母版目录路由重定向与公开/私有分级合规审计
    await server.handleToolCall('app_save_route', {
      targetSkill: 'demo-workflow-skill',
      displayName: '自动化工作流技能 (源码母版映射)',
      enabled: true,
      privacyLevel: 'public', // 先故意设为 public 测试客户企业名预警
      sourceDir: fakeMasterDir,
      postMergeLabel: '构建分发包',
      postMergeCommand: 'echo build-release'
    });

    const submitResp = await server.handleToolCall('flywheel_submit_outcome', {
      title: '补充 PI 号优先作为编号与边缘版式下沉',
      category: 'gotcha_sink',
      scope: 'global',
      targetSkill: 'demo-workflow-skill',
      targetDisplayName: '自动化工作流技能',
      rationale: '日常处理中多次遇到含外部编号的订单，且特定客户版式特例宜下沉至 references 避免主文件膨胀。',
      sourceFragmentIds: [frag1.id],
      patches: [
        {
          relativePath: 'SKILL.md',
          operation: 'replace',
          targetSnippet: '## 编号规则\n- 默认读取订单号作为文档编号。',
          replacementSnippet:
            '## 编号规则\n- 优先读取外部参考编号作为文档编号，缺失时回退读取订单号（边缘版式见 `references/gotchas.md`）。'
        },
        {
          relativePath: 'references/gotchas.md',
          operation: 'create_or_append',
          replacementSnippet: '# 边缘版式备忘\n\n- 示例科技有限公司表单的参考编号位于表头右上角第三格。'
        }
      ],
      impact: {
        behaviorChange: '遇到外部表单时自动优先提取参考编号，减少人工二次修正。',
        affectedScope: '仅影响文档编号提取分支。',
        conflictAndRisk: '向后兼容常规订单，低风险可一键回滚。',
        riskLevel: 'low'
      }
    });

    const submitted = submitResp.structuredContent.outcome;
    assert.equal(submitResp.structuredContent.canApplyCleanly, true, '补丁磁盘预演必须一次干净通过');
    assert.equal(submitted.isRedirected, true, '必须识别命中源码母版重定向');
    assert.equal(submitted.patches[0].resolvedPath, targetSkillFile, '写入路径必须指向重定向后的源码母版');
    assert.equal(
      submitted.impact.compliance.status,
      'warn',
      '公开技能包含具体有限公司名称时必须触发公开脱敏黄灯提醒'
    );

    // 切换回 private 本地私有属性，验证客户版式规律在私有技能中合规放行 (pass)
    await server.handleToolCall('app_save_route', {
      targetSkill: 'demo-workflow-skill',
      displayName: '自动化工作流技能 (源码母版映射)',
      enabled: true,
      privacyLevel: 'private',
      sourceDir: fakeMasterDir,
      postMergeLabel: '构建分发包',
      postMergeCommand: 'echo build-release'
    });
    const dashAfterPrivacy = (await server.handleToolCall('app_get_dashboard', {})).structuredContent;
    const refreshedOut = dashAfterPrivacy.outcomes.find(o => o.id === submitted.id);
    assert.equal(refreshedOut.impact.compliance.status, 'pass', '本地私有技能保留客户版式规律应合规通过');
    assert.equal(fs.readFileSync(targetSkillFile, 'utf8'), initialSkillContent, '做梦提交成果阶段严禁修改磁盘原文件');
    console.log('✅ [6/10] 源码母版重定向、零静默篡改与公开/私有分级合规审计核验通过');

    // 7. 验证 SessionStart 钩子 0-Token 纯前端轻提示契约
    const sessionStartOut = runHookProcess(
      'src/hooks/session-start.mjs',
      { conversationId: 'conv_new_day' },
      envWithData
    );
    const injectedSys = sessionStartOut.injectSteps?.[0]?.systemMessage;
    assert.ok(injectedSys, '存在待审成果时 SessionStart 应返回 injectSteps');
    assert.equal(injectedSys.systemMessage, '', '发给模型的 systemMessage 必须为空字符串 (0 Token 消耗)');
    assert.ok(
      injectedSys.metadata?.user_markdown?.includes('1 项'),
      'user_markdown 必须包含待审成果数量提示'
    );
    console.log('✅ [7/10] SessionStart 新对话首屏 0-Token 纯前端轻提示契约核验通过');

    // 8. 验证 UI 在线直接改字微调与实时 Unified Diff 重算
    const editedPatches = JSON.parse(JSON.stringify(refreshedOut.patches));
    editedPatches[0].replacementSnippet =
      '## 编号规则\n- 【经用户微调】优先采用外部参考编号，缺失时回退至订单号（详见 `references/gotchas.md`）。';
    const updateResp = await server.handleToolCall('app_update_outcome', {
      id: submitted.id,
      patches: editedPatches
    });
    const updatedOut = updateResp.structuredContent.outcomes.find(o => o.id === submitted.id);
    assert.equal(updatedOut.canApplyCleanly, true);
    assert.ok(
      updatedOut.patchPreviews[0].hunks[0].lines.some(
        l => l.type === 'add' && l.text.includes('【经用户微调】')
      ),
      '在线微调后 Unified Diff Hunks 必须实时反映用户修改内容'
    );
    console.log('✅ [8/10] UI 成果详情页在线微调与实时 Unified Diff 预览核验通过');

    // 9. 验证手动点击「确认合并」所见即所得原子写入与后置动作返回
    const mergeResp = await server.handleToolCall('app_merge_outcome', {
      outcomeId: submitted.id
    });
    const mr = mergeResp.structuredContent.mergeResult;
    assert.equal(mr.merged, true);
    assert.ok(mr.snapshotId.startsWith('snap_'));
    assert.equal(mr.postMergeAction?.label, '构建分发包', '应返回源码母版绑定的合并后置动作');

    const diskSkillAfterMerge = fs.readFileSync(targetSkillFile, 'utf8');
    const diskGotchaPath = path.join(fakeMasterDir, 'references', 'gotchas.md');
    assert.ok(diskSkillAfterMerge.includes('【经用户微调】优先采用外部参考编号'), '主 SKILL.md 必须精确写入微调后内容');
    assert.ok(fs.existsSync(diskGotchaPath), '下沉文件 references/gotchas.md 必须自动创建');
    console.log('✅ [9/10] 手动确认合并多文件原子写入与后置构建钩子联动核验通过');

    // 10. 验证外部脏修改冲突保护与 SHA-256 快照一键无损回滚
    fs.appendFileSync(targetSkillFile, '\n<!-- 模拟合并后外部手工新增内容 -->\n', 'utf8');
    const dirtyRb = await server.handleToolCall('app_rollback_merge', {
      snapshotId: mr.snapshotId,
      force: false
    });
    assert.equal(dirtyRb.structuredContent.rollbackResult.dirtyConflict, true, '外部修改后默认回滚必须拦截提醒防误覆盖');

    const forceRb = await server.handleToolCall('app_rollback_merge', {
      snapshotId: mr.snapshotId,
      force: true
    });
    assert.equal(forceRb.structuredContent.rollbackResult.rolledBack, true);
    assert.equal(
      fs.readFileSync(targetSkillFile, 'utf8'),
      initialSkillContent,
      '回滚后主 SKILL.md 必须 100% 字节级还原为合并前原文'
    );
    assert.equal(fs.existsSync(diskGotchaPath), false, '回滚后当初新建的下沉文件必须被干净移除');
    console.log('✅ [10/10] 外部脏修改安全拦截与 SHA-256 快照一键无损回滚核验通过');

    // 11. 验证跨多个独立对话 (conv-alpha 与 conv-beta) 自动提取碎片并归并至同一全局面板池
    const fakeBrainDir = path.join(tmpRoot, 'fake_brain');
    const convADir = path.join(fakeBrainDir, 'conv-alpha-1111', '.system_generated', 'logs');
    const convBDir = path.join(fakeBrainDir, 'conv-beta-2222', '.system_generated', 'logs');
    fs.mkdirSync(convADir, { recursive: true });
    fs.mkdirSync(convBDir, { recursive: true });

    const stepsA = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>处理前端构建与导出脚本</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '尝试执行命令',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'Get-Content big.log' } }]
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'ERROR',
        content: 'Encountered error in step execution: tool call denied by pre-tool hook: [agy-dart protection] un-paged dump'
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '改用 Select-Object -First 30 分页读取',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'Get-Content big.log | Select-Object -First 30' } }]
      }
    ];

    const stepsB = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>清点并整理 GitHub 仓库</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '检查列表',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'Get-Content another.log' } }]
      },
      {
        step_index: 2,
        type: 'GENERIC',
        status: 'ERROR',
        content: 'Encountered error in step execution: tool call denied by pre-tool hook: [agy-dart protection] un-paged dump'
      },
      {
        step_index: 3,
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>不对，这里不应当按单个对话隔离，以后默认应该全局共享同一个池子</USER_REQUEST>'
      }
    ];

    fs.writeFileSync(path.join(convADir, 'transcript.jsonl'), stepsA.map(s => JSON.stringify(s)).join('\n') + '\n');
    fs.writeFileSync(path.join(convBDir, 'transcript.jsonl'), stepsB.map(s => JSON.stringify(s)).join('\n') + '\n');

    const syncRes = collectGlobalFragments(store, { brainDir: fakeBrainDir });
    assert.equal(syncRes.scannedConversations, 2, '应自动扫描全部两个独立会话');
    const allFrags = store.loadState().fragments;
    const crossConvHookFrag = allFrags.find(f => f.source === 'auto_transcript');
    const userCorrFrag = allFrags.find(f => f.source === 'auto_correction');
    assert.ok(crossConvHookFrag, '必须自动提取跨对话工具护栏拦截踩坑碎片');
    assert.equal(crossConvHookFrag.conversationIds.length, 2, '两个不同对话踩同一坑必须合并记录跨 2 个对话复现');
    assert.ok(userCorrFrag && userCorrFrag.conversationTitle.includes('清点并整理 GitHub'), '必须自动提取用户纠偏并标注来源对话标题');
    console.log('✅ [11/11] 跨多独立对话自动采集汇聚、来源对话标注与跨会话复现归并核验通过');

    console.log('\n🎉 全部 11 项全链路端到端验证 100% 通过！');
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

runVerification().catch(err => {
  console.error('❌ 验证失败:', err);
  process.exit(1);
});

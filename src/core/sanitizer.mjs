/**
 * 凭证硬拦截与按技能私密属性分级脱敏扫描引擎
 * 1. 入库硬剥离：强制掩码 API Key、Token、密码及临时会话沙盒 UUID 路径
 * 2. 出库合规审计：根据目标技能 privacyLevel (private / public) 输出合规检查报告
 */

const HARD_SECRET_PATTERNS = [
  {
    type: 'openai_like_key',
    label: 'API 密钥 (sk-...)',
    regex: /\b(sk-[A-Za-z0-9_-]{18,})\b/g,
    replace: '[REDACTED_API_KEY]'
  },
  {
    type: 'gcp_api_key',
    label: 'Google/Gemini API 密钥',
    regex: /\b(AIza[0-9A-Za-z_-]{30,})\b/g,
    replace: '[REDACTED_GCP_KEY]'
  },
  {
    type: 'github_token',
    label: 'GitHub 访问令牌',
    regex: /\b(gh[pousr]_[A-Za-z0-9_]{24,}|github_pat_[A-Za-z0-9_]{24,})\b/g,
    replace: '[REDACTED_GH_TOKEN]'
  },
  {
    type: 'slack_or_bot_token',
    label: '平台令牌 (xox...)',
    regex: /\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
    replace: '[REDACTED_BOT_TOKEN]'
  },
  {
    type: 'bearer_token',
    label: 'Bearer 授权头',
    regex: /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
    replace: '$1[REDACTED_TOKEN]'
  },
  {
    type: 'csrf_token',
    label: '本地会话 CSRF 令牌',
    regex: /(x-codeium-csrf-token["'\s:=]+)[A-Za-z0-9_-]{10,}/gi,
    replace: '$1[REDACTED_CSRF]'
  },
  {
    type: 'kv_secret',
    label: '键值对密钥/密码字段',
    regex: /\b(password|passwd|pwd|secret|api_key|apikey|access_token|refresh_token|client_secret|private_key)(\s*[:=]\s*["']?)([^\s"',;}{]{6,})/gi,
    replace: '$1$2[REDACTED_SECRET]'
  }
];

const EPHEMERAL_PATH_PATTERNS = [
  {
    type: 'brain_conversation_dir',
    label: '会话临时沙盒路径',
    regex: /[A-Za-z]:[\\/][^\s"'`]*?[\\/]\.gemini[\\/]antigravity[\\/]brain[\\/][0-9a-fA-F-]{32,36}(?:[\\/][^\s"'`)]*)?/g,
    replace: '<ArtifactDir>'
  },
  {
    type: 'unix_brain_dir',
    label: 'Unix 会话临时沙盒路径',
    regex: /\/[^\s"'`]*?\/\.gemini\/antigravity\/brain\/[0-9a-fA-F-]{32,36}(?:\/[^\s"'`)]*)?/g,
    replace: '<ArtifactDir>'
  }
];

const PUBLIC_SENSITIVE_PATTERNS = [
  {
    type: 'local_user_path',
    severity: 'warn',
    label: '本机用户专属绝对路径',
    regex: /(?:[A-Za-z]:[\\/]Users[\\/][^\s\\/"'`]+[\\/]|\/Users\/[^\s/"'`]+\/|\/home\/[^\s/"'`]+\/)/g
  },
  {
    type: 'company_entity',
    severity: 'warn',
    label: '疑似具体企业/客户主体名称',
    regex: /[\u4e00-\u9fa5]{2,16}(?:有限公司|股份有限公司|集团|实业|机械厂|阀门厂|管件厂)/g
  },
  {
    type: 'phone_number',
    severity: 'warn',
    label: '疑似手机号码',
    regex: /(?<!\d)1[3-9]\d{9}(?!\d)/g
  },
  {
    type: 'email_address',
    severity: 'warn',
    label: '电子邮箱地址',
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
  },
  {
    type: 'private_ipv4',
    severity: 'warn',
    label: '内网 IPv4 地址',
    regex: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g
  }
];

export function sanitizeIncomingText(input) {
  if (typeof input !== 'string' || !input) {
    return { cleanText: typeof input === 'string' ? input : '', redactedCount: 0, redactionTypes: [] };
  }

  let text = input;
  let redactedCount = 0;
  const types = new Set();

  for (const rule of [...HARD_SECRET_PATTERNS, ...EPHEMERAL_PATH_PATTERNS]) {
    const matches = text.match(rule.regex);
    if (matches && matches.length > 0) {
      redactedCount += matches.length;
      types.add(rule.label);
      text = text.replace(rule.regex, rule.replace);
    }
  }

  return {
    cleanText: text,
    redactedCount,
    redactionTypes: [...types]
  };
}

export function sanitizeFragmentObject(raw = {}) {
  const titleRes = sanitizeIncomingText(raw.title || '');
  const obsRes = sanitizeIncomingText(raw.observation || '');
  const detailRes = sanitizeIncomingText(raw.rawContext || '');

  const types = new Set([
    ...titleRes.redactionTypes,
    ...obsRes.redactionTypes,
    ...detailRes.redactionTypes
  ]);

  return {
    title: titleRes.cleanText.trim(),
    observation: obsRes.cleanText.trim(),
    rawContext: detailRes.cleanText.trim(),
    redactedCount: titleRes.redactedCount + obsRes.redactedCount + detailRes.redactedCount,
    redactionTypes: [...types]
  };
}

/**
 * 审计待合并「成果」补丁内容的脱敏与公开/私有合规性
 * @param {string} combinedPatchText 所有 replacementSnippet 拼接文本
 * @param {'private'|'public'} privacyLevel 目标技能私密属性
 */
export function auditOutcomeCompliance(combinedPatchText = '', privacyLevel = 'private') {
  const text = typeof combinedPatchText === 'string' ? combinedPatchText : '';
  const findings = [];

  for (const rule of HARD_SECRET_PATTERNS) {
    const matches = text.match(rule.regex);
    if (matches && matches.length > 0) {
      findings.push({
        level: 'block',
        label: rule.label,
        count: matches.length,
        sample: '[已隐藏高危明文凭证]'
      });
    }
  }

  if (privacyLevel === 'public') {
    for (const rule of PUBLIC_SENSITIVE_PATTERNS) {
      const matches = text.match(rule.regex);
      if (matches && matches.length > 0) {
        const uniqueSamples = [...new Set(matches)].slice(0, 3);
        findings.push({
          level: 'warn',
          label: rule.label,
          count: matches.length,
          sample: uniqueSamples.join(', ')
        });
      }
    }
  }

  const hasBlock = findings.some(f => f.level === 'block');
  const hasWarn = findings.some(f => f.level === 'warn');

  let status = 'pass';
  let summary =
    privacyLevel === 'public'
      ? '通过公开级脱敏核验：未检出密钥凭证、本机私密路径或具体客户主体名称。'
      : '通过私有技能安全核验：已确保无明文密钥/Token 泄漏，允许保留高价值业务版式与特例规律。';

  if (hasBlock) {
    status = 'block';
    summary = '拦截预警：补丁中疑似包含未剥离的明文密钥/Token，请在合并前在线编辑剔除！';
  } else if (hasWarn) {
    status = 'warn';
    summary = `合规提醒：目标被标记为「公开/通用技能」，但补丁中检出 ${findings.length} 类疑似本机路径或业务专有特征，建议确认是否需泛化处理。`;
  }

  return {
    status,
    privacyLevel,
    summary,
    findings
  };
}

/**
 * 估算中英文混合文本的 Token 数量与行数
 */
export function estimateTokensAndLines(text = '') {
  if (!text) return { lines: 0, tokens: 0, bytes: 0 };
  const normalized = String(text);
  const lines = normalized.split(/\r?\n/).length;
  const bytes = Buffer.byteLength(normalized, 'utf8');
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of normalized) {
    const code = ch.charCodeAt(0);
    if (code >= 0x4e00 && code <= 0x9fff) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  const tokens = Math.max(1, Math.round(cjkCount * 1.35 + otherCount * 0.27));
  return { lines, tokens, bytes };
}

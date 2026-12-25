// 供应商身份 → 角色头像映射与诚实状态判定（单一真相源，客户端镜像保持逐项一致）。
// 规则：
//   1) 明确 providerId/别名 → 角色名；未知/第三方聚合商返回 null，绝不把某家角色图套给另一家。
//   2) ai-quota-24-v3 原生六档（full/healthy/normal/strained/critical/depleted）与统一六档
//      （healthy/calm/strained/exhausted/critical/depleted）严格一对一保序映射。
//   3) 余额是金额不是百分比：未配置用户参考预算且余额 > 0 时保持 amount-only（remainingPercent=null），
//      绝不靠臆造人民币/美元阈值伪造“官方剩余百分比”。
import { clampPercent } from './util.js'

export const EXTRA_CHANNELS = Object.freeze(['kimi', 'grok', 'qwen', 'deepseek', 'opencode', 'openai'])
export const V7_CHARACTERS = Object.freeze(['codex', 'antigravity', 'claude', 'glm'])
export const PROVIDER_CHARACTERS = Object.freeze(['kimi', 'grok', 'qwen', 'deepseek', 'opencode'])

export const UNIFIED_TIERS = Object.freeze(['healthy', 'calm', 'strained', 'exhausted', 'critical', 'depleted'])
export const V3_STATES = Object.freeze(['full', 'healthy', 'normal', 'strained', 'critical', 'depleted'])

/** 统一六档（70/45/25/10/0）→ ai-quota-24-v3 原生六档（由高到低一一对应）。 */
export const TIER_TO_V3_STATE = Object.freeze({
  healthy: 'full',
  calm: 'healthy',
  strained: 'normal',
  exhausted: 'strained',
  critical: 'critical',
  depleted: 'depleted',
})

export const V3_STATE_LABELS = Object.freeze({
  full: '满额',
  healthy: '充足',
  normal: '正常',
  strained: '吃力',
  critical: '将耗尽',
  depleted: '已用完',
})

export const EXTRA_CHANNEL_META = Object.freeze({
  kimi: Object.freeze({
    id: 'kimi',
    name: 'Kimi',
    alias: 'Kimi',
    character: 'kimi',
    order: 40,
    credentialHints: Object.freeze(['KIMI_CODING_API_KEY', 'KIMI_CODE_API_KEY', 'KIMI_API_KEY', 'MOONSHOT_API_KEY']),
    supportsBudget: true,
    defaultCurrency: 'CNY',
  }),
  grok: Object.freeze({
    id: 'grok',
    name: 'Grok',
    alias: 'Grok',
    character: 'grok',
    order: 50,
    credentialHints: Object.freeze(['XAI_MANAGEMENT_API_KEY + XAI_TEAM_ID', 'XAI_API_KEY', 'GROK_API_KEY']),
    supportsBudget: true,
    defaultCurrency: 'USD',
  }),
  qwen: Object.freeze({
    id: 'qwen',
    name: '千问',
    alias: '通义千问',
    character: 'qwen',
    order: 60,
    credentialHints: Object.freeze(['DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'ALIYUN_DASHSCOPE_API_KEY']),
    supportsBudget: false,
    defaultCurrency: 'CNY',
  }),
  deepseek: Object.freeze({
    id: 'deepseek',
    name: 'DeepSeek',
    alias: '大肥鱼',
    character: 'deepseek',
    order: 70,
    credentialHints: Object.freeze(['DEEPSEEK_API_KEY', 'DSH DeepSeek 账号登录']),
    supportsBudget: true,
    defaultCurrency: 'CNY',
  }),
  opencode: Object.freeze({
    id: 'opencode',
    name: 'OpenCode',
    alias: 'OpenCode',
    character: 'opencode',
    order: 80,
    credentialHints: Object.freeze(['OPENCODE_GO_API_KEY', 'OPENCODE_ZEN_API_KEY', 'OPENCODE_API_KEY', 'OPENCODE_CONSOLE_COOKIE + OPENCODE_CONSOLE_ORG_ID（可选，读取 Zen 余额）']),
    supportsBudget: false,
    defaultCurrency: 'USD',
  }),
  openai: Object.freeze({
    id: 'openai',
    name: '龙娘 API',
    alias: '龙娘 API',
    character: 'codex',
    order: 90,
    credentialHints: Object.freeze(['OPENAI_API_KEY', 'OPENAI_SESSION_KEY（读取订阅 API 额度）']),
    supportsBudget: false,
    defaultCurrency: 'USD',
  }),
})

function matchPrefix(id, prefixes) {
  for (const p of prefixes) {
    if (id === p || id.startsWith(p + '-') || id.startsWith(p + '_') || id.startsWith(p + ':') || id.startsWith(p + '/')) {
      return true
    }
  }
  return false
}

/**
 * 将 DSH provider id / 渠道别名映射到唯一角色标识。
 * 返回值仅限 'kimi' | 'grok' | 'qwen' | 'deepseek' | 'codex' | 'antigravity' | 'claude' | 'glm' | null。
 * 未知/聚合商（如 openrouter、siliconflow 等）严格返回 null，绝不把别家角色图套给另一家。
 */
export function resolveProviderCharacter(providerId) {
  if (typeof providerId !== 'string') return null
  const raw = providerId.trim()
  if (!raw) return null
  const lower = raw.toLowerCase()

  // 中文直称别名（精确或前缀）
  if (raw === '通义' || raw === '通义千问' || raw === '千问' || raw === '百炼' || raw.startsWith('通义') || raw.startsWith('千问')) {
    return 'qwen'
  }
  if (raw === '月之暗面') return 'kimi'
  if (raw === '智谱') return 'glm'

  if (matchPrefix(lower, ['kimi', 'moonshot'])) return 'kimi'
  if (matchPrefix(lower, ['grok', 'xai', 'x-ai']) || lower === 'x.ai') return 'grok'
  if (matchPrefix(lower, ['qwen', 'dashscope', 'tongyi', 'bailian', 'aliyun-bailian', 'alibaba-bailian'])) return 'qwen'
  if (matchPrefix(lower, ['deepseek'])) return 'deepseek'
  if (matchPrefix(lower, ['opencode'])) return 'opencode'

  if (matchPrefix(lower, ['codex', 'openai-codex'])) return 'codex'
  if (matchPrefix(lower, ['antigravity', 'gemini'])) return 'antigravity'
  if (matchPrefix(lower, ['claude', 'anthropic'])) return 'claude'
  if (matchPrefix(lower, ['glm', 'bigmodel', 'zhipu', 'zai'])) return 'glm'

  return null
}

/** 将统一六档（或 unknown）映射为 ai-quota-24-v3 原生状态名；未知回退 normal（供灰显，不当 0 或满额）。 */
export function v3StateFromTier(tier) {
  if (typeof tier === 'string' && Object.prototype.hasOwnProperty.call(TIER_TO_V3_STATE, tier)) {
    return TIER_TO_V3_STATE[tier]
  }
  return 'normal'
}

/** 与客户端完全一致的统一六档百分比判定（先判界再取整，边界 70 / 45 / 25 / 10 / 0）。 */
export function tierFromPercent(percent) {
  if (typeof percent === 'string') {
    if (!percent.trim()) return 'unknown'
    percent = Number(percent)
  }
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) return 'unknown'
  if (percent === 0) return 'depleted'
  if (percent < 10) return 'critical'
  if (percent < 25) return 'exhausted'
  if (percent < 45) return 'strained'
  if (percent < 70) return 'calm'
  return 'healthy'
}

/** 校验用户可选参考预算：仅接受有限正数；其余一律收敛为 null（表示未配置预算，绝不瞎猜）。 */
export function normalizeBudgetReference(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0 || n > 1e8) return null
  return Math.round(n * 100) / 100
}

/**
 * 纯金额余额的诚实状态判定：
 * - 金额非法/缺失 → unknown（remainingPercent: null, percentBasis: 'none'）
 * - 金额 <= 0 或上游明确 isAvailable === false → depleted（remainingPercent: 0, percentBasis: 'depleted'）
 * - 用户显式配置了正数参考预算 → 按 (balance / budget) * 100 算个人预算水位，明确标 percentBasis: 'user-budget'
 * - 未配置参考预算且金额 > 0 → 仅展示真实金额，remainingPercent 严格为 null，percentBasis: 'amount-only'，tier 为 unknown
 */
export function evaluateBalanceStatus({ balanceAmount, budgetReference = null, isAvailable = true } = {}) {
  const bal = typeof balanceAmount === 'number' ? balanceAmount : (typeof balanceAmount === 'string' && balanceAmount.trim() !== '' ? Number(balanceAmount) : NaN)
  if (!Number.isFinite(bal)) {
    return { remainingPercent: null, usedPercent: null, percentBasis: 'none', tier: 'unknown', v3State: 'normal', depleted: false }
  }
  if (bal <= 0 || isAvailable === false) {
    return { remainingPercent: 0, usedPercent: 100, percentBasis: 'depleted', tier: 'depleted', v3State: 'depleted', depleted: true }
  }
  const budget = normalizeBudgetReference(budgetReference)
  if (budget !== null) {
    const remainingPercent = clampPercent((bal / budget) * 100)
    const tier = tierFromPercent(remainingPercent)
    return {
      remainingPercent,
      usedPercent: remainingPercent === null ? null : clampPercent(100 - remainingPercent),
      percentBasis: 'user-budget',
      budgetReference: budget,
      tier,
      v3State: v3StateFromTier(tier),
      depleted: tier === 'depleted',
    }
  }
  return {
    remainingPercent: null,
    usedPercent: null,
    percentBasis: 'amount-only',
    budgetReference: null,
    tier: 'unknown',
    v3State: 'normal',
    depleted: false,
  }
}

/** 校验安全的 HTTPS URL（测试模式可显式放行 http://127.0.0.1 或 http://localhost）。 */
export function parseSafeBaseUrl(raw, fallbackUrl, { allowHttpForTest = false } = {}) {
  const candidate = typeof raw === 'string' && raw.trim() ? raw.trim() : fallbackUrl
  try {
    const u = new URL(candidate)
    if (u.protocol === 'https:') return u.toString().replace(/\/+$/, '')
    if (allowHttpForTest && u.protocol === 'http:') return u.toString().replace(/\/+$/, '')
    return null
  } catch {
    return null
  }
}

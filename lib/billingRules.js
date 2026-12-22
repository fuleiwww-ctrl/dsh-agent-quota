// 多渠道路由计费规则引擎（dsh-agent-quota 自有，纯函数，零依赖）。
//
// 规则模型与 MIT 许可的 dsh-damage-pulse（v4.3.18 runtime/host/billing.mjs 的 billing-rule-resolution /
// pricing / plugin-store 的 billUsage）保持同构：provider → models[] → { mode: fixed|peak, fixed/peak/offPeak,
// periods, tiers, multiplier }；峰谷按规则自带 periods（北京时间），DeepSeek 系模型在法定节假日全天谷价；
// 阶梯按“输入+缓存读+缓存写”上下文 tokens 选择；缓存写入价缺省并入输入价；倍率逐项相乘。
// 在此之上新增：规则级 currency（默认 CNY）、历史分段（DeepSeek 官方 2026-08-17 / 2026-09-10 两次调价）。
// 未命中规则、所需单价缺失、provider/模型被停用时如实返回 unpriced/disabled，绝不猜价。

import { createHash } from 'node:crypto'
import { DEFAULT_PEAK_HOLIDAYS, DEFAULT_TIMEZONE_OFFSET_MINUTES, defaultModelScheduleConfig } from './peakSchedule.js'

export const RULES_VERSION = 3
export const OFFICIAL_FAMILY_PROVIDER = 'deepseek-official'
export const OFFICIAL_FAMILY_PROVIDERS = Object.freeze(['deepseek-official', 'deepseek-account'])
export const VALID_RULE_MODES = Object.freeze(['fixed', 'peak'])
export const CURRENCY_RE = /^[A-Z]{3}$/

const PEAK_PRICING_START_UTC_MS = Date.UTC(2026, 7, 16, 16, 0, 0)  // 2026-08-17 00:00 CST
const FLASH_PRICING_START_UTC_MS = Date.UTC(2026, 8, 10, 4, 0, 0)  // 2026-09-10 12:00 CST
const HOLIDAY_EFFECTIVE_UTC_MS = Date.UTC(2026, 8, 24, 16, 0, 0)   // 2026-09-25 00:00 CST

const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype'])

// DeepSeek 官方历史价格表（元 / 百万 token），与 lib/deepseekBilling.js 中的分段保持一致。
export const DEEPSEEK_HISTORICAL_TABLES = Object.freeze({
  legacy: Object.freeze({
    version: 'legacy-before-2026-08-17',
    peakHours: Object.freeze([]),
    models: Object.freeze({
      'deepseek-v4-flash': Object.freeze({ offPeak: Object.freeze({ input: 1, cacheHit: 0.02, output: 2 }), peak: Object.freeze({ input: 1, cacheHit: 0.02, output: 2 }) }),
      'deepseek-v4-flash-vision-exp': Object.freeze({ offPeak: Object.freeze({ input: 1, cacheHit: 0.02, output: 2 }), peak: Object.freeze({ input: 1, cacheHit: 0.02, output: 2 }) }),
      'deepseek-v4-pro': Object.freeze({ offPeak: Object.freeze({ input: 3, cacheHit: 0.025, output: 6 }), peak: Object.freeze({ input: 3, cacheHit: 0.025, output: 6 }) }),
    }),
  }),
  preFlash: Object.freeze({
    version: '2026-08-23',
    peakHours: Object.freeze([[9, 12], [14, 18]]),
    models: Object.freeze({
      'deepseek-v4-flash': Object.freeze({ offPeak: Object.freeze({ input: 1.5, cacheHit: 0.05, output: 4.5 }), peak: Object.freeze({ input: 3, cacheHit: 0.1, output: 9 }) }),
      'deepseek-v4-flash-vision-exp': Object.freeze({ offPeak: Object.freeze({ input: 1.5, cacheHit: 0.05, output: 4.5 }), peak: Object.freeze({ input: 3, cacheHit: 0.1, output: 9 }) }),
      'deepseek-v4-pro': Object.freeze({ offPeak: Object.freeze({ input: 4.5, cacheHit: 0.15, output: 13.5 }), peak: Object.freeze({ input: 9, cacheHit: 0.3, output: 27 }) }),
    }),
  }),
})

function isNonNegFinite(v) { return typeof v === 'number' && Number.isFinite(v) && v >= 0 }
function isNonNegInt(v) { return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 }
export function roundMoney(v) { return Math.round(v * 1e6) / 1e6 }

export function isValidRuleProviderId(id) {
  return typeof id === 'string' && id.trim() === id && PROVIDER_ID_RE.test(id) && !FORBIDDEN_IDS.has(id)
}
export function isValidRuleModelId(id) {
  return typeof id === 'string' && id.trim() === id && MODEL_ID_RE.test(id) && !FORBIDDEN_IDS.has(id)
}
export function isOfficialFamilyProvider(provider) {
  return typeof provider === 'string' && OFFICIAL_FAMILY_PROVIDERS.includes(provider)
}

// ---------- 内置默认规则（迁移自旧插件随包分发的 Installed pricing table） ----------

const DEEPSEEK_PERIODS = Object.freeze([
  Object.freeze({ days: Object.freeze([1, 2, 3, 4, 5]), start: 540, end: 720 }),
  Object.freeze({ days: Object.freeze([1, 2, 3, 4, 5]), start: 840, end: 1080 }),
])

function rate(input, cacheHit, output, cacheWrite) {
  return { input, cacheHit, output, ...(cacheWrite !== undefined && cacheWrite !== 'input' ? { cacheWrite } : {}) }
}

function emptyFixed() { return { input: null, cacheHit: null, output: null } }

function officialRule(model, peak, offPeak, version) {
  return {
    model, enabled: true, multiplier: 1, mode: 'peak',
    fixed: emptyFixed(), peak: { ...peak }, offPeak: { ...offPeak },
    periods: DEEPSEEK_PERIODS.map((p) => ({ days: [...p.days], start: p.start, end: p.end })),
    tiers: [], currency: 'CNY',
    source: {
      templateId: `${OFFICIAL_FAMILY_PROVIDER}/${model}`, version, name: 'Installed pricing table',
      url: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/', verifiedAt: null,
      originalCurrency: 'CNY', originalUnit: 'per million tokens', conversionBasis: 'CNY; no conversion', modified: false,
    },
  }
}

function flatRule(provider, model, price, { tiers, currency = 'CNY' } = {}) {
  return {
    model, enabled: true, multiplier: 1, mode: 'peak',
    fixed: emptyFixed(), peak: { ...price }, offPeak: { ...price },
    periods: DEEPSEEK_PERIODS.map((p) => ({ days: [...p.days], start: p.start, end: p.end })),
    tiers: Array.isArray(tiers) ? tiers.map((t) => ({ ...t })) : [], currency,
    source: {
      templateId: `${provider}/${model}`, version: 'legacy-2026-09-15', name: 'Installed pricing table',
      verifiedAt: null, originalCurrency: 'unknown', originalUnit: 'per million tokens',
      conversionBasis: 'Legacy numeric values interpreted as CNY; original currency and conversion not verified', modified: false,
    },
  }
}

/** 旧插件随包分发的默认规则（deepseek-official / openai / zhipu / kimi）。不含任何用户私有渠道价。 */
export function defaultBillingRules() {
  return {
    version: RULES_VERSION,
    providers: [
      {
        provider: OFFICIAL_FAMILY_PROVIDER, enabled: true,
        models: [
          officialRule('deepseek-flash', rate(2, 0.04, 8), rate(1, 0.02, 4), '2026-09-27'),
          officialRule('deepseek-v4-flash', rate(2, 0.04, 8), rate(1, 0.02, 4), '2026-09-27'),
          officialRule('deepseek-v4-flash-vision-exp', rate(2, 0.04, 8), rate(1, 0.02, 4), '2026-09-27'),
          officialRule('deepseek-v4-pro', rate(9, 0.3, 27), rate(4.5, 0.15, 13.5), '2026-09-27'),
        ],
      },
      {
        provider: 'openai', enabled: true,
        models: [
          flatRule('openai', 'gpt-5.4', rate(2.5, 0.25, 15)),
          flatRule('openai', 'gpt-5.4-mini', rate(0.75, 0.075, 4.5)),
          flatRule('openai', 'gpt-5.5', rate(5, 0.5, 30)),
          flatRule('openai', 'gpt-5.6-luna', rate(2, 0.2, 12)),
          flatRule('openai', 'gpt-5.6-sol', rate(5, 0.5, 30)),
          flatRule('openai', 'gpt-5.6-terra', rate(2, 0.2, 12)),
          flatRule('openai', 'gpt-6-astra', rate(10, 1, 50)),
        ],
      },
      {
        provider: 'zhipu', enabled: true,
        models: [
          flatRule('zhipu', 'glm-5', rate(4, 1, 18), { tiers: [{ maxInputTokens: 32000, input: 4, cacheHit: 1, output: 18 }, { maxInputTokens: null, input: 6, cacheHit: 1, output: 22 }] }),
          flatRule('zhipu', 'glm-5-turbo', rate(5, 1.2, 22), { tiers: [{ maxInputTokens: 32000, input: 5, cacheHit: 1.2, output: 22 }, { maxInputTokens: null, input: 7, cacheHit: 1.2, output: 26 }] }),
          flatRule('zhipu', 'glm-5.1', rate(3.6, 0.78, 14.4), { tiers: [{ maxInputTokens: 32000, input: 3.6, cacheHit: 0.78, output: 14.4 }, { maxInputTokens: null, input: 4.8, cacheHit: 0.78, output: 16.8 }] }),
          flatRule('zhipu', 'glm-5.2', rate(5.6, 1.4, 19.6)),
          flatRule('zhipu', 'glm-5.3', rate(6.4, 1.6, 22.4)),
          flatRule('zhipu', 'glm-5.3-flash', rate(0.4, 0.115, 1.4)),
        ],
      },
      {
        provider: 'kimi', enabled: true,
        models: [flatRule('kimi', 'kimi-k3', rate(19, 1.9, 95))],
      },
    ],
  }
}

// ---------- 规范化 / 校验 ----------

function normalizePrice(value, { allowEmpty = true } = {}) {
  const out = { input: null, cacheHit: null, output: null }
  if (!value || typeof value !== 'object') return allowEmpty ? out : null
  for (const k of ['input', 'cacheHit', 'output']) {
    const v = Number(value[k])
    if (value[k] !== null && value[k] !== undefined && value[k] !== '' && isNonNegFinite(v)) out[k] = v
    else if (value[k] !== null && value[k] !== undefined && value[k] !== '') return null
  }
  const cw = value.cacheWrite
  if (cw === 'input' || cw === undefined || cw === null) { if (cw === 'input') out.cacheWrite = 'input' }
  else if (isNonNegFinite(Number(cw))) out.cacheWrite = Number(cw)
  else return null
  if (!allowEmpty && Object.values(out).every((v) => v === null)) return null
  return out
}

function normalizePeriods(list) {
  if (!Array.isArray(list)) return DEEPSEEK_PERIODS.map((p) => ({ days: [...p.days], start: p.start, end: p.end }))
  const out = []
  for (const p of list) {
    if (!p || typeof p !== 'object') continue
    const days = Array.isArray(p.days) ? [...new Set(p.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b) : []
    const start = Number(p.start), end = Number(p.end)
    if (!days.length || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 1440 || end <= start) continue
    out.push({ days, start, end })
  }
  return out.length ? out : DEEPSEEK_PERIODS.map((p) => ({ days: [...p.days], start: p.start, end: p.end }))
}

function normalizeTiers(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const t of list) {
    if (!t || typeof t !== 'object') continue
    const price = normalizePrice(t, { allowEmpty: false })
    if (!price) continue
    const max = t.maxInputTokens === null || t.maxInputTokens === undefined ? null : Number(t.maxInputTokens)
    if (max !== null && !(Number.isSafeInteger(max) && max >= 0)) continue
    out.push({ maxInputTokens: max, ...price })
  }
  return out
}

function normalizeSource(src, provider, model) {
  const base = {
    templateId: `${provider}/${model}`, version: 'user', name: 'Custom rule', verifiedAt: null,
    originalCurrency: 'unknown', originalUnit: 'per million tokens', conversionBasis: 'User-provided numeric rates', modified: true,
  }
  if (!src || typeof src !== 'object') return base
  const out = { ...base }
  for (const k of ['templateId', 'name', 'url', 'conversionBasis']) {
    if (typeof src[k] === 'string' && src[k].trim() && src[k].length <= 400) out[k] = src[k].trim()
  }
  if (typeof src.version === 'string' || typeof src.version === 'number') out.version = String(src.version).slice(0, 64)
  if (typeof src.verifiedAt === 'string' || typeof src.verifiedAt === 'number') out.verifiedAt = src.verifiedAt
  const cur = typeof src.originalCurrency === 'string' ? src.originalCurrency.trim().toUpperCase() : ''
  out.originalCurrency = CURRENCY_RE.test(cur) ? cur : 'unknown'
  out.modified = src.modified === true
  if (typeof src.legacyRuleId === 'string' && /^[a-f0-9]{64}$/.test(src.legacyRuleId)) out.legacyRuleId = src.legacyRuleId
  return out
}

export function normalizeBillingRule(input, { provider, model } = {}) {
  const modelName = typeof input?.model === 'string' && input.model.trim() ? input.model.trim() : model
  if (!isValidRuleModelId(modelName)) return null
  const mode = input?.mode === 'fixed' ? 'fixed' : 'peak'
  const currencyRaw = typeof input?.currency === 'string' ? input.currency.trim().toUpperCase() : 'CNY'
  const currency = CURRENCY_RE.test(currencyRaw) ? currencyRaw : 'CNY'
  const mult = Number(input?.multiplier)
  const multiplier = isNonNegFinite(mult) && mult > 0 ? mult : 1
  const rule = {
    model: modelName,
    enabled: input?.enabled === false ? false : true,
    multiplier,
    mode,
    fixed: normalizePrice(input?.fixed),
    peak: normalizePrice(input?.peak),
    offPeak: normalizePrice(input?.offPeak),
    periods: normalizePeriods(input?.periods),
    tiers: normalizeTiers(input?.tiers),
    currency,
    source: normalizeSource(input?.source, provider || 'unknown', modelName),
  }
  if (Array.isArray(input?.peakTiers) && input.peakTiers.length) rule.peakTiers = normalizeTiers(input.peakTiers)
  if (Array.isArray(input?.offPeakTiers) && input.offPeakTiers.length) rule.offPeakTiers = normalizeTiers(input.offPeakTiers)
  // fixed 模式至少要有 fixed 价；peak 模式至少要有 offPeak 价（峰价缺失时按谷价兜底视为同一价）。
  if (mode === 'fixed' && Object.values(rule.fixed).every((v) => v === null)) return null
  if (mode === 'peak' && Object.values(rule.offPeak).every((v) => v === null)) {
    if (Object.values(rule.peak).every((v) => v === null)) return null
    rule.offPeak = { ...rule.peak }
  }
  if (mode === 'peak' && Object.values(rule.peak).every((v) => v === null)) rule.peak = { ...rule.offPeak }
  return rule
}

export function normalizeBillingRules(input, base = defaultBillingRules()) {
  const src = input && typeof input === 'object' && Array.isArray(input.providers) ? input : { providers: [] }
  const b = base && typeof base === 'object' && Array.isArray(base.providers) ? base : defaultBillingRules()
  const byProvider = new Map()
  for (const p of b.providers) {
    if (!isValidRuleProviderId(p.provider)) continue
    byProvider.set(p.provider, { provider: p.provider, enabled: p.enabled !== false, models: new Map(p.models.map((m) => [m.model, m])) })
  }
  let rejected = 0
  for (const p of src.providers) {
    if (!p || !isValidRuleProviderId(p.provider)) { rejected++; continue }
    const entry = byProvider.get(p.provider) || { provider: p.provider, enabled: true, models: new Map() }
    if (p.enabled !== undefined) entry.enabled = p.enabled !== false
    if (Array.isArray(p.models)) {
      for (const raw of p.models) {
        const rule = normalizeBillingRule(raw, { provider: p.provider })
        if (!rule) { rejected++; continue }
        entry.models.set(rule.model, rule)
      }
    }
    // 显式提交的 provider（即便 models 为空）视为用户确认拥有整个模型列表。
    byProvider.set(p.provider, entry)
  }
  const version = Number.isSafeInteger(src.version) && src.version > 0 ? src.version : RULES_VERSION
  return {
    version,
    providers: [...byProvider.values()].map((p) => ({
      provider: p.provider, enabled: p.enabled, models: [...p.models.values()],
    })),
    rejected,
  }
}

/** 生成对前端/接口安全的规则快照（去掉内部 rejected 计数，深拷贝）。 */
export function publicBillingRules(rules) {
  return {
    version: rules.version,
    providers: rules.providers.map((p) => ({
      provider: p.provider, enabled: p.enabled !== false,
      models: p.models.map((m) => JSON.parse(JSON.stringify(m))),
    })),
  }
}

// ---------- 规则解析与计费 ----------

/** 显式 provider 拥有整个模型列表；DeepSeek 官方家族（deepseek-account）回退到 deepseek-official 规则。 */
export function resolveBillingProvider(rules, providerId) {
  const list = Array.isArray(rules?.providers) ? rules.providers : []
  const explicit = list.find((item) => item.provider === providerId)
  if (explicit) return { owner: explicit, source: 'explicit' }
  if (!isOfficialFamilyProvider(providerId)) return { owner: undefined, source: 'none' }
  const official = list.find((item) => item.provider === OFFICIAL_FAMILY_PROVIDER)
  return official ? { owner: official, source: 'official-family' } : { owner: undefined, source: 'none' }
}

function beijingParts(ts, offsetMinutes = DEFAULT_TIMEZONE_OFFSET_MINUTES) {
  const local = new Date(ts + offsetMinutes * 60000)
  return {
    day: local.getUTCDay(),
    minute: local.getUTCHours() * 60 + local.getUTCMinutes(),
    dateStr: String(local.getUTCFullYear()).padStart(4, '0') + '-' + String(local.getUTCMonth() + 1).padStart(2, '0') + '-' + String(local.getUTCDate()).padStart(2, '0'),
  }
}

export function isDeepseekBillingModel(provider, model) {
  return isOfficialFamilyProvider(provider) || /deepseek/i.test(String(model || ''))
}

export function isStatutoryHoliday(ts, { holidays = DEFAULT_PEAK_HOLIDAYS, timezoneOffsetMinutes = DEFAULT_TIMEZONE_OFFSET_MINUTES, effectiveFromMs = HOLIDAY_EFFECTIVE_UTC_MS } = {}) {
  if (!Number.isSafeInteger(ts) || ts < effectiveFromMs) return false
  const set = holidays instanceof Set ? holidays : new Set(Array.isArray(holidays) ? holidays : [])
  return set.has(beijingParts(ts, timezoneOffsetMinutes).dateStr)
}

export function isPeakPeriod(ts, periods, { holidayAware = false, schedule, useScheduleWindows = false } = {}) {
  const cfg = schedule && typeof schedule === 'object' ? schedule : defaultModelScheduleConfig()
  const offset = Number.isFinite(Number(cfg.timezoneOffsetMinutes)) ? Number(cfg.timezoneOffsetMinutes) : DEFAULT_TIMEZONE_OFFSET_MINUTES
  const p = beijingParts(ts, offset)
  const extraWorkdays = new Set(Array.isArray(cfg.extraWorkdays) ? cfg.extraWorkdays : [])
  const isExtraWorkday = extraWorkdays.has(p.dateStr)
  if (holidayAware && !isExtraWorkday && isStatutoryHoliday(ts, { holidays: cfg.holidays, timezoneOffsetMinutes: offset })) return false
  let list = periods
  if (useScheduleWindows && Array.isArray(cfg.peakWindows) && cfg.peakWindows.length && Array.isArray(cfg.peakDays)) {
    list = cfg.peakWindows.map((w) => ({ days: cfg.peakDays, start: parseMinutesOfDay(w.start), end: parseMinutesOfDay(w.end) }))
      .filter((w) => w.start !== null && w.end !== null && w.end > w.start)
  }
  for (const period of Array.isArray(list) ? list : []) {
    if (!period || !Array.isArray(period.days)) continue
    if (!isExtraWorkday && !period.days.includes(p.day)) continue
    if (p.minute >= period.start && p.minute < period.end) return true
  }
  return false
}

function parseMinutesOfDay(text) {
  const m = typeof text === 'string' ? text.trim().match(/^(\d{1,2}):(\d{2})$/) : null
  if (!m) return null
  const hh = Number(m[1]), mm = Number(m[2])
  if (hh < 0 || hh > 24 || mm < 0 || mm > 59 || (hh === 24 && mm !== 0)) return null
  return hh * 60 + mm
}

export function isDefaultDeepSeekPeriods(periods) {
  if (!Array.isArray(periods) || periods.length !== DEEPSEEK_PERIODS.length) return false
  return periods.every((p, i) => p.start === DEEPSEEK_PERIODS[i].start && p.end === DEEPSEEK_PERIODS[i].end
    && Array.isArray(p.days) && p.days.length === DEEPSEEK_PERIODS[i].days.length && p.days.every((d, j) => d === DEEPSEEK_PERIODS[i].days[j]))
}

/** DeepSeek 官方模型的历史分段价：2026-08-17 前旧统一价、至 2026-09-10 12:00 旧峰谷价；之后返回 null（用现行规则）。 */
export function historicalDeepSeekRate(provider, model, ts) {
  if (!isOfficialFamilyProvider(provider)) return null
  if (ts >= FLASH_PRICING_START_UTC_MS) return null
  const table = ts < PEAK_PRICING_START_UTC_MS ? DEEPSEEK_HISTORICAL_TABLES.legacy : DEEPSEEK_HISTORICAL_TABLES.preFlash
  const matched = Object.entries(table.models).sort(([a], [b]) => b.length - a.length).find(([name]) => model === name || model.startsWith(name + '-'))
  if (!matched) return null
  return { table, price: matched[1], matchedModel: matched[0] }
}

function historicalPeak(ts, peakHours, holidayAware) {
  const p = beijingParts(ts)
  if (p.day === 0 || p.day === 6) return false
  if (holidayAware && isStatutoryHoliday(ts)) return false
  return (peakHours || []).some(([s, e]) => p.minute >= s * 60 && p.minute < e * 60)
}

function resolveRate(rule, selected) {
  const out = { input: selected.input ?? null, cacheHit: selected.cacheHit ?? null, output: selected.output ?? null, cacheWrite: null }
  const cw = selected.cacheWrite
  out.cacheWrite = cw === undefined || cw === null || cw === 'input' ? (selected.input ?? null) : Number(cw)
  return out
}

/**
 * 计算一次调用的费用（与旧插件 billUsage 同口径）。
 * @returns {{cost:number,costInput:number,costCache:number,costCacheRead:number,costCacheWrite:number,costOutput:number,
 *   peak:boolean,billingStatus:'priced'|'unpriced'|'disabled',billingReason?:string,billingRuleVersion:number|nil,
 *   modelMultiplier:number,currency:string,billingApplied?:object,billingRule?:object}}
 */
export function billUsage(rules, usage, provider, model, timestamp, { schedule } = {}) {
  const { owner } = resolveBillingProvider(rules, provider)
  // 官方家族允许已登记模型的版本后缀按最长前缀匹配（与 deepseekBilling 既有口径一致）；第三方严格精确匹配。
  let rule = owner?.models.find((item) => item.model === model)
  let matchedModel = rule?.model
  if (!rule && owner && isOfficialFamilyProvider(provider) && typeof model === 'string') {
    const candidates = owner.models.filter((item) => model === item.model || model.startsWith(item.model + '-')).sort((a, b) => b.model.length - a.model.length)
    if (candidates.length) { rule = candidates[0]; matchedModel = rule.model }
  }
  const multiplier = rule?.multiplier ?? 1
  const result = {
    cost: 0, costInput: 0, costCache: 0, costCacheRead: 0, costCacheWrite: 0, costOutput: 0,
    peak: false, billingStatus: 'unpriced', billingRuleVersion: rules?.version ?? null,
    modelMultiplier: multiplier, currency: rule?.currency || 'CNY',
    ...(rule ? { billingRule: JSON.parse(JSON.stringify(rule)) } : {}),
  }
  if (owner?.enabled === false || rule?.enabled === false) {
    return { ...result, billingStatus: 'disabled', billingReason: owner?.enabled === false ? 'provider-disabled' : 'model-disabled' }
  }
  if (!rule) return { ...result, billingReason: 'rule-missing' }
  if (!usage || ![usage.inputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0, usage.outputTokens].every(isNonNegInt)) {
    return { ...result, billingReason: 'invalid-usage' }
  }
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) return { ...result, billingReason: 'invalid-usage' }

  const holidayAware = isDeepseekBillingModel(provider, rule.model)
  const historical = historicalDeepSeekRate(provider, model, timestamp)
  let peak, selected
  if (historical) {
    const hp = historicalPeak(timestamp, historical.table.peakHours, holidayAware)
    peak = hp
    selected = hp ? historical.price.peak : historical.price.offPeak
  } else {
    // 官方规则未被用户改过峰谷时段时，跟随插件自身的峰谷调度窗口（与宿主调度器共用同一份规则）；自定义过则按规则本身。
    const followSchedule = isOfficialFamilyProvider(provider) && isDefaultDeepSeekPeriods(rule.periods)
    peak = rule.mode === 'peak' && isPeakPeriod(timestamp, rule.periods, { holidayAware, schedule, useScheduleWindows: followSchedule })
    selected = rule.mode === 'fixed' ? rule.fixed : (peak ? rule.peak : rule.offPeak)
  }
  const contextTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  const tiers = historical ? [] : (rule.mode === 'fixed' ? rule.tiers : (peak ? rule.peakTiers : rule.offPeakTiers) ?? rule.tiers)
  const tier = Array.isArray(tiers) && tiers.length ? tiers.find((t) => t.maxInputTokens === null || contextTokens <= t.maxInputTokens) : undefined
  const rate = resolveRate(rule, tier ?? selected)
  const missing = Object.values(rate).every((v) => v === null)
    || (usage.inputTokens > 0 && rate.input === null)
    || ((usage.cacheWriteTokens ?? 0) > 0 && rate.cacheWrite === null)
    || ((usage.cacheReadTokens ?? 0) > 0 && rate.cacheHit === null)
    || (usage.outputTokens > 0 && rate.output === null)
  const applied = {
    ruleId: ruleIdentity(provider, rule),
    mode: historical ? historical.table.version : (rule.mode === 'fixed' ? 'fixed' : peak ? 'peak' : 'offPeak'),
    ...(tier ? { tierMax: tier.maxInputTokens } : {}),
    rate,
  }
  if (missing) return { ...result, peak, billingReason: 'rate-missing', billingApplied: applied }

  const costInput = usage.inputTokens / 1e6 * rate.input * multiplier
  const costCacheRead = (usage.cacheReadTokens ?? 0) / 1e6 * rate.cacheHit * multiplier
  const costCacheWrite = (usage.cacheWriteTokens ?? 0) / 1e6 * rate.cacheWrite * multiplier
  const costOutput = usage.outputTokens / 1e6 * rate.output * multiplier
  const costCache = costCacheRead + costCacheWrite
  const cost = costInput + costCache + costOutput
  if (![cost, timestamp, costInput, costCacheRead, costCacheWrite, costOutput].every(Number.isFinite)) {
    return { ...result, peak, billingReason: 'invalid-usage', billingApplied: applied }
  }
  return {
    ...result,
    costInput: roundMoney(costInput), costCacheRead: roundMoney(costCacheRead), costCacheWrite: roundMoney(costCacheWrite),
    costOutput: roundMoney(costOutput), costCache: roundMoney(costCache), cost: roundMoney(cost),
    peak, billingStatus: 'priced', billingApplied: applied,
  }
}

/** 规则身份：provider + 规范化规则（键排序后）的 SHA-256；与旧插件 billingApplied.ruleId 的构造方式同构，
 *  用于审计“按哪条规则计的费”。 */
export function ruleIdentity(provider, rule) {
  return legacyRuleIdentity(provider, rule)
}

export function legacyRuleIdentity(provider, rule) {
  const json = JSON.stringify([provider, rule], (_k, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
    : v)
  return createHash('sha256').update(json).digest('hex')
}

// ---------- 规则增删改（供设置接口） ----------

export function upsertBillingRule(rules, provider, ruleInput) {
  if (!isValidRuleProviderId(provider)) return { ok: false, error: 'invalid_provider' }
  const rule = normalizeBillingRule({ ...ruleInput, model: ruleInput?.model }, { provider })
  if (!rule) return { ok: false, error: 'invalid_rule' }
  const next = normalizeBillingRules(rules)
  let entry = next.providers.find((p) => p.provider === provider)
  if (!entry) { entry = { provider, enabled: true, models: [] }; next.providers.push(entry) }
  const idx = entry.models.findIndex((m) => m.model === rule.model)
  if (idx >= 0) entry.models[idx] = rule; else entry.models.push(rule)
  const out = normalizeBillingRules(next)
  return { ok: true, rules: { version: out.version, providers: out.providers } }
}

export function removeBillingRule(rules, provider, model) {
  const next = normalizeBillingRules(rules)
  const entry = next.providers.find((p) => p.provider === provider)
  if (!entry) return { ok: false, error: 'provider_not_found' }
  const before = entry.models.length
  entry.models = entry.models.filter((m) => m.model !== model)
  if (entry.models.length === before) return { ok: false, error: 'rule_not_found' }
  const out = normalizeBillingRules(next)
  return { ok: true, rules: { version: out.version, providers: out.providers } }
}

export function setBillingEnabled(rules, provider, model, enabled) {
  const next = normalizeBillingRules(rules)
  const entry = next.providers.find((p) => p.provider === provider)
  if (!entry) return { ok: false, error: 'provider_not_found' }
  if (model === undefined || model === null || model === '*') {
    entry.enabled = enabled !== false
  } else {
    const rule = entry.models.find((m) => m.model === model)
    if (!rule) return { ok: false, error: 'rule_not_found' }
    rule.enabled = enabled !== false
    rule.source = { ...rule.source, modified: true }
  }
  const out = normalizeBillingRules(next)
  return { ok: true, rules: { version: out.version, providers: out.providers } }
}

/** 把旧插件 state.json 的 billing.providers 迁移为本插件规则（只接受能通过规范化的条目）。 */
export function rulesFromLegacyState(state) {
  const billing = state && typeof state === 'object' ? state.billing : null
  if (!billing || !Array.isArray(billing.providers)) return { rules: null, imported: 0, rejected: 0 }
  let imported = 0, rejected = 0
  const providers = []
  for (const p of billing.providers) {
    if (!p || !isValidRuleProviderId(p.provider)) { rejected++; continue }
    const models = []
    for (const raw of Array.isArray(p.models) ? p.models : []) {
      const rule = normalizeBillingRule(raw, { provider: p.provider })
      if (!rule) { rejected++; continue }
      // 旧规则没有 currency 字段：旧插件把所有数值按 CNY 解释，这里保持同一口径（normalizeBillingRule 默认 CNY）。
      // 记录旧插件的规则身份哈希，便于与旧账本 billingApplied.ruleId 对账。
      if (raw && typeof raw === 'object') rule.source = { ...rule.source, legacyRuleId: legacyRuleIdentity(p.provider, raw) }
      models.push(rule); imported++
    }
    providers.push({ provider: p.provider, enabled: p.enabled !== false, models })
  }
  return { rules: { version: RULES_VERSION, providers }, imported, rejected }
}

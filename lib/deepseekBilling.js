// DeepSeek 官方余额、峰谷计价与本地用量账本服务（完全独立，不依赖第三方费用插件）。
// 仅在宿主进程内读取凭据并发起只读余额请求；任何接口响应与错误消息绝不包含密钥或会话正文。
//
// 定价表、法定节假日口径与宿主原生 deepseekAccount 钱包解析参考自 MIT 许可的 dsh-damage-pulse，
// 详见根目录 LICENSE 与 docs/ART-CREDITS.md。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { evaluatePeakPeriod, defaultModelScheduleConfig } from './peakSchedule.js'
import { isValidSessionId } from './openrouter.js'
import { readCredential, sanitizeReason } from './util.js'
import { extractAcpCodexThread, readCodexRolloutUsage } from './codexUsage.js'

export const OFFICIAL_PROVIDER_ID = 'deepseek-official'
export const OFFICIAL_PROVIDER_IDS = Object.freeze([OFFICIAL_PROVIDER_ID, 'deepseek-account'])
export const VALID_USAGE_RANGES = Object.freeze(['today', 'yesterday', '7d', '30d', 'all'])

const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const FORBIDDEN_PROVIDER_IDS = new Set(['__proto__', 'constructor', 'prototype'])
const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com'
const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_BALANCE_TTL_MS = 15000
const DEFAULT_MAX_RECORDS = 50000
const DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024

// DeepSeek 官方历史与现行价格表（元 / 百万 token，北京时间生效节点）。
const PEAK_PRICING_START_UTC_MS = Date.UTC(2026, 7, 16, 16, 0, 0)  // 2026-08-17 00:00 CST
const FLASH_PRICING_START_UTC_MS = Date.UTC(2026, 8, 10, 4, 0, 0)  // 2026-09-10 12:00 CST

// 内置非官方渠道固定价（元 / 百万 token）：来自旧费用插件本机已生效的 openrouter 规则。
// 仅登记有明确配置依据的渠道/模型；其他第三方仍保持 unpriced，显式传入的 customPricing 优先覆盖。
export const BUILTIN_CUSTOM_PRICING = Object.freeze({
  openrouter: Object.freeze({
    'deepseek/deepseek-v4.1-flash-1214': Object.freeze({
      input: 0.67051,
      cacheHit: 0.016763,
      output: 2.68204,
      currency: 'CNY',
    }),
  }),
})

export const CURRENT_PRICE_TABLE = Object.freeze({
  version: '2026-09-27',
  hasPeakPricing: true,
  models: Object.freeze({
    'deepseek-flash': Object.freeze({
      offPeak: Object.freeze({ input: 1, cacheHit: 0.02, output: 4 }),
      peak: Object.freeze({ input: 2, cacheHit: 0.04, output: 8 }),
    }),
    'deepseek-v4-flash': Object.freeze({
      offPeak: Object.freeze({ input: 1, cacheHit: 0.02, output: 4 }),
      peak: Object.freeze({ input: 2, cacheHit: 0.04, output: 8 }),
    }),
    'deepseek-v4-flash-vision-exp': Object.freeze({
      offPeak: Object.freeze({ input: 1, cacheHit: 0.02, output: 4 }),
      peak: Object.freeze({ input: 2, cacheHit: 0.04, output: 8 }),
    }),
    'deepseek-v4-pro': Object.freeze({
      offPeak: Object.freeze({ input: 4.5, cacheHit: 0.15, output: 13.5 }),
      peak: Object.freeze({ input: 9, cacheHit: 0.3, output: 27 }),
    }),
  }),
})

const PRE_FLASH_PRICE_TABLE = Object.freeze({
  version: '2026-08-23',
  hasPeakPricing: true,
  models: Object.freeze({
    'deepseek-v4-flash': Object.freeze({
      offPeak: Object.freeze({ input: 1.5, cacheHit: 0.05, output: 4.5 }),
      peak: Object.freeze({ input: 3, cacheHit: 0.1, output: 9 }),
    }),
    'deepseek-v4-flash-vision-exp': Object.freeze({
      offPeak: Object.freeze({ input: 1.5, cacheHit: 0.05, output: 4.5 }),
      peak: Object.freeze({ input: 3, cacheHit: 0.1, output: 9 }),
    }),
    'deepseek-v4-pro': Object.freeze({
      offPeak: Object.freeze({ input: 4.5, cacheHit: 0.15, output: 13.5 }),
      peak: Object.freeze({ input: 9, cacheHit: 0.3, output: 27 }),
    }),
  }),
})

const LEGACY_PRICE_TABLE = Object.freeze({
  version: 'legacy-before-2026-08-17',
  hasPeakPricing: false,
  models: Object.freeze({
    'deepseek-v4-flash': Object.freeze({
      offPeak: Object.freeze({ input: 1, cacheHit: 0.02, output: 2 }),
      peak: Object.freeze({ input: 1, cacheHit: 0.02, output: 2 }),
    }),
    'deepseek-v4-flash-vision-exp': Object.freeze({
      offPeak: Object.freeze({ input: 1, cacheHit: 0.02, output: 2 }),
      peak: Object.freeze({ input: 1, cacheHit: 0.02, output: 2 }),
    }),
    'deepseek-v4-pro': Object.freeze({
      offPeak: Object.freeze({ input: 3, cacheHit: 0.025, output: 6 }),
      peak: Object.freeze({ input: 3, cacheHit: 0.025, output: 6 }),
    }),
  }),
})

export function isOfficialProvider(provider) {
  return typeof provider === 'string' && OFFICIAL_PROVIDER_IDS.includes(provider)
}

export function isValidProviderId(provider) {
  return typeof provider === 'string'
    && provider.trim() === provider
    && PROVIDER_ID_RE.test(provider)
    && !FORBIDDEN_PROVIDER_IDS.has(provider)
}

export function sameProviderFamily(filterProvider, recordProvider) {
  if (!filterProvider) return true
  if (filterProvider === recordProvider) return true
  return isOfficialProvider(filterProvider) && isOfficialProvider(recordProvider)
}

function selectPriceTable(ts) {
  if (ts < PEAK_PRICING_START_UTC_MS) return LEGACY_PRICE_TABLE
  if (ts < FLASH_PRICING_START_UTC_MS) return PRE_FLASH_PRICE_TABLE
  return CURRENT_PRICE_TABLE
}

function isNonNegativeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function isNonNegativeFinite(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
}

function roundMoney(v) {
  return Math.round(v * 1e6) / 1e6
}

/** 按北京时间（UTC+8）格式化 YYYY-MM-DD。 */
export function beijingDateString(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n)) return null
  const local = new Date(n + 8 * 3600000)
  const y = String(local.getUTCFullYear()).padStart(4, '0')
  const m = String(local.getUTCMonth() + 1).padStart(2, '0')
  const d = String(local.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function shiftDate(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number)
  const shifted = new Date(Date.UTC(y, m - 1, d + days))
  return `${String(shifted.getUTCFullYear()).padStart(4, '0')}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`
}

/** 计算单条用量记录的费用；未命中官方价表或自定义价表时标记为 unpriced，绝不猜价。 */
export function priceUsageRecord(input, { schedule = defaultModelScheduleConfig(), customPricing = null } = {}) {
  const inputTokens = Number(input?.inputTokens ?? 0)
  const cacheReadTokens = Number(input?.cacheReadTokens ?? 0)
  const cacheWriteTokens = Number(input?.cacheWriteTokens ?? 0)
  const outputTokens = Number(input?.outputTokens ?? 0)
  const timestamp = Number(input?.timestamp)
  const provider = typeof input?.provider === 'string' ? input.provider.trim() : ''
  const model = typeof input?.model === 'string' ? input.model.trim() : ''

  const unpriced = {
    costInput: 0,
    costCacheRead: 0,
    costCacheWrite: 0,
    costCache: 0,
    costOutput: 0,
    cost: 0,
    peak: false,
    currency: 'CNY',
    billingStatus: 'unpriced',
    billingRuleVersion: null,
  }

  if (![inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens].every(isNonNegativeInt)) return unpriced
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || !provider || !model) return unpriced

  if (isOfficialProvider(provider)) {
    const table = selectPriceTable(timestamp)
    const matched = Object.entries(table.models)
      .sort(([a], [b]) => b.length - a.length)
      .find(([name]) => model === name || model.startsWith(name + '-'))
    if (!matched) return unpriced
    const evaluated = table.hasPeakPricing ? evaluatePeakPeriod(timestamp, schedule) : { isPeak: false }
    const peak = evaluated.isPeak === true
    const rate = peak ? matched[1].peak : matched[1].offPeak
    const costInput = (inputTokens / 1e6) * rate.input
    const costCacheRead = (cacheReadTokens / 1e6) * rate.cacheHit
    const costCacheWrite = (cacheWriteTokens / 1e6) * rate.input
    const costCache = costCacheRead + costCacheWrite
    const costOutput = (outputTokens / 1e6) * rate.output
    const cost = costInput + costCache + costOutput
    if (![costInput, costCacheRead, costCacheWrite, costCache, costOutput, cost].every(isNonNegativeFinite)) {
      return unpriced
    }
    return {
      costInput: roundMoney(costInput),
      costCacheRead: roundMoney(costCacheRead),
      costCacheWrite: roundMoney(costCacheWrite),
      costCache: roundMoney(costCache),
      costOutput: roundMoney(costOutput),
      cost: roundMoney(cost),
      peak,
      currency: 'CNY',
      billingStatus: 'priced',
      billingRuleVersion: table.version,
    }
  }

  // 非官方渠道：先查调用方显式传入的自定义价表，再查已迁移的内置固定价；都没有就保持 unpriced，绝不猜价。
  const pricingLayers = [
    ...(customPricing && typeof customPricing === 'object' ? [customPricing] : []),
    BUILTIN_CUSTOM_PRICING,
  ]
  for (const table of pricingLayers) {
    const provRule = table[provider]
    const rule = provRule && typeof provRule === 'object' ? (provRule[model] || provRule['*']) : null
    if (!rule || !isNonNegativeFinite(Number(rule.input)) || !isNonNegativeFinite(Number(rule.output))) continue
    const inRate = Number(rule.input)
    const outRate = Number(rule.output)
    const hitRate = isNonNegativeFinite(Number(rule.cacheHit)) ? Number(rule.cacheHit) : inRate
    const writeRate = isNonNegativeFinite(Number(rule.cacheWrite)) ? Number(rule.cacheWrite) : inRate
    const currency = typeof rule.currency === 'string' && /^[A-Z]{3}$/.test(rule.currency.trim().toUpperCase())
      ? rule.currency.trim().toUpperCase()
      : 'CNY'
    const costInput = (inputTokens / 1e6) * inRate
    const costCacheRead = (cacheReadTokens / 1e6) * hitRate
    const costCacheWrite = (cacheWriteTokens / 1e6) * writeRate
    const costCache = costCacheRead + costCacheWrite
    const costOutput = (outputTokens / 1e6) * outRate
    const cost = costInput + costCache + costOutput
    if (![costInput, costCacheRead, costCacheWrite, costCache, costOutput, cost].every(isNonNegativeFinite)) continue
    return {
      costInput: roundMoney(costInput),
      costCacheRead: roundMoney(costCacheRead),
      costCacheWrite: roundMoney(costCacheWrite),
      costCache: roundMoney(costCache),
      costOutput: roundMoney(costOutput),
      cost: roundMoney(cost),
      peak: false,
      currency,
      billingStatus: 'priced',
      billingRuleVersion: table === BUILTIN_CUSTOM_PRICING ? 'builtin:openrouter-fixed-v1' : 'custom',
    }
  }

  return unpriced
}

/** 校验并投影公开的用量记录，剔除任何未预期字段，防止把正文或凭据落盘/返回。 */
export function sanitizeUsageRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  const timestamp = Number(raw.timestamp)
  const inputTokens = Number(raw.inputTokens)
  const outputTokens = Number(raw.outputTokens)
  const cacheReadTokens = Number(raw.cacheReadTokens ?? 0)
  const cacheWriteTokens = Number(raw.cacheWriteTokens ?? 0)
  const reasoningTokens = Number(raw.reasoningTokens ?? 0)
  const cost = Number(raw.cost ?? 0)
  if (!sessionId || !isValidSessionId(sessionId) || !isValidProviderId(provider) || !model || model.length > 160) return null
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) return null
  if (![inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens].every(isNonNegativeInt)) return null
  if (!isNonNegativeFinite(cost)) return null
  const billingStatus = raw.billingStatus === 'priced' ? 'priced' : 'unpriced'
  const currency = typeof raw.currency === 'string' && /^[A-Z]{3}$/.test(raw.currency.trim().toUpperCase())
    ? raw.currency.trim().toUpperCase()
    : 'CNY'
  const out = {
    sessionId,
    timestamp,
    provider,
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    cost: roundMoney(cost),
    costInput: isNonNegativeFinite(Number(raw.costInput)) ? roundMoney(Number(raw.costInput)) : 0,
    costOutput: isNonNegativeFinite(Number(raw.costOutput)) ? roundMoney(Number(raw.costOutput)) : 0,
    costCache: isNonNegativeFinite(Number(raw.costCache)) ? roundMoney(Number(raw.costCache)) : 0,
    costCacheRead: isNonNegativeFinite(Number(raw.costCacheRead)) ? roundMoney(Number(raw.costCacheRead)) : 0,
    costCacheWrite: isNonNegativeFinite(Number(raw.costCacheWrite)) ? roundMoney(Number(raw.costCacheWrite)) : 0,
    peak: raw.peak === true,
    currency,
    billingStatus,
  }
  if (Number.isSafeInteger(raw.sourceEventSeq) && raw.sourceEventSeq >= 0) out.sourceEventSeq = raw.sourceEventSeq
  if (Number.isSafeInteger(raw.turn) && raw.turn >= 0) out.turn = raw.turn
  if (Number.isSafeInteger(raw.step) && raw.step >= 0) out.step = raw.step
  if (typeof raw.billingRuleVersion === 'string' && raw.billingRuleVersion.length <= 64) out.billingRuleVersion = raw.billingRuleVersion
  return out
}

/** 按指定北京时间范围与供应商过滤汇总用量。 */
export function summarizeUsageRecords(records, { range = 'today', provider = null, now = Date.now(), schedule = defaultModelScheduleConfig() } = {}) {
  if (!VALID_USAGE_RANGES.includes(range)) return null
  const today = beijingDateString(now) || '1970-01-01'
  const to = range === 'yesterday' ? shiftDate(today, -1) : today
  let from = null
  if (range === 'today' || range === 'yesterday') from = to
  else if (range === '7d') from = shiftDate(to, -6)
  else if (range === '30d') from = shiftDate(to, -29)

  const selected = []
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || typeof r !== 'object') continue
    if (!Number.isFinite(r.timestamp) || r.timestamp > now) continue
    if (!sameProviderFamily(provider, r.provider)) continue
    const d = beijingDateString(r.timestamp)
    if (!d) continue
    if ((from === null || d >= from) && d <= to) selected.push({ rec: r, date: d })
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheHitTokens = 0
  let cacheWriteTokens = 0
  let spendCny = 0
  let pricedCount = 0
  let unpricedCount = 0
  const days = new Set()
  let earliestDate = null

  for (const { rec, date } of selected) {
    inputTokens += rec.inputTokens
    outputTokens += rec.outputTokens
    cacheHitTokens += rec.cacheReadTokens
    cacheWriteTokens += rec.cacheWriteTokens
    days.add(date)
    if (earliestDate === null || date < earliestDate) earliestDate = date
    const isPriced = rec.billingStatus === undefined || rec.billingStatus === 'priced'
    if (isPriced && isNonNegativeFinite(rec.cost) && (!rec.currency || rec.currency === 'CNY')) {
      pricedCount += 1
      spendCny += rec.cost
    } else {
      unpricedCount += 1
    }
  }

  const totalTokens = inputTokens + outputTokens + cacheHitTokens + cacheWriteTokens
  const cacheDenom = inputTokens + cacheHitTokens
  const cacheHitRate = cacheDenom > 0 ? cacheHitTokens / cacheDenom : 0
  const finalSpend = selected.length > 0 && pricedCount === 0 ? null : roundMoney(spendCny)

  return {
    range,
    from: selected.length ? (from ?? earliestDate) : from,
    to,
    provider: provider || null,
    currency: 'CNY',
    spendCny: finalSpend,
    requestCount: selected.length,
    pricedCount,
    unpricedCount,
    totalTokens,
    inputTokens,
    outputTokens,
    cacheHitTokens,
    cacheWriteTokens,
    cacheHitRate,
    activeDays: days.size,
    peakPeriod: evaluatePeakPeriod(now, schedule),
  }
}

/** 按会话汇总自有账本：只累加已计价金额，不把未计价当免费；多币种不混加。 */
export function summarizeUsageBySession(records) {
  const groups = new Map()
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || typeof r !== 'object') continue
    const rawId = typeof r.sessionId === 'string' ? r.sessionId.trim() : ''
    if (!rawId) continue
    const id = rawId.startsWith('session-') ? rawId.slice('session-'.length) : rawId
    if (!id) continue
    let g = groups.get(id)
    if (!g) {
      g = {
        id, sessionId: id, sums: new Map(), pricedCalls: 0, unpricedCalls: 0,
        totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, lastActivity: 0,
      }
      groups.set(id, g)
    }
    const input = Number(r.inputTokens) || 0
    const output = Number(r.outputTokens) || 0
    const cacheRead = Number(r.cacheReadTokens) || 0
    const cacheWrite = Number(r.cacheWriteTokens) || 0
    g.inputTokens += input
    g.outputTokens += output
    g.cacheReadTokens += cacheRead
    g.cacheWriteTokens += cacheWrite
    g.totalTokens += input + output + cacheRead + cacheWrite
    const ts = Number(r.timestamp)
    if (Number.isFinite(ts) && ts > g.lastActivity) g.lastActivity = ts
    const priced = (r.billingStatus === undefined || r.billingStatus === 'priced')
      && isNonNegativeFinite(Number(r.cost))
    if (priced) {
      const cur = typeof r.currency === 'string' && /^[A-Z]{3}$/.test(r.currency.trim().toUpperCase())
        ? r.currency.trim().toUpperCase()
        : 'CNY'
      g.pricedCalls += 1
      g.sums.set(cur, (g.sums.get(cur) || 0) + Number(r.cost))
    } else {
      g.unpricedCalls += 1
    }
  }
  return [...groups.values()].map((g) => {
    const currencies = [...g.sums.keys()]
    const mixedCurrency = currencies.length > 1
    const currency = currencies.length === 1 ? currencies[0] : null
    const cost = mixedCurrency ? null : roundMoney(currencies.length === 1 ? g.sums.get(currencies[0]) : 0)
    const costByCurrency = Object.fromEntries(currencies.map((cur) => [cur, roundMoney(g.sums.get(cur))]))
    return {
      id: g.id, sessionId: g.id, cost, currency, mixedCurrency,
      costByCurrency,
      pricedCalls: g.pricedCalls, unpricedCalls: g.unpricedCalls, calls: g.pricedCalls + g.unpricedCalls,
      totalTokens: g.totalTokens, inputTokens: g.inputTokens, outputTokens: g.outputTokens,
      cacheReadTokens: g.cacheReadTokens, cacheWriteTokens: g.cacheWriteTokens, lastActivity: g.lastActivity,
    }
  }).sort((a, b) => b.lastActivity - a.lastActivity || a.id.localeCompare(b.id))
}

/** 自有本地用量账本：读写 <dataDir>/usage.jsonl，监听 session/event 实时落账。 */
export function createUsageLedger({
  dataDir,
  now = () => Date.now(),
  getSchedule = () => defaultModelScheduleConfig(),
  getCustomPricing = () => null,
  codexHome = null,
  maxRecords = DEFAULT_MAX_RECORDS,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  logger = null,
} = {}) {
  const filePath = dataDir ? path.join(dataDir, 'usage.jsonl') : null
  const records = []
  const seenKeys = new Set()

  function dedupeKey(rec) {
    if (rec.sourceEventSeq !== undefined) return `${rec.sessionId}:${rec.sourceEventSeq}`
    return `${rec.sessionId}:${rec.timestamp}:${rec.provider}:${rec.model}:${rec.inputTokens}:${rec.outputTokens}:${rec.cacheReadTokens}`
  }

  function pushRecord(rec, persist = false) {
    const clean = sanitizeUsageRecord(rec)
    if (!clean) return null
    const key = dedupeKey(clean)
    if (seenKeys.has(key)) return null
    seenKeys.add(key)
    records.push(clean)
    if (records.length > maxRecords) {
      const removed = records.shift()
      if (removed) seenKeys.delete(dedupeKey(removed))
    }
    if (persist && filePath) {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.appendFileSync(filePath, JSON.stringify(clean) + '\n', 'utf8')
      } catch (e) {
        logger?.warn?.('dsh-agent-quota: 写入本地用量账本失败：' + sanitizeReason(e?.message || e))
      }
    }
    return clean
  }

  // acp-codex 的 DSH 事件不带 usage：从 Codex rollout 增量读出每次请求的 token（按 thread id 对应 DSH 会话），
  // 以同一套账本字段入账（provider='acp-codex'）；订阅制无按 token 单价，priceUsageRecord 会如实标 unpriced。
  function ingestAcpCodexThread(sessionId, thread) {
    if (!thread || typeof thread.agentSessionId !== 'string') return 0
    let added = 0
    try {
      readCodexRolloutUsage({
        agentSessionId: thread.agentSessionId,
        codexHome: codexHome || undefined,
        provider: thread.provider || 'acp-codex',
        model: thread.model || 'codex',
        sessionId: String(sessionId),
        onRecord: (rec) => {
          const base = {
            sessionId: String(sessionId),
            timestamp: rec.timestamp,
            provider: thread.provider || 'acp-codex',
            model: thread.model || 'codex',
            inputTokens: rec.inputTokens,
            outputTokens: rec.outputTokens,
            cacheReadTokens: rec.cacheReadTokens,
            cacheWriteTokens: rec.cacheWriteTokens,
            reasoningTokens: rec.reasoningTokens,
          }
          const priced = priceUsageRecord(base, { schedule: getSchedule(), customPricing: getCustomPricing() })
          const row = pushRecord({ ...base, ...priced }, true)
          if (row) added += 1
        },
      })
    } catch { /* 读 rollout 失败不影响其他渠道入账 */ }
    return added
  }

  function loadFromDisk() {
    if (!filePath) return
    try {
      const st = fs.statSync(filePath)
      if (!st.isFile() || st.size <= 0) return
      let text = ''
      if (st.size <= maxFileBytes) {
        text = fs.readFileSync(filePath, 'utf8')
      } else {
        const fd = fs.openSync(filePath, 'r')
        try {
          const buf = Buffer.alloc(maxFileBytes)
          fs.readSync(fd, buf, 0, buf.length, st.size - maxFileBytes)
          const raw = buf.toString('utf8')
          const firstNl = raw.indexOf('\n')
          text = firstNl >= 0 ? raw.slice(firstNl + 1) : ''
        } finally {
          fs.closeSync(fd)
        }
      }
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const clean = sanitizeUsageRecord(JSON.parse(line))
          if (!clean) continue
          // 规则升级/历史账本迁入后，旧记录在加载时按当前规则重算；原始文件不改写，保留审计原样。
          if (clean.billingStatus !== 'priced') {
            const repriced = priceUsageRecord(clean, { schedule: getSchedule(), customPricing: getCustomPricing() })
            if (repriced.billingStatus === 'priced') Object.assign(clean, repriced)
          }
          pushRecord(clean, false)
        } catch { /* 忽略损坏行 */ }
      }
    } catch (e) {
      if (e && e.code !== 'ENOENT') {
        logger?.warn?.('dsh-agent-quota: 读取本地用量账本失败：' + sanitizeReason(e?.message || e))
      }
    }
  }

  loadFromDisk()

  return {
    filePath,
    get size() { return records.length },
    add(raw, { persist = true } = {}) {
      return pushRecord(raw, persist)
    },
    /** 回填/刷新指定 DSH 会话的 acp-codex 线程用量（threads 来自 DSH 会话日志里的 replayState）。 */
    syncAcpCodexSession(sessionId, threads) {
      if (!sessionId || !isValidSessionId(String(sessionId)) || !Array.isArray(threads)) return 0
      let total = 0
      for (const t of threads) {
        if (!t || typeof t.agentSessionId !== 'string') continue
        total += ingestAcpCodexThread(String(sessionId), { agentSessionId: t.agentSessionId, provider: t.provider || 'acp-codex', model: t.model || 'codex' })
      }
      return total
    },
    onSessionEvent(session, event) {
      try {
        if (!event || event.type !== 'assistant/message') return null
        if (session && typeof session.firstLiveSeq === 'number' && Number.isFinite(event.seq) && event.seq < session.firstLiveSeq) {
          return null
        }
        const usage = event?.data?.usage
        const source = event?.data?.message?.source
        const sessionId = session?.id || session?.header?.id || event?.sessionId
        if (!sessionId || !isValidSessionId(String(sessionId))) return null
        if (!source || source.kind !== 'model') return null
        if (!usage) {
          const thread = extractAcpCodexThread(source)
          if (!thread) return null
          const added = ingestAcpCodexThread(String(sessionId), thread)
          return added ? { provider: thread.provider, model: thread.model, added, acpCodex: true } : null
        }
        const ts = Number.isSafeInteger(event.time) && event.time >= 0 ? event.time : Math.floor(now())
        const base = {
          sessionId: String(sessionId),
          sourceEventSeq: Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : undefined,
          turn: Number.isSafeInteger(event?.data?.turn) && event.data.turn >= 0 ? event.data.turn : undefined,
          step: Number.isSafeInteger(event?.data?.step) && event.data.step >= 0 ? event.data.step : undefined,
          timestamp: ts,
          provider: String(source.provider || ''),
          model: String(source.model || ''),
          inputTokens: Number(usage.inputTokens ?? 0),
          outputTokens: Number(usage.outputTokens ?? 0),
          cacheReadTokens: Number(usage.cacheReadTokens ?? 0),
          cacheWriteTokens: Number(usage.cacheWriteTokens ?? 0),
          reasoningTokens: Number(usage.reasoningTokens ?? 0),
        }
        const priced = priceUsageRecord(base, {
          schedule: getSchedule(),
          customPricing: getCustomPricing(),
        })
        return pushRecord({ ...base, ...priced }, true)
      } catch {
        return null
      }
    },
    listBySession(sessionId, { provider = null } = {}) {
      if (!sessionId || !isValidSessionId(String(sessionId))) return []
      const sid = String(sessionId)
      return records
        .filter((r) => r.sessionId === sid && (!provider || r.provider === provider))
        .map((r) => ({ ...r }))
    },
    history({ provider = null } = {}) {
      return records
        .filter((r) => !provider || sameProviderFamily(provider, r.provider))
        .map((r) => ({ ...r }))
    },
    summarize({ range = 'today', provider = null } = {}) {
      return summarizeUsageRecords(records, {
        range,
        provider,
        now: now(),
        schedule: getSchedule(),
      })
    },
    sessionSummaries() {
      return summarizeUsageBySession(records)
    },
    keys() {
      return new Set(records.map(dedupeKey))
    },
    all() {
      return records.map((r) => ({ ...r }))
    },
  }
}

/** 解析 DeepSeek 官方 GET /user/balance 响应。 */
export function parseOfficialBalanceResponse(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.balance_infos)) return null
  const validRows = []
  for (const row of body.balance_infos) {
    if (!row || typeof row !== 'object' || typeof row.currency !== 'string') continue
    const currency = row.currency.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(currency)) continue
    const total = Number(row.total_balance)
    const granted = Number(row.granted_balance ?? 0)
    const topped = Number(row.topped_up_balance ?? 0)
    if (![total, granted, topped].every((n) => Number.isFinite(n))) continue
    validRows.push({
      currency,
      totalBalance: total,
      grantedBalance: granted,
      toppedUpBalance: topped,
    })
  }
  if (!validRows.length) return null
  validRows.sort((a, b) =>
    Number(b.totalBalance > 0) - Number(a.totalBalance > 0)
    || Number(b.currency === 'CNY') - Number(a.currency === 'CNY')
    || (b.totalBalance - a.totalBalance)
    || a.currency.localeCompare(b.currency),
  )
  const chosen = validRows[0]
  return {
    ...chosen,
    isAvailable: body.is_available !== false && chosen.totalBalance > 0,
  }
}

/** 解析宿主原生 deepseekAccount.getBalance() 响应；CNY 优先且绝不混加不同币种。 */
export function parseHostAccountBalance(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.status !== 'ready' || !Array.isArray(raw.value) || !Array.isArray(raw.bonusWallets)) return null
  const totals = new Map()
  for (const [rows, field] of [[raw.value, 'toppedUpBalance'], [raw.bonusWallets, 'grantedBalance']]) {
    for (const row of rows) {
      if (!row || typeof row !== 'object') return null
      const currency = String(row.currency || '').trim().toUpperCase()
      if (!['CNY', 'USD'].includes(currency)) return null
      const balStr = typeof row.balance === 'number' ? String(row.balance) : String(row.balance ?? '')
      if (!/^-?\d+(?:\.\d+)?$/.test(balStr)) return null
      const val = Number(balStr)
      if (!Number.isFinite(val)) return null
      const acc = totals.get(currency) || { toppedUpBalance: 0, grantedBalance: 0 }
      acc[field] += val
      totals.set(currency, acc)
    }
  }
  const currency = totals.has('CNY') ? 'CNY' : totals.has('USD') ? 'USD' : null
  if (!currency) return null
  const picked = totals.get(currency)
  const totalBalance = Number((picked.toppedUpBalance + picked.grantedBalance).toFixed(8))
  if (!Number.isFinite(totalBalance)) return null
  return {
    currency,
    totalBalance,
    grantedBalance: Number(picked.grantedBalance.toFixed(8)),
    toppedUpBalance: Number(picked.toppedUpBalance.toFixed(8)),
    isAvailable: totalBalance > 0,
  }
}

function accountClientMetadata() {
  let version = ''
  try {
    const manifest = createRequire(import.meta.url)('@deepseek-ai/dsh-deepseek-account/package.json')
    if (typeof manifest?.version === 'string') version = manifest.version
  } catch { /* 无宿主账号包时留空 */ }
  return {
    version,
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
    timezoneOffsetSeconds: -(new Date()).getTimezoneOffset() * 60,
  }
}

function describeOfficialError(code) {
  if (code === 'no_credentials') return '未配置 DeepSeek API 凭据（DEEPSEEK_API_KEY）'
  if (code === 'invalid_base_url') return 'DeepSeek 接口地址无效（仅允许 HTTPS）'
  if (code === 'http_401' || code === 'http_403') return 'DeepSeek API 凭据认证失败或无余额查询权限'
  if (code === 'http_429') return 'DeepSeek 余额接口触发频率限制，稍后自动重试'
  if (code === 'timeout') return 'DeepSeek 余额接口请求超时'
  if (code === 'network_error') return 'DeepSeek 余额接口网络不可达'
  if (code === 'bad_response') return 'DeepSeek 余额接口返回格式异常'
  if (code === 'fetch_unavailable') return '当前运行环境不支持网络请求'
  if (/^http_5\d\d$/.test(code)) return 'DeepSeek 余额服务暂时异常（' + code.slice(5) + '）'
  return 'DeepSeek 余额暂不可用（' + sanitizeReason(code, 48) + '）'
}

/** 从宿主上下文或通用环境/凭据文件解析 deepseek-official 的服务端凭据（绝不透传给前端）。 */
export async function resolveDefaultOfficialIdentity(ctx) {
  // 1) 优先从宿主 llm/settings/credentials 解析已配置的 deepseek-official 路由
  try {
    const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : ctx?.llm
    const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : ctx?.settings
    const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : ctx?.credentials
    if (llm && typeof llm.listConfigurableProviders === 'function' && settings && typeof settings.describe === 'function' && credentials && typeof credentials.resolve === 'function') {
      const descriptor = llm.listConfigurableProviders().find((item) => item && item.provider === OFFICIAL_PROVIDER_ID)
      if (descriptor && !descriptor.error) {
        let profile = settings.describe().find((item) => item && item.ns === descriptor.settingsNs)?.value
        for (const key of Array.isArray(descriptor.settingsPath) ? descriptor.settingsPath : []) {
          if (!profile || typeof profile !== 'object') { profile = null; break }
          profile = profile[key]
        }
        const ref = (profile && typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv.trim()) || 'DEEPSEEK_API_KEY'
        const baseURL = (profile && typeof profile.baseURL === 'string' && profile.baseURL.trim())
          || process.env.DEEPSEEK_BASE_URL
          || DEFAULT_DEEPSEEK_BASE_URL
        const resolved = await credentials.resolve({ type: 'env', name: ref }).catch(() => null)
          ?? await credentials.resolve(ref).catch(() => null)
        if (resolved && typeof resolved.value === 'string' && resolved.value.trim()) {
          return { apiKey: resolved.value.trim(), baseURL }
        }
      }
    }
  } catch { /* 回退到通用凭据读取 */ }

  // 2) 回退：读取环境变量或 $DSH_HOME/.credentials.yaml 中的 DEEPSEEK_API_KEY
  const apiKey = readCredential('DEEPSEEK_API_KEY')
  if (!apiKey) return null
  const baseURL = (typeof process.env.DEEPSEEK_BASE_URL === 'string' && process.env.DEEPSEEK_BASE_URL.trim())
    ? process.env.DEEPSEEK_BASE_URL.trim()
    : DEFAULT_DEEPSEEK_BASE_URL
  return { apiKey, baseURL }
}

/** DeepSeek 官方余额查询服务（支持 deepseek-official 与 deepseek-account）。 */
export function createDeepSeekBalanceService({
  readOfficialIdentity = () => resolveDefaultOfficialIdentity(null),
  getAccountService = () => null,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  now = () => Date.now(),
  cacheTtlMs = DEFAULT_BALANCE_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  allowHttpForTest = false,
} = {}) {
  let officialCache = null
  let officialKeySig = null
  let officialInflight = null
  let accountCache = null
  let accountInflight = null
  let accountGeneration = 0

  function buildOfficialBalanceUrl(baseURL) {
    try {
      const u = new URL(baseURL || DEFAULT_DEEPSEEK_BASE_URL)
      if (u.protocol !== 'https:' && !(allowHttpForTest && u.protocol === 'http:')) return null
      const cleanPath = u.pathname.replace(/\/+$/, '')
      u.pathname = cleanPath + '/user/balance'
      u.search = ''
      u.hash = ''
      return u.toString()
    } catch {
      return null
    }
  }

  async function queryOfficial() {
    const t = now()
    let identity = null
    try {
      identity = await readOfficialIdentity()
    } catch {
      identity = null
    }
    if (!identity || typeof identity.apiKey !== 'string' || !identity.apiKey.trim()) {
      officialKeySig = null
      officialCache = null
      return {
        ok: true,
        available: false,
        provider: OFFICIAL_PROVIDER_ID,
        source: 'official-api',
        reasonCode: 'no_credentials',
        reason: describeOfficialError('no_credentials'),
        updatedAt: t,
      }
    }

    const apiKey = identity.apiKey.trim()
    const url = buildOfficialBalanceUrl(identity.baseURL)
    if (!url) {
      return {
        ok: true,
        available: false,
        provider: OFFICIAL_PROVIDER_ID,
        source: 'official-api',
        reasonCode: 'invalid_base_url',
        reason: describeOfficialError('invalid_base_url'),
        updatedAt: t,
      }
    }

    const sig = crypto.createHash('sha256').update(url + '\0' + apiKey).digest('hex').slice(0, 16)
    if (officialKeySig !== sig) {
      officialKeySig = sig
      officialCache = null
    }
    if (officialCache && t - officialCache.checkedAt < cacheTtlMs) {
      return officialCache.payload
    }
    if (officialInflight && officialInflight.sig === sig) {
      return officialInflight.promise
    }

    const promise = (async () => {
      if (!fetchImpl) {
        return {
          ok: true,
          available: false,
          provider: OFFICIAL_PROVIDER_ID,
          source: 'official-api',
          reasonCode: 'fetch_unavailable',
          reason: describeOfficialError('fetch_unavailable'),
          updatedAt: now(),
        }
      }
      let errorCode = null
      let parsed = null
      try {
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(timeoutMs)
          : undefined
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: {
            Authorization: 'Bearer ' + apiKey,
            Accept: 'application/json',
            'User-Agent': 'dsh-agent-quota',
          },
          signal,
        })
        if (!res.ok) {
          errorCode = 'http_' + (Number(res.status) || 0)
        } else {
          let body = null
          try { body = await res.json() } catch { body = null }
          parsed = parseOfficialBalanceResponse(body)
          if (!parsed) errorCode = 'bad_response'
        }
      } catch (e) {
        const aborted = e && (e.name === 'TimeoutError' || e.name === 'AbortError')
        errorCode = aborted ? 'timeout' : 'network_error'
      }

      const checkedAt = now()
      if (officialKeySig !== sig) {
        return {
          ok: true,
          available: false,
          provider: OFFICIAL_PROVIDER_ID,
          source: 'official-api',
          reasonCode: 'credentials_changed',
          reason: '凭据已更新，请重新查询',
          updatedAt: checkedAt,
        }
      }

      if (parsed) {
        const payload = {
          ok: true,
          available: true,
          provider: OFFICIAL_PROVIDER_ID,
          source: 'official-api',
          currency: parsed.currency,
          totalBalance: parsed.totalBalance,
          grantedBalance: parsed.grantedBalance,
          toppedUpBalance: parsed.toppedUpBalance,
          isAvailable: parsed.isAvailable,
          stale: false,
          updatedAt: checkedAt,
        }
        officialCache = { checkedAt, value: payload, payload }
        return payload
      }

      const reason = describeOfficialError(errorCode || 'unknown')
      if (officialCache?.value) {
        const stalePayload = {
          ...officialCache.value,
          stale: true,
          errorCode,
          reason,
        }
        officialCache = { checkedAt, value: officialCache.value, payload: stalePayload }
        return stalePayload
      }
      const failPayload = {
        ok: true,
        available: false,
        provider: OFFICIAL_PROVIDER_ID,
        source: 'official-api',
        reasonCode: errorCode || 'unavailable',
        reason,
        updatedAt: checkedAt,
      }
      officialCache = { checkedAt, value: null, payload: failPayload }
      return failPayload
    })().finally(() => {
      if (officialInflight && officialInflight.promise === promise) officialInflight = null
    })

    officialInflight = { sig, promise }
    return promise
  }

  async function queryAccount() {
    const t = now()
    const svc = getAccountService?.()
    if (!svc || typeof svc.getBalance !== 'function') {
      return {
        ok: true,
        available: false,
        provider: 'deepseek-account',
        source: 'host-account',
        reasonCode: 'account_service_unavailable',
        reason: '当前宿主未提供 DeepSeek 账号登录态余额服务',
        updatedAt: t,
      }
    }
    const gen = accountGeneration
    if (accountCache && accountCache.gen === gen && t - accountCache.checkedAt < cacheTtlMs) {
      return accountCache.payload
    }
    if (accountInflight && accountInflight.gen === gen) {
      return accountInflight.promise
    }
    const promise = (async () => {
      let raw = null
      let failed = false
      try {
        raw = await svc.getBalance(accountClientMetadata())
      } catch {
        failed = true
      }
      const checkedAt = now()
      if (gen !== accountGeneration) {
        return {
          ok: true,
          available: false,
          provider: 'deepseek-account',
          source: 'host-account',
          reasonCode: 'credentials_changed',
          reason: '账号登录态已更新，请重试',
          updatedAt: checkedAt,
        }
      }
      const parsed = failed ? null : parseHostAccountBalance(raw)
      if (parsed) {
        const payload = {
          ok: true,
          available: true,
          provider: 'deepseek-account',
          source: 'host-account',
          currency: parsed.currency,
          totalBalance: parsed.totalBalance,
          grantedBalance: parsed.grantedBalance,
          toppedUpBalance: parsed.toppedUpBalance,
          isAvailable: parsed.isAvailable,
          stale: false,
          updatedAt: checkedAt,
        }
        accountCache = { gen, checkedAt, value: payload, payload }
        return payload
      }
      const status = raw && typeof raw.status === 'string' ? raw.status : null
      const reasonCode = failed ? 'account_query_failed' : (status && status !== 'ready' ? 'account_' + status : 'account_not_ready')
      const reason = failed
        ? '查询宿主 DeepSeek 账号余额失败'
        : 'DeepSeek 账号未登录或余额尚未就绪'
      const failPayload = {
        ok: true,
        available: false,
        provider: 'deepseek-account',
        source: 'host-account',
        reasonCode,
        reason,
        updatedAt: checkedAt,
      }
      accountCache = { gen, checkedAt, value: null, payload: failPayload }
      return failPayload
    })().finally(() => {
      if (accountInflight && accountInflight.promise === promise) accountInflight = null
    })
    accountInflight = { gen, promise }
    return promise
  }

  return {
    async getBalance(provider) {
      if (provider === OFFICIAL_PROVIDER_ID) return queryOfficial()
      if (provider === 'deepseek-account') return queryAccount()
      return {
        ok: true,
        available: false,
        provider: typeof provider === 'string' ? provider : null,
        source: null,
        reasonCode: 'unsupported_provider',
        reason: '仅支持查询 DeepSeek 官方渠道余额（deepseek-official / deepseek-account）',
        updatedAt: now(),
      }
    },
    async getOfficialBalance({ preferredProvider = null, onlyPreferred = false } = {}) {
      const order = preferredProvider === 'deepseek-account'
        ? ['deepseek-account', OFFICIAL_PROVIDER_ID]
        : [OFFICIAL_PROVIDER_ID, 'deepseek-account']
      // 已知当前实际接入时只读这一条线路，不能拿另一份账户余额来顶替。
      if (onlyPreferred === true) order.splice(1)
      const attempts = []
      for (const p of order) {
        const res = await (p === 'deepseek-account' ? queryAccount() : queryOfficial())
        if (res && res.available) return res
        attempts.push({
          provider: p,
          reasonCode: res?.reasonCode || 'unavailable',
          reason: res?.reason || '暂不可用',
        })
      }
      const summaryReason = attempts.map((a) => `${a.provider === 'deepseek-account' ? '账号' : 'API'}：${a.reason}`).join('；')
      return {
        ok: true,
        available: false,
        provider: order[0],
        source: null,
        reasonCode: attempts[0]?.reasonCode || 'no_credentials',
        reason: summaryReason || '未检测到可用的 DeepSeek 余额来源',
        attempts,
        updatedAt: now(),
      }
    },
    invalidateAccount() {
      accountGeneration += 1
      accountCache = null
      accountInflight = null
    },
    invalidateAll() {
      officialKeySig = null
      officialCache = null
      officialInflight = null
      accountGeneration += 1
      accountCache = null
      accountInflight = null
    },
  }
}

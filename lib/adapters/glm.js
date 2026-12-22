// GLM（嘎啦嘛）额度适配器。
// 1) 优先：智谱 BigModel GLM Coding Plan 订阅配额（只读、不消耗 Token）。独立编码 Key 与按量 API Key 不通用。
//    GET https://open.bigmodel.cn/api/monitor/usage/quota/limit
//    返回 data.limits[]：CREDIT_LIMIT / TOKENS_LIMIT（unit=3 小时窗口、unit=6 周窗口）+ nextResetTime，data.level 标识订阅档位。
// 2) 回退：仅有传统 BIGMODEL_API_KEY 时，沿用资源包余量接口 GET /api/biz/tokenAccounts/list/my，保持旧用户行为不回归。
import { clampPercent, readCredential, sanitizeReason } from '../util.js'

const CODING_QUOTA_ENDPOINT = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit'
const PACKAGE_ENDPOINT = 'https://open.bigmodel.cn/api/biz/tokenAccounts/list/my'
const CODING_KEY_REFS = ['BIGMODEL_CODING_API_KEY', 'ZAI_CODING_CN_API_KEY', 'GLM_CODING_API_KEY']
const LEGACY_KEY_REF = 'BIGMODEL_API_KEY'

function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function toMs(value) {
  const n = toNumber(value)
  if (n === null || n <= 0) return null
  const ms = n > 1e12 ? n : n * 1000
  return Number.isSafeInteger(Math.round(ms)) ? Math.round(ms) : null
}

function titleCase(value) {
  return String(value || '').trim().replace(/\b[a-z]/g, (c) => c.toUpperCase())
}

/**
 * 解析智谱 Coding Plan `/api/monitor/usage/quota/limit`。
 * - 仅把明确的官方额度窗口转成环形进度；优先 remaining/usage 计算剩余比例，其次 currentValue，再其次 percentage。
 * - 无法定价/无有效窗口返回 rings=[]，由 probe 给出明确失败原因；绝不伪造数字。
 * @returns {{rings: Array<object>, planLevel: string|null, planLabel: string, upstreamCode?: number, upstreamMessage?: string}}
 */
export function parseGlmCodingQuota(body) {
  const empty = { rings: [], planLevel: null, planLabel: 'GLM Coding Plan' }
  if (!body || typeof body !== 'object') return empty
  const code = toNumber(body.code)
  if (code !== null && code !== 200 && code !== 0) {
    return { ...empty, upstreamCode: code, upstreamMessage: sanitizeReason(body.msg || body.message || 'unknown', 160) }
  }
  const data = body.data && typeof body.data === 'object' ? body.data : body
  const level = typeof data.level === 'string' && data.level.trim() ? data.level.trim().toLowerCase() : null
  const planLabel = 'Coding Plan' + (level ? ' ' + titleCase(level) : '')
  const sourceLimits = Array.isArray(data.limits) ? data.limits : (Array.isArray(body.limits) ? body.limits : [])
  const rings = []
  const seen = new Set()
  for (const item of sourceLimits) {
    if (!item || typeof item !== 'object') continue
    const type = String(item.type || '').toUpperCase()
    if (type !== 'CREDIT_LIMIT' && type !== 'TOKENS_LIMIT') continue
    const total = toNumber(item.usage ?? item.limit ?? item.total)
    if (total === null || total <= 0) continue
    const usedRaw = toNumber(item.currentValue ?? item.used)
    let remaining = toNumber(item.remaining)
    if (remaining === null && usedRaw !== null) remaining = Math.max(0, total - usedRaw)
    if (remaining === null) {
      const usedPercentage = toNumber(item.percentage)
      if (usedPercentage !== null) remaining = total * Math.max(0, 1 - usedPercentage / 100)
    }
    if (remaining === null) continue
    remaining = Math.max(0, Math.min(total, remaining))
    const remainingPercent = clampPercent((remaining / total) * 100)
    if (remainingPercent === null) continue
    const unit = toNumber(item.unit)
    const number = toNumber(item.number)
    const idPrefix = type === 'TOKENS_LIMIT' ? 'coding-tokens' : 'coding'
    let id
    let kind
    let windowLabel
    if (unit === 3) {
      const hours = number && number > 0 ? Math.round(number) : 5
      id = `${idPrefix}-${hours}h`
      kind = 'short'
      windowLabel = `${hours} 小时额度`
    } else if (unit === 6) {
      const weeks = number && number > 1 ? Math.round(number) : 1
      id = `${idPrefix}-weekly`
      kind = 'long'
      windowLabel = weeks === 1 ? '周额度' : `${weeks} 周额度`
    } else {
      id = `${idPrefix}-${unit === null ? 'unknown' : Math.round(unit)}-${number === null ? 'window' : Math.round(number)}`
      kind = 'long'
      windowLabel = `${number === null ? '周期' : Math.round(number)} 额度`
    }
    if (seen.has(id)) continue
    seen.add(id)
    const ring = {
      id,
      label: `${planLabel} · ${windowLabel}`,
      kind,
      remainingPercent,
      usedPercent: clampPercent(100 - remainingPercent),
      percentBasis: 'official',
      resetsAt: toMs(item.nextResetTime ?? item.resetTime),
      expiresAt: null,
    }
    if (type === 'CREDIT_LIMIT') {
      ring.unit = 'credits'
      ring.remainingAmount = remaining
      ring.totalAmount = total
      ring.usedAmount = Math.max(0, total - remaining)
    } else {
      ring.unit = 'tokens'
      ring.remainingTokens = remaining
      ring.totalTokens = total
    }
    rings.push(ring)
  }
  rings.sort((a, b) => Number(a.kind === 'long') - Number(b.kind === 'long'))
  return { rings, planLevel: level, planLabel }
}

// ---------- 传统 BigModel API Key 资源包（保留兼容） ----------

function isGlm53TokenPackage(row) {
  if (!row || typeof row !== 'object') return false
  const model = String(row.suitableModel ?? '')
  if (!/glm-5\.3/i.test(model) || /flash/i.test(model)) return false
  if (row.consumeType && row.consumeType !== 'TOKENS') return false
  return Number.isFinite(Number(row.tokensMagnitude)) && Number(row.tokensMagnitude) > 0
}

function toCnMs(value) {
  if (value === null || value === undefined || value === '') return null
  let text = String(value).trim()
  // 接口返回的是北京时间无时区字符串，显式补 +08:00，避免宿主时区不同导致偏差。
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/.test(text)) text = text.replace(' ', 'T') + '+08:00'
  const ts = Date.parse(text)
  return Number.isFinite(ts) ? ts : null
}

function buildPackageSnapshot(rows, sampledAt) {
  const active = rows.filter((r) => r.status === 'EFFECTIVE')
  if (active.length) {
    const total = active.reduce((s, r) => s + Number(r.tokensMagnitude || 0), 0)
    const remaining = active.reduce((s, r) => s + Math.max(0, Number(r.availableBalance ?? r.tokenBalance ?? 0)), 0)
    const expiries = active.map((r) => toCnMs(r.expirationTime || r.packageExpirationTime)).filter((v) => v !== null)
    const expiresAt = expiries.length ? Math.max(...expiries) : null
    const percent = total > 0 ? clampPercent((remaining / total) * 100) : null
    return {
      channel: 'glm', sampledAt, fetchedAt: sampledAt, source: 'live',
      planType: 'token-package',
      rings: [{
        id: 'package', label: 'GLM-5.3 Token 资源包', kind: 'package',
        remainingPercent: percent, usedPercent: percent === null ? null : clampPercent(100 - percent),
        remainingTokens: remaining, totalTokens: total,
        resetsAt: null, expiresAt,
        packages: active.length,
      }],
    }
  }
  // 没有生效中的包，但历史上确实有 GLM-5.3 资源包已用完 → 额度耗尽（0%），不是“不支持”。
  const usedUp = rows.filter((r) => isGlm53TokenPackage(r) && (r.status === 'USED_UP' || r.status === 'EXPIRED' || Number(r.availableBalance) === 0))
  if (usedUp.length) {
    const total = usedUp.reduce((s, r) => s + Number(r.tokensMagnitude || 0), 0)
    return {
      channel: 'glm', sampledAt, fetchedAt: sampledAt, source: 'live',
      planType: 'token-package',
      rings: [{
        id: 'package', label: 'GLM-5.3 Token 资源包', kind: 'package',
        remainingPercent: 0, usedPercent: 100, remainingTokens: 0, totalTokens: total,
        resetsAt: null, expiresAt: null, deprecated: true,
      }],
    }
  }
  return null
}

function hasUsableQuota(data) {
  const rings = data && Array.isArray(data.rings) ? data.rings : []
  return rings.some((ring) => !ring.deprecated && typeof ring.remainingPercent === 'number' && ring.remainingPercent > 0)
}

async function probeCoding({ codingKey, codingRef, fetchImpl, timeoutMs, now }) {
  let response
  try {
    response = await fetchImpl(CODING_QUOTA_ENDPOINT, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + codingKey, Accept: 'application/json', 'User-Agent': 'dsh-agent-quota' },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
    return { ok: false, state: 'error', reason: timeout ? '智谱 Coding Plan 配额接口请求超时' : '智谱 Coding Plan 接口网络异常：' + sanitizeReason(e?.message ?? e) }
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, state: 'unauthenticated', reason: '智谱 Coding Plan 凭据未授权（HTTP ' + response.status + '），请检查 ' + codingRef }
  }
  if (!response.ok) return { ok: false, state: 'error', reason: '智谱 Coding Plan 接口返回 HTTP ' + response.status }
  let body
  try { body = await response.json() } catch { return { ok: false, state: 'error', reason: '智谱 Coding Plan 接口返回的不是合法 JSON' } }
  const parsed = parseGlmCodingQuota(body)
  if (parsed.upstreamCode !== undefined) {
    if (parsed.upstreamCode === 1000 || parsed.upstreamCode === 1001) {
      return { ok: false, state: 'unauthenticated', reason: '智谱 Coding Plan 凭据鉴权失败（code ' + parsed.upstreamCode + '），请检查 ' + codingRef }
    }
    if (parsed.upstreamCode === 1002) return { ok: false, state: 'error', reason: '智谱 Coding Plan 接口触发频率限制（code 1002）' }
    return { ok: false, state: 'error', reason: '智谱 Coding Plan 接口返回错误（code ' + parsed.upstreamCode + '）' }
  }
  if (!parsed.rings.length) return { ok: false, state: 'unsupported', reason: '智谱 Coding Plan 响应中没有可用的 5 小时/周额度窗口' }
  return {
    ok: true,
    data: {
      channel: 'glm', sampledAt: now, fetchedAt: now, source: 'live',
      sourceLabel: '智谱 GLM Coding Plan 官方配额接口实时读取',
      planType: 'glm-coding', planLevel: parsed.planLevel, planLabel: parsed.planLabel,
      productKind: 'subscription', apiKind: 'coding-plan-quota',
      routeAccess: 'coding',
      rings: parsed.rings,
    },
  }
}

async function probeLegacyPackage({ legacyKey, fetchImpl, timeoutMs, now }) {
  let response
  try {
    response = await fetchImpl(PACKAGE_ENDPOINT, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + legacyKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
    return { ok: false, state: 'error', reason: timeout ? '智谱接口请求超时' : '智谱接口网络异常：' + sanitizeReason(e?.message ?? e) }
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, state: 'unauthenticated', reason: '智谱接口鉴权未通过（HTTP ' + response.status + '），请检查 ' + LEGACY_KEY_REF }
  }
  if (!response.ok) return { ok: false, state: 'error', reason: '智谱接口返回 HTTP ' + response.status }
  let body
  try { body = await response.json() } catch { return { ok: false, state: 'error', reason: '智谱接口返回的不是合法 JSON' } }
  const rows = Array.isArray(body?.rows) ? body.rows : (Array.isArray(body?.data) ? body.data : null)
  if (!rows) return { ok: false, state: 'unsupported', reason: '智谱接口响应结构变化，找不到资源包列表' }
  const relevant = rows.filter(isGlm53TokenPackage)
  const snap = buildPackageSnapshot(relevant, now)
  if (!snap) return { ok: false, state: 'unsupported', reason: '当前账号没有 GLM-5.3 的 Token 资源包' }
  return { ok: true, data: { ...snap, productKind: 'resource-package', apiKind: 'token-accounts', routeAccess: 'package' } }
}

/**
 * 同厂多产品的自动路由：
 * - Coding Plan 订阅与按量 Token 资源包使用不同凭据名、不同官方接口、不同响应结构；不能拿一套响应硬解析另一套。
 * - 订阅有效且仍有可用额度时选订阅（5h/周窗口）；未配置订阅 Key 时用资源包。
 * - 两者都配置时，仅当订阅报错或额度全为 0，才改查资源包；只有资源包确实仍有可用额度才自动切过去，并在 note 里说明。
 * - 资源包已用尽/过期（deprecated 0%）时不会覆盖订阅的状态或错误；老产品仅作兼容，不参与正常订阅展示。
 */
export async function probe(ctx = {}) {
  const now = ctx.now ?? Date.now()
  const fetchImpl = ctx.fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
  const timeoutMs = ctx.timeoutMs ?? 15000
  const readCred = typeof ctx.readCredential === 'function' ? ctx.readCredential : readCredential
  if (!fetchImpl) return { ok: false, state: 'error', reason: '当前运行环境不支持网络请求' }

  // 上游已经确认当前正在用哪一个 DSH provider 时，严格按这个接入取数。
  // 另一接入即使还有余额、或这一个失败/归零，也绝不能拿来顶替，否则额度会被显示到错误的计费产品上。
  const preferredAccess = ctx.preferredAccess === 'coding' || ctx.preferredAccess === 'package' ? ctx.preferredAccess : null
  const preferredProviderId = typeof ctx.preferredProviderId === 'string' ? ctx.preferredProviderId : null
  const configuredRoute = preferredProviderId
    ? (Array.isArray(ctx.identity?.routes) ? ctx.identity.routes.find((r) => r?.providerId === preferredProviderId) : null)
    : null

  if (preferredAccess === 'coding') {
    let key = null
    let ref = preferredProviderId || 'BIGMODEL_CODING_API_KEY'
    if (configuredRoute) {
      key = configuredRoute.apiKey || null
      ref = configuredRoute.apiKeyEnv || configuredRoute.providerId || ref
      if (!key || !String(key).trim()) {
        const localKey = readCred(ref)
        if (typeof localKey === 'string' && localKey.trim()) key = localKey.trim()
      }
      if (!key) return { ok: false, state: 'unauthenticated', reason: `当前 GLM Coding Plan 接入（${preferredProviderId}）没有可用的宿主凭据` }
    } else {
      for (const name of CODING_KEY_REFS) {
        const value = readCred(name)
        if (value) { key = value; ref = name; break }
      }
    }
    if (!key) return { ok: false, state: 'unauthenticated', reason: `当前接入是 GLM Coding Plan，但没有可用的订阅凭据（${ref}）` }
    return await probeCoding({ codingKey: key, codingRef: ref, fetchImpl, timeoutMs, now })
  }

  if (preferredAccess === 'package') {
    let key = null
    let ref = preferredProviderId || LEGACY_KEY_REF
    if (configuredRoute) {
      key = configuredRoute.apiKey || null
      ref = configuredRoute.apiKeyEnv || configuredRoute.providerId || ref
      if (!key || !String(key).trim()) {
        const localKey = readCred(ref)
        if (typeof localKey === 'string' && localKey.trim()) key = localKey.trim()
      }
      if (!key) return { ok: false, state: 'unauthenticated', reason: `当前 GLM 资源包接入（${preferredProviderId}）没有可用的宿主凭据` }
    } else {
      key = readCred(LEGACY_KEY_REF)
      ref = LEGACY_KEY_REF
    }
    if (!key) return { ok: false, state: 'unauthenticated', reason: `当前接入是 GLM 资源包，但没有可用的资源包凭据（${ref}）` }
    return await probeLegacyPackage({ legacyKey: key, fetchImpl, timeoutMs, now })
  }

  let codingKey = null
  let codingRef = null
  for (const ref of CODING_KEY_REFS) {
    const value = readCred(ref)
    if (value) { codingKey = value; codingRef = ref; break }
  }
  const legacyKey = readCred(LEGACY_KEY_REF)
  if (!codingKey && !legacyKey) {
    return { ok: false, state: 'unauthenticated', reason: '未配置 GLM Coding Plan 凭据（BIGMODEL_CODING_API_KEY）或 BIGMODEL_API_KEY，读不到额度' }
  }

  let codingRes = null
  if (codingKey) {
    codingRes = await probeCoding({ codingKey, codingRef, fetchImpl, timeoutMs, now })
    if (codingRes.ok && hasUsableQuota(codingRes.data)) return codingRes
  }

  let legacyRes = null
  if (legacyKey) {
    legacyRes = await probeLegacyPackage({ legacyKey, fetchImpl, timeoutMs, now })
    if (legacyRes.ok && (!codingRes || hasUsableQuota(legacyRes.data))) {
      if (codingRes) {
        const why = codingRes.ok ? 'Coding Plan 当前窗口已无可用额度' : codingRes.reason
        legacyRes.data = { ...legacyRes.data, note: '已自动切换至可用的 Token 资源包：Coding Plan 未提供可用额度（' + why + '）' }
      }
      return legacyRes
    }
  }

  // 订阅已耗尽仍优先显示它的 0%（不拿已用尽的老资源包覆盖）；订阅报错且老资源包也不可用时保留更具体的订阅错误。
  if (codingRes) return codingRes
  return legacyRes || { ok: false, state: 'unsupported', reason: 'GLM 产品探测未返回可用数据' }
}

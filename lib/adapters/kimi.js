// Kimi / Moonshot 只读额度与余额适配器：
//   1) Kimi Code 订阅额度：GET https://api.kimi.com/coding/v1/usages（真实官方百分比窗口，直接驱动六档）
//   2) Moonshot API 余额：GET https://api.moonshot.cn/v1/users/me/balance（金额，不伪造百分比；余额<=0 判耗尽，配参考预算启用预算水位）
import { clampPercent, sanitizeReason } from '../util.js'
import { evaluateBalanceStatus, parseSafeBaseUrl } from '../providerIdentity.js'

const DEFAULT_KIMI_CODING_BASE = 'https://api.kimi.com/coding'
const DEFAULT_MOONSHOT_BASE = 'https://api.moonshot.cn'
const KIMI_CODE_UA = 'KimiCLI/1.6'

function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function parseTimestamp(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : Math.round(value * 1000)
  }
  const ts = Date.parse(String(value))
  return Number.isFinite(ts) ? ts : null
}

function formatKimiWindowLabel(win) {
  const duration = num(win?.duration)
  const unit = String(win?.timeUnit || '').toUpperCase()
  if (duration === null || duration <= 0) return '短周期额度'
  if (unit.includes('MINUTE')) {
    const mins = Math.round(duration)
    if (mins >= 60 && mins % 60 === 0) return `${mins / 60} 小时额度`
    return `${mins} 分钟额度`
  }
  if (unit.includes('HOUR')) return `${Math.round(duration)} 小时额度`
  return `${Math.round(duration)} 周期额度`
}

const RATIO_WINDOW_META = {
  limit_5h: { id: 'kimi-5h', label: '5 小时额度', kind: 'short' },
  limit_7d: { id: 'kimi-weekly', label: '周额度', kind: 'long' },
  limit_week: { id: 'kimi-weekly', label: '周额度', kind: 'long' },
  limit_weekly: { id: 'kimi-weekly', label: '周额度', kind: 'long' },
  limit_month: { id: 'kimi-monthly', label: '月额度', kind: 'long' },
  limit_month_total: { id: 'kimi-monthly', label: '月总额度', kind: 'long' },
  limit_month_code: { id: 'kimi-monthly-code', label: '月代码额度', kind: 'long' },
}

/** 解析 Kimi Code `/coding/v1/usages` 响应（兼容新 `usages.*.used_ratio` 与经典 `usage` + `limits[]`）。 */
export function parseKimiCodingUsages(body) {
  if (!body || typeof body !== 'object') return null
  const rings = []
  const seen = new Set()
  const addRing = (ring) => {
    if (!ring || !ring.id || seen.has(ring.id)) return
    if (ring.remainingPercent === null || !Number.isFinite(ring.remainingPercent)) return
    seen.add(ring.id)
    rings.push(ring)
  }

  // 形态 A：plan-ratio (`usages.limit_5h.used_ratio` 等)
  if (body.usages && typeof body.usages === 'object' && !Array.isArray(body.usages)) {
    for (const [key, entry] of Object.entries(body.usages)) {
      if (!entry || typeof entry !== 'object') continue
      const usedRatio = num(entry.used_ratio ?? entry.usedRatio)
      if (usedRatio === null || usedRatio < 0 || usedRatio > 1.0001) continue
      const meta = RATIO_WINDOW_META[key] || {
        id: 'kimi-' + key.replace(/[^a-z0-9_-]/gi, '-').toLowerCase(),
        label: key.replace(/^limit_/, '') + ' 额度',
        kind: /5h|hour|min/i.test(key) ? 'short' : 'long',
      }
      const usedPercent = clampPercent(usedRatio * 100)
      const remainingPercent = clampPercent(100 - usedPercent)
      addRing({
        id: meta.id,
        label: meta.label,
        kind: meta.kind,
        remainingPercent,
        usedPercent,
        percentBasis: 'official',
        resetsAt: parseTimestamp(entry.reset_time ?? entry.resetTime),
        expiresAt: null,
      })
    }
  }

  // 形态 B：经典 `limits[]`（短周期速率窗）+ 顶层 `usage`（周额度）
  const limits = Array.isArray(body.limits) ? body.limits : (body.limits && typeof body.limits === 'object' ? [body.limits] : [])
  limits.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return
    const detail = item.detail && typeof item.detail === 'object' ? item.detail : item
    const limit = num(detail.limit)
    if (limit === null || limit <= 0) return
    const remaining = num(detail.remaining)
    const used = num(detail.used)
    let remPct = null
    if (remaining !== null) remPct = clampPercent((remaining / limit) * 100)
    else if (used !== null) remPct = clampPercent(((limit - used) / limit) * 100)
    if (remPct === null) return
    const label = typeof item.scope === 'string' && item.scope.trim()
      ? item.scope.trim()
      : (typeof item.window === 'string' && item.window.trim() ? item.window.trim() : formatKimiWindowLabel(item.window))
    addRing({
      id: idx === 0 ? 'kimi-short' : `kimi-limit-${idx}`,
      label,
      kind: 'short',
      remainingPercent: remPct,
      usedPercent: clampPercent(100 - remPct),
      percentBasis: 'official',
      resetsAt: parseTimestamp(detail.resetTime ?? detail.reset_time ?? item.resetTime),
      expiresAt: null,
    })
  })

  if (body.usage && typeof body.usage === 'object') {
    const detail = body.usage.detail && typeof body.usage.detail === 'object' ? body.usage.detail : body.usage
    const limit = num(detail.limit)
    if (limit !== null && limit > 0) {
      const remaining = num(detail.remaining)
      const used = num(detail.used)
      let remPct = null
      if (remaining !== null) remPct = clampPercent((remaining / limit) * 100)
      else if (used !== null) remPct = clampPercent(((limit - used) / limit) * 100)
      if (remPct !== null) {
        addRing({
          id: 'kimi-weekly',
          label: '周额度',
          kind: 'long',
          remainingPercent: remPct,
          usedPercent: clampPercent(100 - remPct),
          percentBasis: 'official',
          resetsAt: parseTimestamp(detail.resetTime ?? detail.reset_time ?? body.usage.resetTime),
          expiresAt: null,
        })
      }
    }
  }

  if (!rings.length) return null
  rings.sort((a, b) => Number(a.kind === 'long') - Number(b.kind === 'long'))
  return { rings }
}

/** 解析 Moonshot `GET /v1/users/me/balance` 响应。 */
export function parseMoonshotBalance(body, { baseURL = DEFAULT_MOONSHOT_BASE } = {}) {
  if (!body || typeof body !== 'object') return null
  if (body.code !== undefined && Number(body.code) !== 0 && body.status !== true) {
    return { upstreamError: sanitizeReason(body.message || body.msg || `code=${body.code}`) }
  }
  const data = body.data && typeof body.data === 'object' ? body.data : body
  const available = num(data.available_balance ?? data.total_balance)
  if (available === null) return null
  const cash = num(data.cash_balance)
  const voucher = num(data.voucher_balance)
  let currency = typeof data.currency === 'string' && /^[A-Z]{3}$/i.test(data.currency.trim())
    ? data.currency.trim().toUpperCase()
    : null
  if (!currency) {
    currency = /\.ai(?:\/|$)/i.test(String(baseURL)) ? 'USD' : 'CNY'
  }
  return {
    currency,
    availableBalance: available,
    cashBalance: cash,
    voucherBalance: voucher,
  }
}

async function fetchKimiCode(identity, { fetchImpl, timeoutMs, allowHttpForTest }) {
  const base = parseSafeBaseUrl(identity.baseURL, DEFAULT_KIMI_CODING_BASE, { allowHttpForTest })
  if (!base) return { ok: false, state: 'error', reason: 'Kimi Code 接口地址无效（仅允许 HTTPS）' }
  const url = /\/v1\/usages$/i.test(base) ? base : (base.endsWith('/coding') ? `${base}/v1/usages` : `${base}/v1/usages`)
  let res
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + identity.apiKey,
        Accept: 'application/json',
        'User-Agent': KIMI_CODE_UA,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
    return { ok: false, state: 'error', reason: timeout ? 'Kimi Code 额度接口请求超时' : 'Kimi Code 接口网络异常：' + sanitizeReason(e?.message ?? e) }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, state: 'unauthenticated', reason: `Kimi Code 凭据未授权（HTTP ${res.status}）` }
  }
  if (res.status === 429) return { ok: false, state: 'error', reason: 'Kimi Code 接口触发频率限制（HTTP 429）' }
  if (!res.ok) return { ok: false, state: 'error', reason: `Kimi Code 接口返回 HTTP ${res.status}` }
  let body
  try { body = await res.json() } catch { return { ok: false, state: 'error', reason: 'Kimi Code 接口返回的不是合法 JSON' } }
  const parsed = parseKimiCodingUsages(body)
  if (!parsed) return { ok: false, state: 'unsupported', reason: 'Kimi Code 接口响应缺少可用额度窗口字段' }
  return { ok: true, data: parsed }
}

async function fetchMoonshot(identity, { fetchImpl, timeoutMs, allowHttpForTest }) {
  const base = parseSafeBaseUrl(identity.baseURL, DEFAULT_MOONSHOT_BASE, { allowHttpForTest })
  if (!base) return { ok: false, state: 'error', reason: 'Moonshot 接口地址无效（仅允许 HTTPS）' }
  const url = /\/v1\/users\/me\/balance$/i.test(base)
    ? base
    : (base.endsWith('/v1') ? `${base}/users/me/balance` : `${base}/v1/users/me/balance`)
  let res
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + identity.apiKey,
        Accept: 'application/json',
        'User-Agent': 'dsh-agent-quota',
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
    return { ok: false, state: 'error', reason: timeout ? 'Moonshot 余额接口请求超时' : 'Moonshot 余额接口网络异常：' + sanitizeReason(e?.message ?? e) }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, state: 'unauthenticated', reason: `Moonshot API 凭据未授权（HTTP ${res.status}），请检查 MOONSHOT_API_KEY` }
  }
  if (res.status === 429) return { ok: false, state: 'error', reason: 'Moonshot 余额接口触发频率限制（HTTP 429）' }
  if (!res.ok) return { ok: false, state: 'error', reason: `Moonshot 余额接口返回 HTTP ${res.status}` }
  let body
  try { body = await res.json() } catch { return { ok: false, state: 'error', reason: 'Moonshot 余额接口返回的不是合法 JSON' } }
  const parsed = parseMoonshotBalance(body, { baseURL: base })
  if (!parsed) return { ok: false, state: 'error', reason: 'Moonshot 余额接口响应缺少 available_balance 字段' }
  if (parsed.upstreamError) return { ok: false, state: 'error', reason: `Moonshot 余额接口返回错误：${parsed.upstreamError}` }
  return { ok: true, data: parsed }
}

export async function probe(ctx = {}) {
  const now = ctx.now ?? Date.now()
  const fetchImpl = ctx.fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
  const timeoutMs = ctx.timeoutMs ?? 12000
  const allowHttpForTest = ctx.allowHttpForTest === true
  const identity = ctx.identity || {}
  const preferredAccess = ctx.preferredAccess === 'coding' || ctx.preferredAccess === 'moonshot' ? ctx.preferredAccess : null
  // 接入已知时只查询这一条计费线路；另一端即使可用也属于另一份账单，不能拿来补充或顶替。
  const coding = preferredAccess === 'moonshot' ? null : (identity.coding || null)
  const moonshot = preferredAccess === 'coding' ? null : (identity.moonshot || null)

  if (!coding && !moonshot) {
    if (preferredAccess === 'coding') {
      return { ok: false, state: 'unauthenticated', reason: '当前接入是 Kimi Code，但没有可用的 Coding 凭据' }
    }
    if (preferredAccess === 'moonshot') {
      return { ok: false, state: 'unauthenticated', reason: '当前接入是 Moonshot API，但没有可用的 MOONSHOT_API_KEY' }
    }
    return {
      ok: false,
      state: 'unconfigured',
      reason: '未配置 Kimi / Moonshot 凭据（支持 KIMI_CODING_API_KEY / KIMI_API_KEY / MOONSHOT_API_KEY）',
    }
  }
  if (!fetchImpl) return { ok: false, state: 'error', reason: '当前运行环境不支持网络请求' }

  const [codingRes, moonshotRes] = await Promise.all([
    coding ? fetchKimiCode(coding, { fetchImpl, timeoutMs, allowHttpForTest }) : Promise.resolve(null),
    moonshot ? fetchMoonshot(moonshot, { fetchImpl, timeoutMs, allowHttpForTest }) : Promise.resolve(null),
  ])

  const budgetRef = ctx.settings?.balanceBudgets?.kimi ?? null
  const moonshotBal = moonshotRes && moonshotRes.ok ? moonshotRes.data : null

  if (preferredAccess === 'coding') {
    if (!codingRes || !codingRes.ok) return codingRes || { ok: false, state: 'error', reason: 'Kimi Code 额度读取失败' }
    return {
      ok: true,
      data: {
        channel: 'kimi', character: 'kimi', sampledAt: now, fetchedAt: now, source: 'live',
        sourceLabel: 'Kimi Code 官方接口实时读取', planType: 'kimi-code', dataMode: 'quota', routeAccess: 'coding',
        rings: codingRes.data.rings,
      },
    }
  }

  if (preferredAccess === 'moonshot') {
    if (!moonshotBal) return moonshotRes || { ok: false, state: 'error', reason: 'Moonshot 余额读取失败' }
    const evalBal = evaluateBalanceStatus({
      balanceAmount: moonshotBal.availableBalance,
      budgetReference: budgetRef,
      isAvailable: moonshotBal.availableBalance > 0,
    })
    return {
      ok: true,
      data: {
        channel: 'kimi', character: 'kimi', sampledAt: now, fetchedAt: now, source: 'live',
        sourceLabel: 'Moonshot 官方余额接口实时读取', planType: 'moonshot-balance', dataMode: 'balance', routeAccess: 'moonshot',
        balance: {
          currency: moonshotBal.currency, amount: moonshotBal.availableBalance,
          cashBalance: moonshotBal.cashBalance, voucherBalance: moonshotBal.voucherBalance,
          budgetReference: evalBal.budgetReference, percentBasis: evalBal.percentBasis,
        },
        rings: [{
          id: 'balance', label: 'Moonshot 可用余额', kind: 'balance', currency: moonshotBal.currency,
          balanceAmount: moonshotBal.availableBalance, cashBalance: moonshotBal.cashBalance, voucherBalance: moonshotBal.voucherBalance,
          budgetReference: evalBal.budgetReference, percentBasis: evalBal.percentBasis,
          remainingPercent: evalBal.remainingPercent, usedPercent: evalBal.usedPercent,
          resetsAt: null, expiresAt: null,
        }],
      },
    }
  }

  if (codingRes && codingRes.ok) {
    const snap = {
      channel: 'kimi',
      character: 'kimi',
      sampledAt: now,
      fetchedAt: now,
      source: 'live',
      sourceLabel: moonshotBal ? 'Kimi Code 实时额度 + Moonshot 余额' : 'Kimi Code 官方接口实时读取',
      planType: 'kimi-code',
      dataMode: 'quota',
      routeAccess: moonshotBal ? 'combined' : 'coding',
      rings: codingRes.data.rings,
      ...(moonshotBal ? {
        balance: {
          currency: moonshotBal.currency,
          amount: moonshotBal.availableBalance,
          cashBalance: moonshotBal.cashBalance,
          voucherBalance: moonshotBal.voucherBalance,
        },
      } : {}),
      ...(moonshotRes && !moonshotRes.ok ? { note: 'Moonshot 余额补充查询失败：' + moonshotRes.reason } : {}),
    }
    return { ok: true, data: snap }
  }

  if (moonshotBal) {
    const evalBal = evaluateBalanceStatus({
      balanceAmount: moonshotBal.availableBalance,
      budgetReference: budgetRef,
      isAvailable: moonshotBal.availableBalance > 0,
    })
    const snap = {
      channel: 'kimi',
      character: 'kimi',
      sampledAt: now,
      fetchedAt: now,
      source: 'live',
      sourceLabel: 'Moonshot 官方余额接口实时读取',
      planType: 'moonshot-balance',
      dataMode: 'balance',
      routeAccess: 'moonshot',
      balance: {
        currency: moonshotBal.currency,
        amount: moonshotBal.availableBalance,
        cashBalance: moonshotBal.cashBalance,
        voucherBalance: moonshotBal.voucherBalance,
        budgetReference: evalBal.budgetReference,
        percentBasis: evalBal.percentBasis,
      },
      rings: [{
        id: 'balance',
        label: 'Moonshot 可用余额',
        kind: 'balance',
        currency: moonshotBal.currency,
        balanceAmount: moonshotBal.availableBalance,
        cashBalance: moonshotBal.cashBalance,
        voucherBalance: moonshotBal.voucherBalance,
        budgetReference: evalBal.budgetReference,
        percentBasis: evalBal.percentBasis,
        remainingPercent: evalBal.remainingPercent,
        usedPercent: evalBal.usedPercent,
        resetsAt: null,
        expiresAt: null,
      }],
      ...(codingRes && !codingRes.ok ? { note: 'Kimi Code 窗口查询未通过，已展示 Moonshot 余额：' + codingRes.reason } : {}),
    }
    return { ok: true, data: snap }
  }

  // 两路均未成功：返回最具体的失败原因
  const firstFail = codingRes || moonshotRes
  return {
    ok: false,
    state: firstFail?.state || 'error',
    reason: firstFail?.reason || 'Kimi / Moonshot 接口读取失败',
  }
}

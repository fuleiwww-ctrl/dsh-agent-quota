// xAI / Grok 只读余额与连通性适配器：
//   1) 官方 Management API 预付余额：GET https://management-api.x.ai/v1/billing/teams/{team_id}/prepaid/balance
//      （需 XAI_MANAGEMENT_API_KEY + XAI_TEAM_ID）
//   2) 标准 API Key：先试只读 GET https://api.x.ai/v1/billing/credits；若标准推理 Key 返回 403/404/405 无账单权限，
//      再查 GET https://api.x.ai/v1/models 确认连通性，诚实展示「已接入（推理 Key 无账单权限）」，绝不编造金额或百分比。
import { sanitizeReason } from '../util.js'
import { evaluateBalanceStatus, parseSafeBaseUrl } from '../providerIdentity.js'

const DEFAULT_XAI_BASE = 'https://api.x.ai'
const DEFAULT_XAI_MGMT_BASE = 'https://management-api.x.ai'
const XAI_TEAM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/**
 * 解析 xAI 账单/预付余额响应（兼容 `/v1/billing/credits` 与 Management API `/prepaid/balance`）：
 * - `{ total: { val } }`：单位为美分（cents）；注意若 `val` 为数值，按官方/实际常见口径：
 *   部分 xAI prepaid 接口把可用余额返回为负美分（会计贷方）或正美分；若存在明确的美元字段优先用美元字段。
 * - `{ balance_usd / amount_dollars / remaining_balance / balance }`：直接美元数值。
 */
export function parseXaiBalance(body) {
  if (!body || typeof body !== 'object') return null
  const currency = typeof body.currency === 'string' && /^[A-Z]{3}$/i.test(body.currency.trim())
    ? body.currency.trim().toUpperCase()
    : 'USD'

  // 优先解析直接以美元表示的明确字段
  for (const field of ['amount_dollars', 'remaining_balance_usd', 'balance_usd']) {
    const v = num(body[field] ?? body.data?.[field])
    if (v !== null) {
      return { currency, amount: Math.round(v * 100) / 100, rawUnit: 'dollars' }
    }
  }

  // 解析美分结构 total.val（如 dsh-quota / xAI billing credits）
  const totalVal = num(body.total?.val ?? body.data?.total?.val)
  if (totalVal !== null) {
    // 遵循 xAI prepaid/credits 惯例：val 为 0 表示耗尽；非零时以绝对值/100 折算为美元显示，并记录原始符号
    const dollars = Math.round((Math.abs(totalVal) / 100) * 100) / 100
    return { currency, amount: dollars, rawUnit: 'cents', rawVal: totalVal }
  }

  // 解析 Management API 常见 `total` 数值或 `balance` / `credits`
  const directCents = num(body.remaining_credits_cents ?? body.prepaid_balance_cents)
  if (directCents !== null) {
    return { currency, amount: Math.round((Math.max(0, directCents) / 100) * 100) / 100, rawUnit: 'cents' }
  }

  for (const field of ['remaining_balance', 'balance', 'credits']) {
    const v = num(body[field] ?? body.data?.[field])
    if (v !== null) {
      return { currency, amount: Math.round(v * 100) / 100, rawUnit: 'dollars' }
    }
  }

  return null
}

async function fetchJson(fetchImpl, url, apiKey, timeoutMs) {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + apiKey,
        Accept: 'application/json',
        'User-Agent': 'dsh-agent-quota',
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    let body = null
    try { body = await res.json() } catch { body = null }
    return { ok: res.ok, status: res.status, body, networkError: null }
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
    return { ok: false, status: 0, body: null, networkError: timeout ? 'timeout' : sanitizeReason(e?.message ?? e) }
  }
}

function buildBalanceSnapshot(parsed, { now, sourceLabel, budgetRef, note }) {
  const evalBal = evaluateBalanceStatus({
    balanceAmount: parsed.amount,
    budgetReference: budgetRef,
    isAvailable: parsed.amount > 0,
  })
  return {
    channel: 'grok',
    character: 'grok',
    sampledAt: now,
    fetchedAt: now,
    source: 'live',
    sourceLabel,
    planType: 'xai-credits',
    dataMode: 'balance',
    balance: {
      currency: parsed.currency,
      amount: parsed.amount,
      budgetReference: evalBal.budgetReference,
      percentBasis: evalBal.percentBasis,
    },
    rings: [{
      id: 'balance',
      label: 'xAI 账户余额',
      kind: 'balance',
      currency: parsed.currency,
      balanceAmount: parsed.amount,
      budgetReference: evalBal.budgetReference,
      percentBasis: evalBal.percentBasis,
      remainingPercent: evalBal.remainingPercent,
      usedPercent: evalBal.usedPercent,
      resetsAt: null,
      expiresAt: null,
    }],
    ...(note ? { note } : {}),
  }
}

export async function probe(ctx = {}) {
  const now = ctx.now ?? Date.now()
  const fetchImpl = ctx.fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
  const timeoutMs = ctx.timeoutMs ?? 12000
  const allowHttpForTest = ctx.allowHttpForTest === true
  const identity = ctx.identity || {}
  const mgmt = identity.management || null
  const api = identity.api || null
  const budgetRef = ctx.settings?.balanceBudgets?.grok ?? null

  if (!mgmt && !api) {
    return {
      ok: false,
      state: 'unconfigured',
      reason: '未配置 xAI / Grok 凭据（支持 XAI_MANAGEMENT_API_KEY + XAI_TEAM_ID 或 XAI_API_KEY）',
    }
  }
  if (!fetchImpl) return { ok: false, state: 'error', reason: '当前运行环境不支持网络请求' }

  // 1) 优先官方 Management API 预付余额
  let mgmtNote = null
  if (mgmt) {
    if (!XAI_TEAM_ID_RE.test(String(mgmt.teamId || ''))) {
      return { ok: false, state: 'error', reason: 'XAI_TEAM_ID 格式无效' }
    }
    const mgmtBase = parseSafeBaseUrl(mgmt.baseURL, DEFAULT_XAI_MGMT_BASE, { allowHttpForTest })
    if (!mgmtBase) return { ok: false, state: 'error', reason: 'xAI Management API 地址无效（仅允许 HTTPS）' }
    const url = `${mgmtBase}/v1/billing/teams/${encodeURIComponent(mgmt.teamId)}/prepaid/balance`
    const r = await fetchJson(fetchImpl, url, mgmt.apiKey, timeoutMs)
    if (r.ok) {
      const parsed = parseXaiBalance(r.body)
      if (parsed) {
        return { ok: true, data: buildBalanceSnapshot(parsed, { now, sourceLabel: 'xAI Management API 实时余额', budgetRef }) }
      }
      mgmtNote = 'xAI Management API 响应缺少余额字段'
    } else if (!api) {
      if (r.networkError === 'timeout') return { ok: false, state: 'error', reason: 'xAI Management API 请求超时' }
      if (r.networkError) return { ok: false, state: 'error', reason: 'xAI Management API 网络异常：' + r.networkError }
      if (r.status === 401 || r.status === 403) return { ok: false, state: 'unauthenticated', reason: `xAI Management API 鉴权未通过（HTTP ${r.status}）` }
      if (r.status === 429) return { ok: false, state: 'error', reason: 'xAI Management API 限流（HTTP 429）' }
      return { ok: false, state: 'error', reason: `xAI Management API 返回 HTTP ${r.status}` }
    } else {
      mgmtNote = `xAI Management API 查询未通过（${r.networkError || 'HTTP ' + r.status}）`
    }
  }

  // 2) 标准 API Key：先查 /v1/billing/credits，无账单权限时诚实降级为 /v1/models 连通性检查
  if (api) {
    const apiBase = parseSafeBaseUrl(api.baseURL, DEFAULT_XAI_BASE, { allowHttpForTest })
    if (!apiBase) return { ok: false, state: 'error', reason: 'xAI API 地址无效（仅允许 HTTPS）' }
    const rootBase = apiBase.replace(/\/v1$/i, '')
    const creditsUrl = `${rootBase}/v1/billing/credits`
    const cr = await fetchJson(fetchImpl, creditsUrl, api.apiKey, timeoutMs)
    if (cr.ok) {
      const parsed = parseXaiBalance(cr.body)
      if (!parsed) return { ok: false, state: 'error', reason: 'xAI 余额接口响应缺少可用余额字段' }
      return {
        ok: true,
        data: buildBalanceSnapshot(parsed, {
          now,
          sourceLabel: 'xAI 官方余额接口实时读取',
          budgetRef,
          note: mgmtNote,
        }),
      }
    }
    if (cr.networkError === 'timeout') return { ok: false, state: 'error', reason: 'xAI 余额接口请求超时' }
    if (cr.networkError) return { ok: false, state: 'error', reason: 'xAI 接口网络异常：' + cr.networkError }
    if (cr.status === 401) {
      return { ok: false, state: 'unauthenticated', reason: 'xAI API Key 无效或未授权（HTTP 401），请检查 XAI_API_KEY' }
    }
    if (cr.status === 429) return { ok: false, state: 'error', reason: 'xAI 接口触发频率限制（HTTP 429）' }

    // 403 / 404 / 405：标准推理 Key 通常无账单接口权限，再做一次只读 /v1/models 连通性核验
    if (cr.status === 403 || cr.status === 404 || cr.status === 405) {
      const modelsUrl = `${rootBase}/v1/models`
      const mr = await fetchJson(fetchImpl, modelsUrl, api.apiKey, timeoutMs)
      if (mr.ok) {
        const list = Array.isArray(mr.body?.data) ? mr.body.data.map((m) => String(m?.id || '')).filter(Boolean) : []
        return {
          ok: true,
          data: {
            channel: 'grok',
            character: 'grok',
            sampledAt: now,
            fetchedAt: now,
            source: 'live',
            sourceLabel: 'xAI 模型列表连通性验证（无账单权限）',
            planType: 'xai-connectivity',
            dataMode: 'connectivity',
            rings: [{
              id: 'connectivity',
              label: 'xAI / Grok 连通性',
              kind: 'connectivity',
              connected: true,
              modelCount: list.length,
              modelsSample: list.slice(0, 6),
              percentBasis: 'none',
              remainingPercent: null,
              usedPercent: null,
              resetsAt: null,
              expiresAt: null,
            }],
            note: `已接入 xAI（检测到 ${list.length} 个可用模型），但当前标准推理 Key 无账单查询权限（HTTP ${cr.status}）；配置 XAI_MANAGEMENT_API_KEY + XAI_TEAM_ID 或具备账单权限的 Key 后可读取余额。`,
          },
        }
      }
      if (mr.status === 401 || mr.status === 403) {
        return { ok: false, state: 'unauthenticated', reason: `xAI API Key 鉴权未通过（HTTP ${mr.status}）` }
      }
    }

    return { ok: false, state: 'error', reason: `xAI 余额接口返回 HTTP ${cr.status}` }
  }

  return { ok: false, state: 'error', reason: mgmtNote || 'xAI 接口读取失败' }
}

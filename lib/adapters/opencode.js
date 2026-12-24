// OpenCode 适配器：区分「OpenCode Go 订阅制」与「OpenCode Zen API 按量计费」两种接入。
//   1) 订阅制 Go：GET https://opencode.ai/inference/go/v1/usage（官方滚动窗口用量，percent 为已用百分比）
//      → 5 小时 / 周 / 月窗口，官方百分比直接驱动统一六档；不再用金额或 token 估算订阅额度。
//   2) API 按量（Zen）：没有订阅窗口。推理 API Key 读不到钱包余额；
//      若另配了 Console 会话与工作区 ID，则读取官方 Console 余额按金额展示，否则只标明「API 按量」。
import { clampPercent, sanitizeReason } from '../util.js'
import { parseSafeBaseUrl } from '../providerIdentity.js'

const DEFAULT_GO_BASE = 'https://opencode.ai/inference/go'
const CONSOLE_BILLING_URL = 'https://opencode.ai/console/api/billing/status'
const WINDOWS = [
  { key: 'rolling', id: 'opencode-5h', label: '5 小时窗口', kind: 'short', windowMinutes: 300 },
  { key: 'weekly', id: 'opencode-weekly', label: '周窗口', kind: 'long', windowMinutes: 10080 },
  { key: 'monthly', id: 'opencode-monthly', label: '月窗口', kind: 'long', windowMinutes: 43200 },
]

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
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : Math.round(value * 1000)
  const ts = Date.parse(String(value))
  return Number.isFinite(ts) ? ts : null
}

/** 把配置的 OpenAI 兼容推理地址换算成 Go 用量接口地址。 */
export function buildOpenCodeUsageUrl(baseURL) {
  const u = new URL(baseURL)
  let p = u.pathname.replace(/\/+$/, '')
  if (/\/openai\/v1$/i.test(p)) p = p.replace(/\/openai\/v1$/i, '') + '/v1/usage'
  else if (/\/v1$/i.test(p)) p = p + '/usage'
  else p = p + '/v1/usage'
  u.pathname = p
  u.search = ''
  u.hash = ''
  return u.toString()
}

/** 解析 `GET /inference/go/v1/usage`：`{ usage: { rolling, weekly, monthly } }`，percent 是已用百分比。 */
export function parseOpenCodeUsage(body) {
  const root = body && typeof body === 'object' ? (body.usage && typeof body.usage === 'object' ? body.usage : body) : null
  if (!root) return null
  const rings = []
  for (const win of WINDOWS) {
    const entry = root[win.key]
    if (!entry || typeof entry !== 'object') continue
    const raw = num(entry.percent ?? entry.usedPercent ?? entry.used_percent)
    if (raw === null) continue
    const usedPercent = clampPercent(raw)
    if (usedPercent === null) continue
    const remainingPercent = clampPercent(100 - usedPercent)
    rings.push({
      id: win.id,
      label: win.label,
      kind: win.kind,
      windowMinutes: win.windowMinutes,
      remainingPercent,
      usedPercent,
      percentBasis: 'official',
      resetsAt: parseTimestamp(entry.resetsAt ?? entry.resets_at ?? entry.resetAt ?? entry.reset_at),
      expiresAt: null,
      ...(typeof entry.status === 'string' ? { windowStatus: entry.status.slice(0, 32) } : {}),
      ...(entry.status === 'rate-limited' ? { limited: true } : {}),
    })
  }
  if (!rings.length) return null
  return { rings }
}

function apiBillingSnapshot(now, note) {
  return {
    ok: true,
    data: {
      channel: 'opencode',
      character: 'opencode',
      sampledAt: now,
      fetchedAt: now,
      source: 'live',
      sourceLabel: 'OpenCode Zen · API 按量计费',
      planType: 'opencode-zen',
      planLabel: 'OpenCode Zen',
      billingMode: 'api',
      billingLabel: 'API 按量',
      dataMode: 'api-billing',
      routeAccess: 'api',
      rings: [{
        id: 'opencode-api-billing',
        label: '计费方式',
        kind: 'api-billing',
        percentBasis: 'none',
        remainingPercent: null,
        usedPercent: null,
        resetsAt: null,
        expiresAt: null,
      }],
      note: note || 'OpenCode Zen 为 API 按量计费：没有订阅额度窗口，费用按每次调用实际用量结算。',
    },
  }
}

/** 解析 Console 余额：balanceMicroCents 是有符号整数字符串，1 USD = 100000000。 */
export function parseOpenCodeConsoleBalance(body) {
  if (!body || typeof body !== 'object') return null
  const root = body.data && typeof body.data === 'object' && 'balanceMicroCents' in body.data ? body.data : body
  const raw = root.balanceMicroCents ?? root.balance_micro_cents
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  const text = String(raw).trim()
  if (!/^-?\d+$/.test(text)) return null
  let micro
  try { micro = BigInt(text) } catch { return null }
  if (micro > BigInt(Number.MAX_SAFE_INTEGER) || micro < BigInt(Number.MIN_SAFE_INTEGER)) return null
  const currency = typeof root.currency === 'string' && /^[A-Z]{3}$/.test(root.currency) ? root.currency : 'USD'
  return { microCents: text, amount: Number(micro) / 100000000, currency }
}

async function fetchConsoleBalance(consoleCred, { fetchImpl, timeoutMs, now }) {
  const session = String(consoleCred.session ?? consoleCred.cookie ?? '').trim()
  const orgId = String(consoleCred.orgId ?? '').trim()
  if (!session || /[\r\n]/.test(session) || !orgId || /[\r\n]/.test(orgId)) {
    return { ok: false, state: 'unconfigured', reason: 'OpenCode Console 余额需要 __Host-console_session 会话与工作区 ID' }
  }
  const cookie = /^__Host-console_session=/i.test(session) ? session : '__Host-console_session=' + session
  let res
  try {
    res = await fetchImpl(CONSOLE_BILLING_URL, {
      method: 'GET',
      headers: {
        Cookie: cookie,
        'x-org-id': orgId,
        Accept: 'application/json',
        'User-Agent': 'dsh-agent-quota',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
    return { ok: false, state: 'error', reason: timeout ? 'OpenCode Console 余额接口请求超时' : 'OpenCode Console 余额接口网络异常：' + sanitizeReason(e?.message ?? e) }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, state: 'unauthenticated', reason: `OpenCode Console 会话失效或无计费权限（HTTP ${res.status}），请更新 OPENCODE_CONSOLE_COOKIE 与 OPENCODE_CONSOLE_ORG_ID` }
  }
  if (res.status === 429) return { ok: false, state: 'error', reason: 'OpenCode Console 余额接口触发频率限制（HTTP 429）' }
  if (!res.ok) return { ok: false, state: 'error', reason: `OpenCode Console 余额接口返回 HTTP ${res.status}` }
  let body
  try { body = await res.json() } catch { return { ok: false, state: 'error', reason: 'OpenCode Console 余额接口返回的不是合法 JSON' } }
  const parsed = parseOpenCodeConsoleBalance(body)
  if (!parsed) return { ok: false, state: 'unsupported', reason: 'OpenCode Console 余额接口响应缺少可用的 balanceMicroCents' }
  return {
    ok: true,
    data: {
      channel: 'opencode',
      character: 'opencode',
      sampledAt: now,
      fetchedAt: now,
      source: 'live',
      sourceLabel: 'OpenCode Console 实时余额',
      planType: 'opencode-zen',
      planLabel: 'OpenCode Zen',
      billingMode: 'api',
      billingLabel: 'API 按量',
      dataMode: 'balance',
      routeAccess: 'api',
      balance: { currency: parsed.currency, amount: parsed.amount, percentBasis: 'amount-only' },
      rings: [{
        id: 'opencode-zen-balance',
        label: 'OpenCode Zen 余额',
        kind: 'balance',
        currency: parsed.currency,
        balanceAmount: parsed.amount,
        percentBasis: 'amount-only',
        remainingPercent: null,
        usedPercent: null,
        resetsAt: null,
        expiresAt: null,
      }],
      note: 'OpenCode Zen API 按量计费：这里只显示 Console 的可用余额，不把余额换算成订阅百分比。',
    },
  }
}

async function fetchGoUsage(identity, { fetchImpl, timeoutMs, allowHttpForTest, now }) {
  const base = parseSafeBaseUrl(identity.baseURL, DEFAULT_GO_BASE, { allowHttpForTest })
  if (!base) return { ok: false, state: 'error', reason: 'OpenCode Go 接口地址无效（仅允许 HTTPS）' }
  let url
  try { url = buildOpenCodeUsageUrl(base) } catch { return { ok: false, state: 'error', reason: 'OpenCode Go 用量接口地址无效' } }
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
    return { ok: false, state: 'error', reason: timeout ? 'OpenCode Go 用量接口请求超时' : 'OpenCode Go 用量接口网络异常：' + sanitizeReason(e?.message ?? e) }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, state: 'unauthenticated', reason: `OpenCode Go 凭据未授权（HTTP ${res.status}），请检查 OPENCODE_GO_API_KEY` }
  }
  if (res.status === 429) return { ok: false, state: 'error', reason: 'OpenCode Go 用量接口触发频率限制（HTTP 429）' }
  if (!res.ok) return { ok: false, state: 'error', reason: `OpenCode Go 用量接口返回 HTTP ${res.status}` }
  let body
  try { body = await res.json() } catch { return { ok: false, state: 'error', reason: 'OpenCode Go 用量接口返回的不是合法 JSON' } }
  const parsed = parseOpenCodeUsage(body)
  if (!parsed) return { ok: false, state: 'unsupported', reason: 'OpenCode Go 用量接口响应缺少可用窗口字段（rolling / weekly / monthly）' }
  return {
    ok: true,
    data: {
      channel: 'opencode',
      character: 'opencode',
      sampledAt: now,
      fetchedAt: now,
      source: 'live',
      sourceLabel: 'OpenCode Go 官方用量接口实时读取',
      planType: 'opencode-go',
      planLabel: 'OpenCode Go',
      billingMode: 'subscription',
      billingLabel: '订阅制 · Go',
      dataMode: 'quota',
      routeAccess: 'go',
      rings: parsed.rings,
      note: 'OpenCode Go 订阅制：5 小时 / 周 / 月窗口为官方用量百分比，不按本会话金额估算。',
    },
  }
}

export async function probe(ctx = {}) {
  const now = ctx.now ?? Date.now()
  const fetchImpl = ctx.fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
  const timeoutMs = ctx.timeoutMs ?? 12000
  const allowHttpForTest = ctx.allowHttpForTest === true
  const identity = ctx.identity || {}
  const preferred = ctx.preferredAccess === 'api' || ctx.preferredAccess === 'go' || ctx.preferredAccess === 'subscription'
    ? ctx.preferredAccess
    : null
  const go = identity.go && typeof identity.go === 'object' ? identity.go : null
  const api = identity.api && typeof identity.api === 'object' ? identity.api : null
  const consoleCred = identity.console && typeof identity.console === 'object' ? identity.console : null

  const wantsApi = preferred === 'api'
  if (go && !wantsApi) {
    if (!fetchImpl) return { ok: false, state: 'error', reason: '当前环境没有可用的 fetch，无法读取 OpenCode Go 用量' }
    return fetchGoUsage(go, { fetchImpl, timeoutMs, allowHttpForTest, now })
  }
  if (api || consoleCred) {
    const routeNote = go && wantsApi ? '按当前路由选择 OpenCode Zen API 按量计费；未使用 Go 订阅窗口。' : undefined
    if (consoleCred) {
      if (!fetchImpl) return apiBillingSnapshot(now, (routeNote ? routeNote + ' ' : '') + '当前环境没有可用的 fetch，未能读取 Console 余额。')
      const balance = await fetchConsoleBalance(consoleCred, { fetchImpl, timeoutMs, now })
      if (balance.ok) {
        if (routeNote) balance.data.note = routeNote + ' ' + balance.data.note
        return balance
      }
      return apiBillingSnapshot(now, (routeNote ? routeNote + ' ' : '') + 'Console 余额读取失败：' + balance.reason)
    }
    return apiBillingSnapshot(now, routeNote)
  }
  if (go) return { ok: false, state: 'unconfigured', reason: '当前路由要求 API 按量计费，但没有发现 OpenCode Zen API 凭据（OPENCODE_ZEN_API_KEY）' }
  return { ok: false, state: 'unconfigured', reason: '未配置 OpenCode 凭据（OPENCODE_GO_API_KEY 订阅制 / OPENCODE_ZEN_API_KEY API 按量；可选 OPENCODE_CONSOLE_COOKIE + OPENCODE_CONSOLE_ORG_ID 读取 Zen 余额）' }
}

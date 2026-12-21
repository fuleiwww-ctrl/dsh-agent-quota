// GLM（嘎啦嘛）Token 资源包适配器。
// 数据来源：智谱官方资源包查询接口，只读；不消耗任何 Token。
import { clampPercent, readCredential, sanitizeReason } from '../util.js'

const ENDPOINT = 'https://open.bigmodel.cn/api/biz/tokenAccounts/list/my'

function isGlm53TokenPackage(row) {
  if (!row || typeof row !== 'object') return false
  const model = String(row.suitableModel ?? '')
  if (!/glm-5\.3/i.test(model) || /flash/i.test(model)) return false
  if (row.consumeType && row.consumeType !== 'TOKENS') return false
  return Number.isFinite(Number(row.tokensMagnitude)) && Number(row.tokensMagnitude) > 0
}

function toMs(value) {
  if (value === null || value === undefined || value === '') return null
  let text = String(value).trim()
  // 接口返回的是北京时间无时区字符串，显式补 +08:00，避免宿主时区不同导致偏差。
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/.test(text)) text = text.replace(' ', 'T') + '+08:00'
  const ts = Date.parse(text)
  return Number.isFinite(ts) ? ts : null
}

function buildSnapshot(rows, sampledAt) {
  const active = rows.filter((r) => r.status === 'EFFECTIVE')
  if (active.length) {
    const total = active.reduce((s, r) => s + Number(r.tokensMagnitude || 0), 0)
    const remaining = active.reduce((s, r) => s + Math.max(0, Number(r.availableBalance ?? r.tokenBalance ?? 0)), 0)
    const expiries = active.map((r) => toMs(r.expirationTime || r.packageExpirationTime)).filter((v) => v !== null)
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

export async function probe(ctx = {}) {
  const now = ctx.now ?? Date.now()
  const key = readCredential('BIGMODEL_API_KEY')
  if (!key) return { ok: false, state: 'unauthenticated', reason: '未配置 BIGMODEL_API_KEY，读不到资源包余量' }
  let response
  try {
    response = await fetch(ENDPOINT, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      signal: AbortSignal.timeout(ctx.timeoutMs ?? 15000),
    })
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
    return { ok: false, state: 'error', reason: timeout ? '智谱接口请求超时' : '智谱接口网络异常：' + sanitizeReason(e?.message ?? e) }
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, state: 'unauthenticated', reason: `智谱接口鉴权未通过（HTTP ${response.status}），请检查 BIGMODEL_API_KEY` }
  }
  if (!response.ok) return { ok: false, state: 'error', reason: `智谱接口返回 HTTP ${response.status}` }
  let body
  try { body = await response.json() } catch { return { ok: false, state: 'error', reason: '智谱接口返回的不是合法 JSON' } }
  const rows = Array.isArray(body?.rows) ? body.rows : (Array.isArray(body?.data) ? body.data : null)
  if (!rows) return { ok: false, state: 'unsupported', reason: '智谱接口响应结构变化，找不到资源包列表' }
  const relevant = rows.filter(isGlm53TokenPackage)
  const snap = buildSnapshot(relevant, now)
  if (!snap) return { ok: false, state: 'unsupported', reason: '当前账号没有 GLM-5.3 的 Token 资源包' }
  return { ok: true, data: snap }
}

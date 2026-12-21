// 通义千问 / 阿里云百炼（DashScope）只读适配器：
// 经官方架构核实，DashScope 标准推理 API Key 未开放公开的 /balance 或 /quota 查询接口。
// 本适配器仅发起只读 GET <baseURL>/compatible-mode/v1/models 验证凭据有效性与可用模型，
// 返回诚实的连通性状态（remainingPercent: null），绝不伪造百分比或余额。
import { sanitizeReason } from '../util.js'
import { parseSafeBaseUrl } from '../providerIdentity.js'

const DEFAULT_DASHSCOPE_BASE = 'https://dashscope.aliyuncs.com'

function buildModelsUrl(base) {
  if (/\/models$/i.test(base)) return base
  if (/\/compatible-mode\/v1$/i.test(base)) return `${base}/models`
  if (/\/v1$/i.test(base)) return `${base}/models`
  return `${base}/compatible-mode/v1/models`
}

export async function probe(ctx = {}) {
  const now = ctx.now ?? Date.now()
  const fetchImpl = ctx.fetchImpl ?? (typeof fetch === 'function' ? fetch : null)
  const timeoutMs = ctx.timeoutMs ?? 12000
  const allowHttpForTest = ctx.allowHttpForTest === true
  const dashscope = ctx.identity?.dashscope || null

  if (!dashscope || !dashscope.apiKey) {
    return {
      ok: false,
      state: 'unconfigured',
      reason: '未配置通义千问（DashScope）凭据（支持 DASHSCOPE_API_KEY / QWEN_API_KEY）',
    }
  }
  if (!fetchImpl) return { ok: false, state: 'error', reason: '当前运行环境不支持网络请求' }

  const base = parseSafeBaseUrl(dashscope.baseURL, DEFAULT_DASHSCOPE_BASE, { allowHttpForTest })
  if (!base) return { ok: false, state: 'error', reason: 'DashScope 接口地址无效（仅允许 HTTPS）' }
  const url = buildModelsUrl(base)

  let res
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + dashscope.apiKey,
        Accept: 'application/json',
        'User-Agent': 'dsh-agent-quota',
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
    return { ok: false, state: 'error', reason: timeout ? '阿里云百炼接口请求超时' : '阿里云百炼接口网络异常：' + sanitizeReason(e?.message ?? e) }
  }

  if (res.status === 401 || res.status === 403) {
    return { ok: false, state: 'unauthenticated', reason: `通义千问（DashScope）API Key 鉴权未通过（HTTP ${res.status}），请检查 DASHSCOPE_API_KEY` }
  }
  if (res.status === 429) return { ok: false, state: 'error', reason: '阿里云百炼接口触发频率限制（HTTP 429）' }
  if (!res.ok) return { ok: false, state: 'error', reason: `阿里云百炼接口返回 HTTP ${res.status}` }

  let body
  try { body = await res.json() } catch { return { ok: false, state: 'error', reason: '阿里云百炼接口返回的不是合法 JSON' } }
  const list = Array.isArray(body?.data) ? body.data.map((m) => String(m?.id || '')).filter(Boolean) : null
  if (!list) return { ok: false, state: 'unsupported', reason: '阿里云百炼模型列表响应结构异常，缺少 data 数组' }

  const families = []
  if (list.some((m) => /qwen.*max/i.test(m))) families.push('Max')
  if (list.some((m) => /qwen.*plus/i.test(m))) families.push('Plus')
  if (list.some((m) => /qwen.*coder/i.test(m))) families.push('Coder')
  if (list.some((m) => /qwq/i.test(m))) families.push('QwQ')

  return {
    ok: true,
    data: {
      channel: 'qwen',
      character: 'qwen',
      sampledAt: now,
      fetchedAt: now,
      source: 'live',
      sourceLabel: '阿里云百炼连通性验证（无官方余额接口）',
      planType: 'dashscope-connectivity',
      dataMode: 'connectivity',
      rings: [{
        id: 'connectivity',
        label: '通义千问（百炼）连通性',
        kind: 'connectivity',
        connected: true,
        modelCount: list.length,
        families,
        modelsSample: list.slice(0, 6),
        percentBasis: 'none',
        remainingPercent: null,
        usedPercent: null,
        resetsAt: null,
        expiresAt: null,
      }],
      note: `已接入阿里云百炼（在线 ${list.length} 个模型${families.length ? ' · 含 ' + families.join(' / ') : ''}）；官方推理 API Key 未提供余额或额度查询接口，因此仅展示连通性、不伪造剩余百分比。`,
    },
  }
}

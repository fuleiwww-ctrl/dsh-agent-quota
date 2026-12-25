// OpenAI Platform（龙娘 API）订阅赠送额度适配器。
// ChatGPT Pro 订阅通过「API credit balance」每月发放 API credits（$100 档）；该额度不在推理 API 里：
//   · 普通 sk-/project key 调 /v1/dashboard/billing/credit_grants 一律 403（只认 session key）；
//   · 组织 Admin API 只有花费、没有余额。因此本适配器只读两样东西：
//       ① 若显式提供 OPENAI_SESSION_KEY（sess-…）则直接用；
//       ② 否则从本机 Chromium（Chrome/Edge/Brave）localStorage 的 platform.openai.com → oai-auth:onboard
//          取登录后写入的 accessToken，POST /v1/dashboard/onboarding/login 换短时 sess- key，
//          再 GET /v1/dashboard/billing/credit_grants 读 total_granted / total_used / total_available。
// 只发这两个只读请求（登录换会话 + 读额度），不写任何设置；不打印、不缓存到快照里的任何令牌。
// 余额环用官方 total_available ÷ total_granted 画剩余百分比，同时展示真实剩余美元金额。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { clampPercent, homeDir, sanitizeReason } from '../util.js'
import { resolveCodexProxy } from './codex.js'

const CREDIT_URL = 'https://api.openai.com/v1/dashboard/billing/credit_grants'
const LOGIN_URL = 'https://api.openai.com/v1/dashboard/onboarding/login'
const SESSION_TTL_MS = 25 * 60 * 1000
let sessionCache = { key: null, until: 0 }

function safeHeaderValue(value) {
  return typeof value === 'string' && value.length > 0 && !/[\r\n"]/.test(value)
}

function findCurl() {
  if (process.platform === 'win32') {
    const candidate = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'curl.exe')
    try { if (fs.existsSync(candidate)) return candidate } catch { /* ignore */ }
  }
  return 'curl'
}

/** 通过 curl.exe 发 JSON 请求；令牌只经 stdin 配置传入，不出现在命令行/日志。 */
export function curlJson(url, { method = 'GET', headers = {}, body = null, timeoutMs = 15000, proxy = undefined } = {}) {
  const budget = Math.max(1500, Number.isFinite(timeoutMs) ? timeoutMs : 15000)
  const args = ['-sS', '--max-time', String(Math.max(1, Math.ceil(budget / 1000))), '-w', '\n%{http_code}', '-K', '-']
  const effectiveProxy = proxy === undefined ? resolveCodexProxy() : proxy
  if (effectiveProxy) args.push('-x', effectiveProxy)
  if (method !== 'GET') args.push('-X', method)
  if (method !== 'GET' && body !== null && body !== undefined) args.push('--data-binary', String(body))
  args.push(url)
  const cfg = Object.entries(headers)
    .filter(([k, v]) => safeHeaderValue(k) && safeHeaderValue(String(v)))
    .map(([k, v]) => 'header = "' + k + ': ' + v + '"')
    .join('\n') + '\n'
  let r
  try {
    r = spawnSync(findCurl(), args, { input: cfg, encoding: 'utf8', windowsHide: true, timeout: budget + 2500, env: { ...process.env, NO_COLOR: '1' } })
  } catch (e) {
    return { status: null, ok: false, reason: '启动 curl 失败：' + sanitizeReason(e?.message ?? e) }
  }
  const out = String(r.stdout || '').trimEnd()
  const m = out.match(/\n(\d{3})$/)
  const status = m ? Number(m[1]) : null
  const text = m ? out.slice(0, out.length - m[0].length) : out
  if (r.error || r.status !== 0 || status === null) {
    const detail = sanitizeReason(String(r.stderr || r.error?.message || '').trim()).slice(0, 160)
    return { status, ok: false, reason: 'OpenAI 额度接口请求失败' + (status !== null ? `（HTTP ${status}）` : '') + (detail ? '：' + detail : '') }
  }
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON body kept out of messages */ }
  return { status, ok: status >= 200 && status < 300, json, text: json ? undefined : text.slice(0, 200) }
}

/** 在 Chromium 各 profile 的 Local Storage leveldb 文件里找 platform.openai.com 的 oai-auth:onboard。 */
export function chromiumUserDataRoots() {
  const home = homeDir()
  const roots = []
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    roots.push(path.join(local, 'Google', 'Chrome', 'User Data'))
    roots.push(path.join(local, 'Microsoft', 'Edge', 'User Data'))
    roots.push(path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data'))
  } else if (process.platform === 'darwin') {
    roots.push(path.join(home, 'Library', 'Application Support', 'Google', 'Chrome'))
    roots.push(path.join(home, 'Library', 'Application Support', 'Microsoft Edge'))
  } else {
    roots.push(path.join(home, '.config', 'google-chrome'))
    roots.push(path.join(home, '.config', 'chromium'))
  }
  return roots
}

/** 从一段 localStorage leveldb 原始文本里找 oai-auth:onboard JSON。返回 { accessToken, expiresAt } 或 null。 */
export function parseOnboardTokenFromText(text) {
  if (typeof text !== 'string') return null
  let from = 0
  while (true) {
    const at = text.indexOf('oai-auth:onboard', from)
    if (at < 0) return null
    from = at + 16
    const brace = text.indexOf('{"accessToken"', at)
    if (brace < 0 || brace - at > 200) continue
    // Chromium 的 LevelDB 可能对长值做 Snappy 压缩：完整 JSON 尾部会变成二进制不可解析，
    // 但开头若干字段（accessToken 是第一个）仍是可读明文；先直接抠出令牌，避免被尾部压缩干扰。
    const tokenMatch = /^\{"accessToken":"([A-Za-z0-9_\-.]+)"/.exec(text.slice(brace, brace + 8000))
    if (tokenMatch && tokenMatch[1].length >= 20) return { accessToken: tokenMatch[1], expiresAt: null }
    let depth = 0
    let end = -1
    let inString = false
    let escaped = false
    for (let i = brace; i < text.length; i++) {
      const ch = text[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') { inString = true; continue }
      if (ch === '{') depth++
      else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break } }
    }
    if (end < 0) continue
    try {
      const obj = JSON.parse(text.slice(brace, end))
      if (obj && typeof obj.accessToken === 'string' && safeHeaderValue(obj.accessToken)) {
        return { accessToken: obj.accessToken, expiresAt: Number.isFinite(Number(obj.expiresAt)) ? Number(obj.expiresAt) : null }
      }
    } catch { /* keep looking */ }
  }
}

/** 扫本机 Chromium profile 的 Local Storage，取最新写入的 platform.openai.com onboard token。 */
export function findChromiumOnboardToken(roots = chromiumUserDataRoots()) {
  let best = null
  for (const root of roots) {
    let profiles
    try { profiles = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && /^(Default|Profile \d+)$/.test(e.name)) } catch { continue }
    for (const prof of profiles) {
      const leveldb = path.join(root, prof.name, 'Local Storage', 'leveldb')
      let names
      try { names = fs.readdirSync(leveldb).filter((n) => /\.(log|ldb)$/i.test(n)) } catch { continue }
      const files = []
      for (const name of names) {
        try { files.push({ file: path.join(leveldb, name), mtimeMs: fs.statSync(path.join(leveldb, name)).mtimeMs, size: fs.statSync(path.join(leveldb, name)).size }) } catch { /* vanished */ }
      }
      files.sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const f of files) {
        if (f.size > 64 * 1024 * 1024) continue
        let text
        try { text = fs.readFileSync(f.file).toString('latin1') } catch { continue }
        if (!text.includes('oai-auth:onboard') || !text.includes('platform.openai.com')) continue
        const hit = parseOnboardTokenFromText(text)
        if (hit && (!best || f.mtimeMs > best.mtimeMs)) best = { ...hit, mtimeMs: f.mtimeMs, file: f.file }
        if (best) break
      }
    }
  }
  return best
}

export function resetSessionCache() { sessionCache = { key: null, until: 0 } }

/** 用平台登录 accessToken 换 sess- 会话 key（只读用；返回给内部调用，不写入快照）。 */
export async function exchangeSessionKey(accessToken, deps = {}) {
  if (!safeHeaderValue(accessToken)) return { ok: false, reason: 'OpenAI 平台登录令牌格式异常' }
  const http = deps.httpJson || curlJson
  const res = await http(LOGIN_URL, {
    method: 'POST', timeoutMs: 15000,
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
    body: '{}',
  })
  if (!res || res.status === 401 || res.status === 403) return { ok: false, state: 'unauthenticated', reason: 'OpenAI 平台登录态已失效（HTTP ' + (res?.status ?? '未知') + '）' }
  if (!res.ok) return { ok: false, reason: res.reason || ('OpenAI 平台登录接口返回 HTTP ' + (res.status ?? '未知')) }
  const sess = res.json?.user?.session?.sensitive_id
  if (!safeHeaderValue(sess) || !/^sess-/.test(sess)) return { ok: false, reason: 'OpenAI 平台登录接口没有返回可用的 sess- 会话' }
  const exp = Number(res.json?.user?.session?.expires_at)
  const until = exp > 0 ? Math.min(Date.now() + SESSION_TTL_MS, exp * 1000) : Date.now() + SESSION_TTL_MS
  sessionCache = { key: sess, until }
  return { ok: true, key: sess }
}

/** 取可用的平台 session key：显式凭据 → 内存缓存 → 浏览器 onboard token 换新会话。 */
export async function resolveSessionKey(identity = {}, deps = {}) {
  const explicit = identity.sessionKey || (typeof process.env.OPENAI_SESSION_KEY === 'string' ? process.env.OPENAI_SESSION_KEY.trim() : '')
  if (safeHeaderValue(explicit) && /^sess-/.test(explicit)) return { ok: true, key: explicit, source: 'session-key' }
  const now = Date.now()
  if (!deps.noCache && sessionCache.key && now < sessionCache.until) return { ok: true, key: sessionCache.key, source: 'session-cache' }
  const tokenFn = deps.onboardToken || (() => {
    const hit = findChromiumOnboardToken()
    return hit ? hit.accessToken : (typeof process.env.OPENAI_ONBOARD_TOKEN === 'string' ? process.env.OPENAI_ONBOARD_TOKEN.trim() : null)
  })
  let token = null
  try { token = await tokenFn() } catch { token = null }
  if (!safeHeaderValue(token)) {
    return { ok: false, state: 'unauthenticated', reason: '未找到 OpenAI 平台会话：OPENAI_SESSION_KEY 未配置，且本机 Chromium 里没有 platform.openai.com 的登录态（oai-auth:onboard）。请在浏览器登录 platform.openai.com 后再刷新。' }
  }
  return exchangeSessionKey(token, deps)
}

/** 整理官方 credit_grants 响应；只保留额度数字与到期时间。 */
export function parseCreditGrants(raw, observedAt = Date.now()) {
  if (!raw || typeof raw !== 'object') return null
  const granted = Number(raw.total_granted)
  const used = Number(raw.total_used)
  const available = Number(raw.total_available)
  if (!Number.isFinite(granted) || !Number.isFinite(available) || !Number.isFinite(used) || granted < 0 || available < 0) return null
  const remainingPercent = granted > 0 ? clampPercent((Math.max(0, available) / granted) * 100) : null
  const usedPercent = granted > 0 ? clampPercent((Math.max(0, used) / granted) * 100) : null
  const list = Array.isArray(raw.grants?.data) ? raw.grants.data : []
  let expiresAt = null
  for (const g of list) {
    if (!g || typeof g !== 'object') continue
    const amt = Number(g.grant_amount)
    if (Number.isFinite(amt) && amt <= 0) continue
    const exp = Number(g.expires_at)
    if (Number.isFinite(exp) && exp > 0) {
      const ms = exp > 1e12 ? exp : exp * 1000
      if (expiresAt === null || ms > expiresAt) expiresAt = ms
    }
  }
  return { granted, used, available, remainingPercent, usedPercent, expiresAt, observedAt }
}

/** 读 credit_grants（可注入 http / sessionKey 来源，便于离线测试）。 */
export async function fetchCreditSummary(identity = {}, deps = {}) {
  const http = deps.httpJson || curlJson
  let sess = await resolveSessionKey(identity, deps)
  if (!sess.ok) return sess
  const read = async (key) => http(CREDIT_URL, {
    method: 'GET', timeoutMs: 15000,
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
  })
  let res = await read(sess.key)
  // 显式配置的 sess 过期时，允许回退到浏览器 onboard token 再换一次。
  if ((res?.status === 401 || res?.status === 403) && sess.source !== 'browser') {
    try { resetSessionCache() } catch { /* ignore */ }
    const retry = await resolveSessionKey({}, { ...deps, noCache: true })
    if (retry.ok && retry.source !== 'session-key') { sess = retry; res = await read(retry.key) }
  }
  if (!res || res.status === 401 || res.status === 403) return { ok: false, state: 'unauthenticated', reason: 'OpenAI 平台额度接口拒绝了当前会话（HTTP ' + (res?.status ?? '未知') + '）；平台登录可能已过期，请重新登录 platform.openai.com 后刷新。' }
  if (!res.ok) return { ok: false, reason: res.reason || ('OpenAI 额度接口返回 HTTP ' + (res.status ?? '未知')) }
  const summary = parseCreditGrants(res.json, Date.now())
  if (!summary) return { ok: false, reason: 'OpenAI 额度接口返回里没有可识别的 credit_summary 字段' }
  return { ok: true, data: summary }
}

export async function probe(ctx = {}, deps = {}) {
  const now = ctx.now ?? Date.now()
  const identity = ctx.identity || {}
  if (!identity.detected) {
    return { ok: false, state: 'unconfigured', reason: '未配置龙娘 API 凭据（OPENAI_API_KEY）' }
  }
  let res
  try { res = await fetchCreditSummary(identity, deps) } catch (e) { res = { ok: false, reason: sanitizeReason(e?.message ?? e) } }
  if (!res?.ok || !res.data) {
    return { ok: false, state: res?.state || 'error', reason: res?.reason || 'OpenAI API 额度暂不可用' }
  }
  const d = res.data
  return {
    ok: true,
    data: {
      channel: 'openai',
      character: 'codex',
      sampledAt: Number.isFinite(d.observedAt) ? d.observedAt : now,
      fetchedAt: now,
      source: 'live',
      sourceLabel: 'OpenAI Platform 订阅 API 额度（平台会话只读）',
      planType: 'openai-api-credits',
      dataMode: 'quota',
      balance: {
        currency: 'USD',
        amount: d.available,
        grantedBalance: d.granted,
        usedAmount: d.used,
        percentBasis: 'official-grant',
      },
      rings: [{
        id: 'openai-credit',
        label: 'API 额度',
        kind: 'quota',
        currency: 'USD',
        balanceAmount: d.available,
        grantedAmount: d.granted,
        usedAmount: d.used,
        percentBasis: 'official-grant',
        remainingPercent: d.remainingPercent,
        usedPercent: d.usedPercent,
        resetsAt: null,
        expiresAt: d.expiresAt,
      }],
    },
  }
}

// Codex（小龙娘）额度适配器。
// 两个真实来源，都不调用大模型：
//   ① 正常任务执行时 Codex 自己写进 ~/.codex/sessions 的 rate_limits 事件（零开销、任务事件触发）；
//   ② curl 直读 ChatGPT 官方用量与重置卡明细接口（实时，只读，不消耗推理额度）；
//   ③ 本地 codex app-server 的只读 JSON-RPC 方法 account/rateLimits/read（明细接口失败时兜底）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { clampPercent, homeDir, sanitizeReason, tailText } from '../util.js'

/**
 * DSH 的 dsh-acp-adapter 用独立的 CODEX_HOME 运行龙娘（Codex ACP），升级 Pro 后新登录态写在那里；
 * 适配器若仍只读 ~/.codex，会拿着旧的 Plus 令牌得到 401 / 旧快照。这里按同一来源解析：
 *   ① 进程环境 CODEX_HOME；② DSH profile 的 cordis.patch.yml 中配置的 CODEX_HOME；③ 缺省 ~/.codex。
 */
function readProfilePatchText(env = process.env) {
  const candidates = []
  if (env.DSH_PROFILE_DIR) candidates.push(path.join(String(env.DSH_PROFILE_DIR), 'cordis.patch.yml'))
  if (env.DSH_PROFILE) candidates.push(path.join(homeDir(), '.dsh', 'profiles', String(env.DSH_PROFILE), 'cordis.patch.yml'))
  candidates.push(path.join(homeDir(), '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'))
  for (const file of [...new Set(candidates)]) {
    try { return fs.readFileSync(file, 'utf8') } catch { /* try next */ }
  }
  return null
}

/** 从 DSH profile 文本里取 dsh-acp-adapter 配置的 CODEX_HOME（取第一个未注释的值）。 */
export function parseConfiguredCodexHome(text) {
  if (typeof text !== 'string' || !text) return null
  const re = /^\s*CODEX_HOME:\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#\r\n]+))/gm
  const m = re.exec(text)
  const raw = m ? (m[1] || m[2] || m[3] || '').trim() : ''
  return raw || null
}

export function resolveCodexHome(options = {}) {
  const env = options.env || process.env
  const fromEnv = typeof env.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : ''
  if (fromEnv) return path.resolve(fromEnv)
  const configText = options.configText !== undefined ? options.configText : readProfilePatchText(env)
  const fromConfig = parseConfiguredCodexHome(configText)
  if (fromConfig) return path.resolve(fromConfig)
  return path.join(homeDir(), '.codex')
}

const SESSION_ROOT = () => path.join(resolveCodexHome(), 'sessions')

let rolloutCache = { at: 0, files: [] }

function listRollouts() {
  const now = Date.now()
  if (now - rolloutCache.at < 15000) return rolloutCache.files
  const out = []
  const root = SESSION_ROOT()
  const walk = (dir, depth) => {
    if (depth > 5) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full, depth + 1)
      else if (ent.isFile() && ent.name.toLowerCase().endsWith('.jsonl')) {
        try { out.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs }) } catch { /* vanished */ }
      }
    }
  }
  walk(root, 0)
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  rolloutCache = { at: now, files: out }
  return out
}

function findRateLimits(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 7) return null
  if (Object.prototype.hasOwnProperty.call(node, 'rate_limits') && node.rate_limits && typeof node.rate_limits === 'object') {
    return node.rate_limits
  }
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') {
      const found = findRateLimits(value, depth + 1)
      if (found) return found
    }
  }
  return null
}

function windowFromRaw(p) {
  if (!p || typeof p !== 'object') return null
  const used = Number(p.used_percent ?? p.usedPercent)
  const remaining = clampPercent(100 - used)
  if (remaining === null) return null
  const mins = Number(p.window_minutes ?? p.windowDurationMins)
  const resets = Number(p.resets_at ?? p.resetsAt)
  return {
    usedPercent: clampPercent(used),
    remainingPercent: remaining,
    windowDurationMins: Number.isFinite(mins) ? mins : null,
    resetsAt: Number.isFinite(resets) && resets > 0 ? resets * 1000 : null,
  }
}

/** 周/长周期窗口按实际上限识别：Pro 的周额度放在 primary 位（604800 秒），不能再按“主槽=短周期”猜。 */
export function windowKind(mins, fallbackKind) {
  const n = Number(mins)
  if (Number.isFinite(n) && n > 0) return n >= 5760 ? 'long' : 'short'
  return fallbackKind
}

export function windowLabel(mins, fallbackKind) {
  const known = { 60: '1 小时额度', 300: '5 小时额度', 1440: '每日额度', 10080: '周额度' }
  if (Number.isFinite(mins) && mins > 0) {
    if (known[mins]) return known[mins]
    if (mins < 60) return Math.round(mins) + ' 分钟额度'
    if (mins % 60 === 0) return (mins / 60) + ' 小时额度'
    return Math.round(mins) + ' 分钟额度'
  }
  return fallbackKind === 'short' ? '短周期额度' : '长周期额度'
}

/** 只读整理重置卡摘要；不保留不透明 ID、标题或描述，到期时间换算成毫秒。未知的详情保持 null。 */
export function normalizeResetCredits(raw, observedAt = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const availableCount = Number(raw.availableCount ?? raw.available_count)
  if (!Number.isSafeInteger(availableCount) || availableCount < 0) return null
  const list = raw.credits
  const credits = Array.isArray(list)
    ? list.map((item) => {
        const rawExpiry = item && typeof item === 'object' ? (item.expiresAt ?? item.expires_at) : null
        // app-server 的明细用 Unix 秒；官方 HTTP 明细接口用 ISO 8601 字符串。
        const text = typeof rawExpiry === 'string' ? rawExpiry.trim() : rawExpiry
        const numeric = typeof text === 'number' || (typeof text === 'string' && /^\d+(?:\.\d+)?$/.test(text))
        const seconds = numeric ? Number(text) : NaN
        const exp = numeric ? (Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null)
          : (typeof text === 'string' && text ? Date.parse(text) : NaN)
        const status = item && typeof item === 'object' && typeof item.status === 'string' ? item.status : 'unknown'
        return { status, expiresAt: Number.isFinite(exp) && exp > 0 ? exp : null }
      })
    : null
  return { availableCount, credits, observedAt }
}

/** 只沿用有限时窗内的旧卡明细；后端偶尔返回 availableCount>0 却省略 credits 明细。 */
const RESET_CREDIT_CARRY_MAX_AGE_MS = 15 * 60 * 1000
function freshResetCredits(resetCredits, now, staleAfterMs) {
  const observedAt = Number(resetCredits?.observedAt)
  const maxAge = Math.min(staleAfterMs, RESET_CREDIT_CARRY_MAX_AGE_MS)
  return resetCredits && Number.isFinite(observedAt) && observedAt > 0
    && now - observedAt <= maxAge && observedAt <= now + 5 * 60 * 1000
    ? resetCredits : null
}

function normalize(raw, sampledAt, source, extra = {}) {
  const primary = windowFromRaw(raw?.primary)
  const secondary = windowFromRaw(raw?.secondary)
  const rings = []
  if (primary) rings.push({ id: 'primary', label: windowLabel(primary.windowDurationMins, 'short'), kind: windowKind(primary.windowDurationMins, 'short'), ...primary })
  if (secondary) rings.push({ id: 'secondary', label: windowLabel(secondary.windowDurationMins, 'long'), kind: windowKind(secondary.windowDurationMins, 'long'), ...secondary })
  if (!rings.length) return null
  return {
    channel: 'codex',
    sampledAt,
    source,
    planType: typeof raw?.plan_type === 'string' ? raw.plan_type : (typeof raw?.planType === 'string' ? raw.planType : null),
    ordinaryUsageAllowed: typeof raw?.ordinary_usage_allowed === 'boolean'
      ? raw.ordinary_usage_allowed
      : (typeof raw?.ordinaryUsageAllowed === 'boolean' ? raw.ordinaryUsageAllowed : null),
    credits: raw?.credits && typeof raw.credits === 'object'
      ? { hasCredits: !!raw.credits.has_credits || !!raw.credits.hasCredits, unlimited: !!raw.credits.unlimited }
      : null,
    rings,
    ...extra,
  }
}

/** 读最新几条 rollout 的最后一段，找最近一次真实 rate_limits 事件。 */
export function readLatestLocalSnapshot(files = listRollouts()) {
  for (const item of files.slice(0, 4)) {
    const text = tailText(item.file, 400000)
    if (!text.includes('rate_limits')) continue
    const lines = text.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line.includes('rate_limits')) continue
      let obj
      try { obj = JSON.parse(line) } catch { continue }
      const raw = findRateLimits(obj)
      if (!raw) continue
      let ts = Date.parse(obj.timestamp || obj.ts || '')
      if (!Number.isFinite(ts)) ts = item.mtimeMs
      const snap = normalize(raw, ts, 'task-event')
      if (snap) return snap
    }
  }
  return null
}

function findNode() {
  // Resolve generically from environment: explicit override, npm global prefix, PATH, then default install location.
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).map((dir) => dir.trim().replace(/^"|"$/g, '')).filter(Boolean)
  const candidates = [
    process.env.DSH_NODE_PATH,
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node.exe') : null,
    ...pathDirs.map((dir) => path.join(dir, 'node.exe')),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
  ].filter(Boolean)
  const seen = new Set()
  for (const c of candidates) { if (seen.has(c)) continue; seen.add(c); try { if (fs.existsSync(c)) return c } catch { /* ignore */ } }
  return null
}

function findCodexCli() {
  const candidates = [
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js') : null,
  ].filter(Boolean)
  for (const c of candidates) { try { if (fs.existsSync(c)) return c } catch { /* ignore */ } }
  return null
}

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'

/** 把环境变量 / Windows 注册表里的代理值整理成 curl 与 Codex 都能识别的 URL。 */
export function normalizeProxy(raw) {
  let text = String(raw ?? '').trim()
  if (!text) return null
  if (text.includes(';') || /^[a-z0-9_-]+=/i.test(text)) {
    const pairs = text.split(';').map((part) => part.split('=').map((s) => s.trim())).filter((pair) => pair.length === 2)
    const pick = pairs.find((pair) => /^https$/i.test(pair[0])) || pairs.find((pair) => /^http$/i.test(pair[0]))
    text = pick ? pick[1] : ''
    if (!text) return null
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'http://' + text
  return text.replace(/\/+$/, '')
}

let systemProxyCache = { at: 0, value: null }

/** Windows 系统代理：mihomo 这类客户端只改注册表，Node / Codex 子进程不会自动继承。 */
export function readSystemProxy() {
  const now = Date.now()
  if (systemProxyCache.at && now - systemProxyCache.at < 30000) return systemProxyCache.value
  let value = null
  if (process.platform === 'win32') {
    try {
      const result = spawnSync('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', windowsHide: true, timeout: 1500 })
      const out = String(result.stdout || '')
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)
      const match = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)
      if (enabled && match) value = normalizeProxy(match[1])
    } catch { value = null }
  }
  systemProxyCache = { at: now, value }
  return value
}

export function resolveCodexProxy() {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const value = normalizeProxy(process.env[key])
    if (value) return value
  }
  return readSystemProxy()
}

function codexChildEnv(proxy) {
  const env = { ...process.env, NO_COLOR: '1' }
  // ALL_PROXY 会让部分 HTTP 客户端走错协议；只固定注入 HTTP(S)_PROXY（大小写都写，兼容不同读取方）。
  delete env.ALL_PROXY
  delete env.all_proxy
  if (proxy) {
    env.HTTP_PROXY = proxy
    env.HTTPS_PROXY = proxy
    env.http_proxy = proxy
    env.https_proxy = proxy
  }
  // 让 app-server 子进程使用与 HTTP 直读相同的登录态（DSH 配置的 CODEX_HOME）。
  env.CODEX_HOME = resolveCodexHome()
  return env
}

/** 把 ChatGPT 官方用量接口的 snake_case 返回整理成适配器的标准快照；不调用模型。 */
export function parseWhamUsage(raw, observedAt = Date.now()) {
  if (!raw || typeof raw !== 'object') return null
  const rl = raw.rate_limit
  if (!rl || typeof rl !== 'object') return null
  const convert = (w) => {
    if (!w || typeof w !== 'object') return null
    const used = Number(w.used_percent ?? w.usedPercent)
    if (!Number.isFinite(used)) return null
    const out = { used_percent: used }
    const windowSeconds = Number(w.limit_window_seconds ?? w.limitWindowSeconds)
    if (Number.isFinite(windowSeconds) && windowSeconds > 0) out.window_minutes = windowSeconds / 60
    const resetAt = Number(w.reset_at ?? w.resetAt ?? w.resets_at ?? w.resetsAt)
    if (Number.isFinite(resetAt) && resetAt > 0) out.resets_at = resetAt
    return out
  }
  const primary = convert(rl.primary_window)
  const secondary = convert(rl.secondary_window)
  if (!primary && !secondary) return null
  const counts = raw.rate_limit_reset_credits
  const resetCredits = counts && typeof counts === 'object'
    ? normalizeResetCredits({ availableCount: counts.available_count ?? counts.availableCount, credits: counts.credits }, observedAt)
    : null
  const snap = normalize({
    primary,
    secondary,
    plan_type: raw.plan_type,
    ordinary_usage_allowed: typeof rl.allowed === 'boolean' ? rl.allowed : undefined,
    credits: raw.credits,
  }, observedAt, 'live', {
    ...(resetCredits ? { resetCredits } : {}),
    transport: 'http-usage',
  })
  if (!snap) return null
  snap.sampledAt = observedAt
  snap.fetchedAt = observedAt
  return snap
}

function readCodexCredential() {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(resolveCodexHome(), 'auth.json'), 'utf8'))
    const token = auth?.tokens?.access_token
    const accountId = auth?.tokens?.account_id ?? auth?.account_id
    // 令牌只放 curl 的 stdin 配置；不写日志、不进命令行参数、不进入缓存。
    if (typeof token !== 'string' || token.length === 0 || /[\r\n"]/.test(token)) return null
    return {
      token,
      accountId: typeof accountId === 'string' && accountId.length > 0 && !/[\r\n"]/.test(accountId) ? accountId : null,
    }
  } catch { return null }
}

function findCurl() {
  if (process.platform === 'win32') {
    const candidate = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'curl.exe')
    try { if (fs.existsSync(candidate)) return candidate } catch { /* ignore */ }
  }
  return 'curl'
}

/**
 * 实时通道二：用 Windows 自带 curl 直读 ChatGPT 用量接口（走同一登录态与代理）。
 * 本机实测 Codex app-server 的 HTTP 客户端经代理经常 16–20 秒后 fetch 失败，而 curl 6/6 成功（3–6 秒）。
 * 返回的窗口额度与 app-server 同源；用量响应只有重置卡数量，明细由 codexHttpResetCredits 单独只读补齐。
 */
export function codexHttpLimits({ timeoutMs = 12000 } = {}) {
  return new Promise((resolve) => {
    const credential = readCodexCredential()
    if (!credential) { resolve({ ok: false, reason: '未找到可用的 Codex 登录令牌' }); return }
    const { token, accountId } = credential
    const proxy = resolveCodexProxy()
    const limitSec = Math.max(1, Math.round(timeoutMs / 1000))
    const args = ['-sS', '--fail-with-body', '-m', String(limitSec), '-w', '\n%{http_code}', '-K', '-']
    if (proxy) args.push('-x', proxy)
    args.push(USAGE_URL)
    let child
    try {
      child = spawn(findCurl(), args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, NO_COLOR: '1' } })
    } catch (e) {
      resolve({ ok: false, reason: '启动 curl 失败：' + sanitizeReason(e?.message ?? e) })
      return
    }
    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.stdin.end() } catch { /* ignore */ }
      try { child.kill() } catch { /* ignore */ }
      resolve(value)
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'Codex 额度 HTTP 直读超时' }), Math.max(2000, timeoutMs) + 2500)
    child.stdout?.on('data', (d) => { stdout = (stdout + String(d)).slice(-1_000_000) })
    child.stderr?.on('data', (d) => { stderr = (stderr + String(d)).slice(-500) })
    child.on('error', (e) => finish({ ok: false, reason: 'curl 进程错误：' + sanitizeReason(e?.message ?? e) }))
    child.on('exit', (code) => {
      if (settled) return
      const trimmed = stdout.trimEnd()
      const match = trimmed.match(/\n(\d{3})$/)
      const status = match ? Number(match[1]) : null
      const body = match ? trimmed.slice(0, trimmed.length - match[0].length) : trimmed
      if (code !== 0 || status !== 200) {
        const detail = sanitizeReason(stderr.trim()).slice(0, 160)
        finish({ ok: false, reason: `Codex 用量接口返回 HTTP ${status ?? '未知'}（curl code ${code}${detail ? '：' + detail : ''}）` })
        return
      }
      let raw
      try { raw = JSON.parse(body) } catch { finish({ ok: false, reason: 'Codex 用量接口返回不是 JSON' }); return }
      const snap = parseWhamUsage(raw, Date.now())
      if (!snap) { finish({ ok: false, reason: 'Codex 用量接口返回里没有可识别的额度窗口' }); return }
      finish({ ok: true, data: snap })
    })
    child.stdin?.on('error', () => { /* exit handler reports */ })
    try {
      child.stdin.write([
        'header = "Authorization: Bearer ' + token + '"',
        'header = "Accept: application/json"',
        ...(accountId ? ['header = "ChatGPT-Account-ID: ' + accountId + '"'] : []),
        '',
      ].join('\n'))
      child.stdin.end()
    } catch { /* exit handler reports */ }
  })
}

/**
 * 只读补齐重置卡明细。app-server 内部的明细请求有约 5 秒超时，超时会静默退化成只有数量；
 * 官方 HTTP 明细接口经同一代理直读，返回状态、Unix 秒或 ISO 8601 到期时间。
 * 只发 GET，不调用任何兑换接口；返回仍走 normalizeResetCredits 白名单。
 */
export function codexHttpResetCredits({ timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    const credential = readCodexCredential()
    if (!credential) { resolve({ ok: false, reason: '未找到可用的 Codex 登录令牌' }); return }
    const { token, accountId } = credential
    const proxy = resolveCodexProxy()
    const limitSec = Math.max(1, Math.round(timeoutMs / 1000))
    const args = ['-sS', '--fail-with-body', '-m', String(limitSec), '-w', '\n%{http_code}', '-K', '-']
    if (proxy) args.push('-x', proxy)
    args.push(RESET_CREDITS_URL)
    let child
    try {
      child = spawn(findCurl(), args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, NO_COLOR: '1' } })
    } catch (e) {
      resolve({ ok: false, reason: '启动 curl 失败：' + sanitizeReason(e?.message ?? e) })
      return
    }
    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.stdin.end() } catch { /* ignore */ }
      try { child.kill() } catch { /* ignore */ }
      resolve(value)
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'Codex 重置卡明细 HTTP 直读超时' }), Math.max(2000, timeoutMs) + 2500)
    child.stdout?.on('data', (d) => { stdout = (stdout + String(d)).slice(-1_000_000) })
    child.stderr?.on('data', (d) => { stderr = (stderr + String(d)).slice(-500) })
    child.on('error', (e) => finish({ ok: false, reason: 'curl 进程错误：' + sanitizeReason(e?.message ?? e) }))
    child.on('exit', (code) => {
      if (settled) return
      const trimmed = stdout.trimEnd()
      const match = trimmed.match(/\n(\d{3})$/)
      const status = match ? Number(match[1]) : null
      const body = match ? trimmed.slice(0, trimmed.length - match[0].length) : trimmed
      if (code !== 0 || status !== 200) {
        const detail = sanitizeReason(stderr.trim()).slice(0, 160)
        finish({ ok: false, reason: `Codex 重置卡明细接口返回 HTTP ${status ?? '未知'}（curl code ${code}${detail ? '：' + detail : ''}）` })
        return
      }
      let raw
      try { raw = JSON.parse(body) } catch { finish({ ok: false, reason: 'Codex 重置卡明细接口返回不是 JSON' }); return }
      const detail = normalizeResetCredits(raw, Date.now())
      if (!detail) { finish({ ok: false, reason: 'Codex 重置卡明细接口返回里没有可识别的数量' }); return }
      finish({ ok: true, data: detail })
    })
    child.stdin?.on('error', () => { /* exit handler reports */ })
    try {
      child.stdin.write([
        'header = "Authorization: Bearer ' + token + '"',
        'header = "Accept: application/json"',
        'header = "User-Agent: codex-cli"',
        ...(accountId ? ['header = "ChatGPT-Account-ID: ' + accountId + '"'] : []),
        '',
      ].join('\n'))
      child.stdin.end()
    } catch { /* exit handler reports */ }
  })
}

/** 只读实时查询：codex app-server 的 account/rateLimits/read。 */
export function codexLiveLimits({ timeoutMs = 20000, proxy } = {}) {
  return new Promise((resolve) => {
    const cli = findCodexCli()
    const node = findNode()
    if (!cli || !node) { resolve({ ok: false, missingCli: true, reason: '找不到本机 codex CLI' }); return }
    const effectiveProxy = proxy === undefined ? resolveCodexProxy() : normalizeProxy(proxy)
    let child
    try {
      child = spawn(node, [cli, 'app-server', '--listen', 'stdio://'], {
        env: codexChildEnv(effectiveProxy),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      resolve({ ok: false, reason: '启动 codex app-server 失败：' + sanitizeReason(e?.message ?? e) })
      return
    }
    let settled = false
    let buf = ''
    let stderr = ''
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.stdin.end() } catch { /* ignore */ }
      try { child.kill() } catch { /* ignore */ }
      resolve(value)
    }
    const timer = setTimeout(() => finish({ ok: false, reason: 'Codex 额度查询超时' }), Math.max(3000, timeoutMs))
    child.stderr?.on('data', (d) => { stderr = (stderr + String(d)).slice(-2000) })
    child.on('error', (e) => finish({ ok: false, reason: 'codex app-server 进程错误：' + sanitizeReason(e?.message ?? e) }))
    child.on('exit', (code) => {
      if (!settled) finish({ ok: false, reason: 'codex app-server 提前退出（code ' + code + '）' })
    })
    const send = (msg) => { try { child.stdin.write(JSON.stringify(msg) + '\n') } catch { /* exit handler reports */ } }
    child.stdout?.on('data', (chunk) => {
      buf += String(chunk)
      if (buf.length > 2_000_000) buf = buf.slice(-1_000_000)
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id === 1) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          // 显式请求详情：省略该字段时，本机后端可能只返回可用数量而不给到期时间。
          send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: false } })
        } else if (msg.id === 2) {
          if (msg.error) { finish({ ok: false, reason: sanitizeReason(msg.error.message || 'rateLimits/read 返回错误') }); return }
          const result = msg.result ?? {}
          const limits = result.rateLimits ?? result.rate_limits ?? result
          const observedAt = Date.now()
          const resetCredits = normalizeResetCredits(result.rateLimitResetCredits ?? result.rate_limit_reset_credits, observedAt)
          const snap = normalize(limits, Date.now(), 'live', {
            ordinaryUsageAllowed: typeof result.ordinaryUsageAllowed === 'boolean'
              ? result.ordinaryUsageAllowed
              : (typeof limits?.ordinaryUsageAllowed === 'boolean' ? limits.ordinaryUsageAllowed : null),
            ...(resetCredits ? { resetCredits } : {}),
          })
          if (!snap) { finish({ ok: false, reason: 'rateLimits/read 返回里没有可识别的额度窗口' }); return }
          snap.sampledAt = Date.now()
          snap.fetchedAt = Date.now()
          finish({ ok: true, data: snap })
        }
      }
    })
    setTimeout(() => {
      if (!settled) send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dsh-agent-quota', version: '0.1.0' } },
      })
    }, 300)
  })
}

/**
 * 采集入口。ctx: { settings, prev, staleAfterMs, now }
 * 规则：本地出现比缓存更新的任务快照 → 直接用（零开销）；否则实时只读查询；
 * 实时失败但手头有旧快照 → 返回旧值并注明降级原因。
 */
function hasDatedAvailable(resetCredits) {
  return !!resetCredits && Array.isArray(resetCredits.credits)
    && resetCredits.credits.some((credit) => credit?.status === 'available' && Number.isFinite(credit?.expiresAt))
}

/**
 * 实测同一只读接口偶尔返回 availableCount:1、credits:null，下一轮又带明细。
 * 数量一致且仍在时效内时沿用上一份有到期时间的明细；数量变成 0 或变化则不信旧明细。
 */
function mergeResetCredits(snap, prev, now, staleAfterMs) {
  const prior = freshResetCredits(prev?.resetCredits, now, staleAfterMs)
  const latest = snap?.resetCredits
  const datedLatest = hasDatedAvailable(latest)
  const keepPrior = prior && (!latest
    || (latest.availableCount > 0 && latest.availableCount === prior.availableCount && !datedLatest))
  return { ...snap, ...(keepPrior ? { resetCredits: prior } : {}), fetchedAt: now }
}

/**
 * 采集入口。ctx: { settings, prev, staleAfterMs, now }
 * 规则：本地出现比缓存更新的任务快照 → 直接用（零开销）；否则实时只读查询：
 *   ① curl 直读 ChatGPT 用量接口（同源、经代理稳定），缺重置卡明细时再直读官方明细接口；
 *   ② 明细直读失败时才调用 codex app-server（可能超时后静默退化）；
 *   ③ 实时都失败：保留上一份仍新鲜的干净实时样本（不改采样时间，但标明降级原因），其次才降级旧任务快照并注明原因。
 * 调度方传入有限 maxAgeMs（派单强刷新）时，HTTP 用量接口成功即返回窗口读数：
 *   跳过额外的明细 HTTP 直读与为补明细而等待的 app-server，避免把派单卡在 10 秒明细超时上；
 *   已有的新鲜明细仍由 mergeResetCredits 沿用，不伪造任何采样时间。HTTP 失败时 app-server 兜底不变。
 */
export async function probe(ctx, deps = {}) {
  const now = ctx.now ?? Date.now()
  const readLocal = deps.readLocal ?? readLatestLocalSnapshot
  const liveLimits = deps.liveLimits ?? codexLiveLimits
  // 单测注入 liveLimits 时不自动启用真实 HTTP 直读（避免触网）；需要时显式注入 viaHttp。
  const viaHttp = deps.viaHttp !== undefined ? deps.viaHttp : (deps.liveLimits ? null : codexHttpLimits)
  const fetchCreditDetails = deps.resetCreditDetails !== undefined ? deps.resetCreditDetails
    : (deps.viaHttp || deps.liveLimits ? null : codexHttpResetCredits)
  const local = readLocal()
  const prev = ctx.prev
  const staleAfterMs = ctx.staleAfterMs ?? 900000
  // 调度方可要求更短的采样时限；强制实时读取时，即使本地事件刚写入也不冒充实时。
  const acceptedLocalAge = Number.isFinite(ctx.maxAgeMs) && ctx.maxAgeMs >= 0 ? Math.min(staleAfterMs, ctx.maxAgeMs) : staleAfterMs
  // 派单强刷新（有限 maxAgeMs）只要窗口读数够新即可，不为重置卡明细额外串行等待。
  const boundedByMaxAge = Number.isFinite(ctx.maxAgeMs) && ctx.maxAgeMs >= 0
  if (ctx.forceLive !== true && local && local.sampledAt > (prev?.sampledAt ?? 0) && now - local.sampledAt <= acceptedLocalAge) {
    // 任务事件没有重置卡字段；沿用最近一次实时读取的卡信息，但保留其观测时间，避免无限续期。
    const carryResetCredits = freshResetCredits(prev?.resetCredits, now, staleAfterMs)
    return { ok: true, data: { ...local, ...(carryResetCredits ? { resetCredits: prev.resetCredits } : {}), fetchedAt: now } }
  }

  let viaHttpReason = ''
  if (typeof viaHttp === 'function') {
    let snap = null
    try { snap = await viaHttp({ timeoutMs: 12000 }) } catch (e) { snap = { ok: false, reason: e?.message ?? e } }
    if (snap?.ok && snap.data && Array.isArray(snap.data.rings) && snap.data.rings.length) {
      let httpData = snap.data
      let httpReset = httpData.resetCredits
      let httpCount = httpReset ? Number(httpReset.availableCount) : null
      let detailResolved = false
      if (!boundedByMaxAge && httpCount !== 0 && !hasDatedAvailable(httpReset) && typeof fetchCreditDetails === 'function') {
        let details = null
        try { details = await fetchCreditDetails({ timeoutMs: 10000 }) } catch (e) { details = { ok: false, reason: e?.message ?? e } }
        if (details?.ok && details.data) {
          // 明细接口比用量响应更新，单独以它为准；即使数量刚变为 0，也不能再把旧卡续回去。
          httpData = { ...httpData, resetCredits: details.data }
          httpReset = details.data
          httpCount = Number(httpReset.availableCount)
          detailResolved = true
        }
      }
      const prior = freshResetCredits(prev?.resetCredits, now, staleAfterMs)
      const priorWouldCarry = !!prior && (!httpReset || (httpCount > 0 && httpCount === prior.availableCount && !hasDatedAvailable(httpReset)))
      const haveDetails = hasDatedAvailable(httpReset) || (priorWouldCarry && hasDatedAvailable(prior))
      // 明细直读失败、且没有可沿用或已解析的明细时，再让 app-server 兜底。
      if (!boundedByMaxAge && !haveDetails && !detailResolved && httpCount !== 0) {
        let rpc = null
        try { rpc = await liveLimits({ timeoutMs: 12000 }) } catch (e) { rpc = { ok: false, reason: e?.message ?? e } }
        if (rpc?.ok && rpc.data && Array.isArray(rpc.data.rings) && rpc.data.rings.length) {
          return { ok: true, data: mergeResetCredits(rpc.data, prev, now, staleAfterMs) }
        }
      }
      return { ok: true, data: mergeResetCredits(httpData, prev, now, staleAfterMs) }
    }
    viaHttpReason = sanitizeReason(snap?.reason ?? 'HTTP 直读失败')
  }

  let live
  try { live = await liveLimits({ timeoutMs: 12000 }) } catch (e) { live = { ok: false, reason: e?.message ?? e } }
  if (live?.ok && live.data) return { ok: true, data: mergeResetCredits(live.data, prev, now, staleAfterMs) }
  const liveReason = sanitizeReason(live?.reason ?? '实时查询失败')
  const failReason = viaHttpReason ? `HTTP 直读：${viaHttpReason}；app-server：${liveReason}` : liveReason

  // 实时接口偶发失败时，保留上一份仍新鲜、未降级的实时样本；沿用它的真实采样时间，不伪造新鲜度，
  // 同时必须标明降级原因，让引擎/界面按 stale 处理，不能把旧样本当成刚采样成功的实时读数。
  const prevSampledAt = Number(prev?.sampledAt)
  if (prev && Array.isArray(prev.rings) && prev.rings.length && !prev.degradedReason
    && Number.isFinite(prevSampledAt) && prevSampledAt > 0 && now - prevSampledAt >= 0 && now - prevSampledAt <= staleAfterMs) {
    return { ok: true, data: { ...prev, fetchedAt: now, degradedReason: `实时查询失败（${failReason}），显示最近一次实时样本` } }
  }
  if (local) {
    return {
      ok: true,
      data: { ...local, fetchedAt: now, degradedReason: `实时查询失败（${failReason}），显示最近一次任务快照` },
    }
  }
  return { ok: false, state: live?.missingCli ? 'missing_cli' : 'error', reason: liveReason }
}

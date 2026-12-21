// Codex（小龙娘）额度适配器。
// 两个真实来源，都不调用大模型：
//   ① 正常任务执行时 Codex 自己写进 ~/.codex/sessions 的 rate_limits 事件（零开销、任务事件触发）；
//   ② 本地 codex app-server 的只读 JSON-RPC 方法 account/rateLimits/read（实时，约 6 秒，不消耗推理额度）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { clampPercent, homeDir, sanitizeReason, tailText } from '../util.js'

const SESSION_ROOT = () => path.join(homeDir(), '.codex', 'sessions')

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
        const exp = rawExpiry === null || rawExpiry === undefined || rawExpiry === '' ? NaN : Number(rawExpiry)
        const status = item && typeof item === 'object' && typeof item.status === 'string' ? item.status : 'unknown'
        return { status, expiresAt: Number.isFinite(exp) && exp > 0 ? exp * 1000 : null }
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
  if (primary) rings.push({ id: 'primary', label: windowLabel(primary.windowDurationMins, 'short'), kind: 'short', ...primary })
  if (secondary) rings.push({ id: 'secondary', label: windowLabel(secondary.windowDurationMins, 'long'), kind: 'long', ...secondary })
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

/** 只读实时查询：codex app-server 的 account/rateLimits/read。 */
export function codexLiveLimits({ timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const cli = findCodexCli()
    const node = findNode()
    if (!cli || !node) { resolve({ ok: false, missingCli: true, reason: '找不到本机 codex CLI' }); return }
    let child
    try {
      child = spawn(node, [cli, 'app-server', '--listen', 'stdio://'], {
        env: { ...process.env, NO_COLOR: '1' },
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
export async function probe(ctx, deps = {}) {
  const now = ctx.now ?? Date.now()
  const readLocal = deps.readLocal ?? readLatestLocalSnapshot
  const liveLimits = deps.liveLimits ?? codexLiveLimits
  const local = readLocal()
  const prev = ctx.prev
  const staleAfterMs = ctx.staleAfterMs ?? 900000
  // 调度方可要求更短的采样时限；强制实时读取时，即使本地事件刚写入也不冒充实时。
  const acceptedLocalAge = Number.isFinite(ctx.maxAgeMs) && ctx.maxAgeMs >= 0 ? Math.min(staleAfterMs, ctx.maxAgeMs) : staleAfterMs
  if (ctx.forceLive !== true && local && local.sampledAt > (prev?.sampledAt ?? 0) && now - local.sampledAt <= acceptedLocalAge) {
    // 任务事件没有重置卡字段；沿用最近一次实时读取的卡信息，但保留其观测时间，避免无限续期。
    const carryResetCredits = freshResetCredits(prev?.resetCredits, now, staleAfterMs)
    return { ok: true, data: { ...local, ...(carryResetCredits ? { resetCredits: prev.resetCredits } : {}), fetchedAt: now } }
  }
  const live = await liveLimits({ timeoutMs: 20000 })
  if (live.ok) {
    // 实测同一只读接口偶尔返回 availableCount:1、credits:null，下一轮又带明细。
    // 数量一致且仍在时效内时沿用上一份有到期时间的明细；数量变成 0 或变化则不信旧明细。
    const prior = freshResetCredits(prev?.resetCredits, now, staleAfterMs)
    const latest = live.data?.resetCredits
    const hasDatedAvailable = !!latest && Array.isArray(latest.credits)
      && latest.credits.some((credit) => credit?.status === 'available' && Number.isFinite(credit?.expiresAt))
    const keepPrior = prior && (!latest
      || (latest.availableCount > 0 && latest.availableCount === prior.availableCount && !hasDatedAvailable))
    return { ok: true, data: { ...live.data, ...(keepPrior ? { resetCredits: prior } : {}), fetchedAt: now } }
  }
  if (local) {
    return {
      ok: true,
      data: { ...local, fetchedAt: now, degradedReason: `实时查询失败（${sanitizeReason(live.reason)}），显示最近一次任务快照` },
    }
  }
  return { ok: false, state: live.missingCli ? 'missing_cli' : 'error', reason: sanitizeReason(live.reason) }
}

// Antigravity（极其猫 / Google Antigravity CLI，命令 agy）额度适配器。
// 官方 CLI 自带只读子命令：`agy login --status`（登录态）、`agy usage --json`（账户额度）。
// 两条命令都不触发模型推理。`usage --json` 的真实结构已在 2026-12-17 本机返回中核对：
// command.data.groups[] → buckets[]，每个桶给 remaining_fraction 与 window；部分桶有 reset_time。
// 解析只接受这套明确结构；不认识的形状返回“暂不支持”，绝不猜一个数字出来。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { clampPercent, sanitizeReason } from '../util.js'

export function antigravityBin(settings = {}) {
  const custom = String(settings.antigravityBin ?? '').trim()
  if (custom) return custom
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(local, 'agy', 'bin', 'agy.exe')
}

// 异步启动、设置硬超时并截断输出；绝不在宿主事件循环里同步等待子进程。
function run(binary, args, timeout = 10000) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } })
    } catch (error) {
      resolve({ status: null, error, stdout: '', stderr: '' })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (extra = {}) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: child.exitCode, stdout, stderr, error: null, ...extra })
    }
    const timer = setTimeout(() => {
      const error = new Error('CLI 查询超时')
      error.name = 'TimeoutError'
      try { child.kill() } catch { /* ignore */ }
      finish({ error })
    }, timeout)
    child.stdout.on('data', (chunk) => { stdout = (stdout + String(chunk)).slice(-200000) })
    child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-20000) })
    child.on('error', (error) => finish({ error }))
    child.on('close', (code) => finish({ status: code }))
  })
}

function clean(text) {
  return String(text ?? '').replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '').replace(/^\uFEFF/, '').trim()
}

// 只有 CLI 明确给出“未登录/未认证/无凭证”的返回值才算未登录；超时、启动失败、非零退出都是可重试的进程错误。
const LOGIN_ABSENT_RE = /(?:^|[\s"'{,(])(?:not\s+(?:logged|signed)\s+in|not\s+authenticated|unauthenticated|no\s+(?:valid\s+|active\s+|available\s+)?(?:credentials?|tokens?|session|account)|login\s+required|authentication\s+required|sign[-\s]?in\s+required|signed\s+out|logged\s+out)(?=$|[\s"'.,;:!)}\]])/i
const LOGIN_ABSENT_FLAG_RE = /\b(?:logged[_-]?in|signed[_-]?in|authenticated|isAuthenticated)\b["']?\s*[:=]\s*false\b/i
const LOGIN_ABSENT_ZH_RE = /未登录|未登陆|未授权|未认证|无凭证|没有凭证|缺少凭证|无有效凭证|无可用凭证|请先登录|请登录|需要登录|登录已过期|登录过期|登录失效|登录已失效|尚未登录/

/** 判断输出文本里是否有明确的“未登录/无凭证”信号；有则返回 true，没有明确信号返回 false。 */
export function explicitLoginAbsent(text) {
  const s = String(text ?? '')
  if (!s.trim()) return false
  return LOGIN_ABSENT_FLAG_RE.test(s) || LOGIN_ABSENT_RE.test(s) || LOGIN_ABSENT_ZH_RE.test(s)
}

function lastLineOf(text) {
  return clean(text).split(/\r?\n/).filter(Boolean).pop() ?? ''
}

/**
 * 把一次 `agy login --status` 子进程结果分成三类：
 *   in（明确已登录）、unauthenticated（明确未登录/无凭证）、error（超时或进程失败，可重试）。
 */
export function classifyLoginResult(result) {
  const r = result && typeof result === 'object' ? result : {}
  const err = r.error
  if (err) {
    const msg = sanitizeReason(err?.message ?? err, 160) || '进程错误'
    const timeout = err?.name === 'TimeoutError' || /超时|timeout|timed\s*out/i.test(msg)
    return {
      outcome: 'error',
      retryable: true,
      detail: lastLineOf(`${r.stdout ?? ''}\n${r.stderr ?? ''}`) || msg,
      reason: (timeout ? 'agy login --status 查询超时' : 'agy login --status 执行失败') + '：' + msg,
    }
  }
  const output = clean(`${r.stdout ?? ''}\n${r.stderr ?? ''}`)
  const detail = lastLineOf(output)
  // 输出里明确写了未登录/无凭证：即使退出码是 0 或非 0，都按未登录处理。
  if (explicitLoginAbsent(output)) return { outcome: 'unauthenticated', detail }
  if (r.status === 0) return { outcome: 'in', detail }
  const why = sanitizeReason(detail || ('exit ' + r.status), 160)
  return {
    outcome: 'error',
    retryable: true,
    detail,
    reason: `agy login --status 进程失败（退出码 ${r.status ?? '未知'}）：${why}`,
  }
}

export async function loginStatus(binary, deps = {}) {
  const runner = typeof deps.run === 'function' ? deps.run : run
  try {
    const r = await runner(binary, ['login', '--status'], 10000)
    const verdict = classifyLoginResult(r)
    return {
      signedIn: verdict.outcome === 'in',
      detail: verdict.detail || '',
      outcome: verdict.outcome,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      ...(verdict.retryable ? { retryable: true } : {}),
    }
  } catch (e) {
    const msg = sanitizeReason(e?.message ?? e, 160)
    return { signedIn: false, detail: msg, outcome: 'error', reason: 'agy login --status 执行异常：' + msg, retryable: true }
  }
}

const WINDOW_INFO = {
  '5h': { key: '5h', kind: 'short', label: '5 小时额度', mins: 300, order: 0 },
  weekly: { key: 'weekly', kind: 'long', label: '周额度', mins: 10080, order: 1 },
}

export function poolInfo(name, index) {
  const lower = String(name ?? '').toLowerCase()
  if (/\bgemini\b/.test(lower)) return { id: 'self', label: '自家模型', subtitle: 'Gemini', rank: 0 }
  if (/\bclaude\b/.test(lower) || /\bgpt\b/.test(lower)) return { id: 'external', label: '外包模型', subtitle: 'Claude · GPT', rank: 1 }
  return { id: 'pool-' + (index + 1), label: String(name || ('额度组 ' + (index + 1))).slice(0, 40), subtitle: '其他模型', rank: 2 }
}

function parseModels(group) {
  const desc = typeof group?.description === 'string' ? group.description : ''
  const m = /Models within this group\s*[:：]\s*([^\r\n]+)/i.exec(desc)
  if (!m) return []
  return m[1].split(',').map((x) => x.trim()).filter(Boolean).slice(0, 24).map((x) => x.slice(0, 60))
}

/**
 * 把真实的 `agy usage --json` 输出解析成独立额度池。
 * 每个池各自包含短周期（5h）与长周期（weekly）桶；不把多组压成一条曲线。
 * 返回 { pools, rings }；任何必要字段缺失或数值越界都整体返回 null，避免半真半假。
 */
export function extractUsage(obj) {
  if (!obj || typeof obj !== 'object') return null
  if (obj.status !== undefined && obj.status !== 'SUCCESS') return null
  if (obj.command && obj.command.name !== 'usage') return null
  const groups = obj.command?.data?.groups
  if (!Array.isArray(groups) || !groups.length) return null
  const parsed = []
  const usedPoolIds = new Set()
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi]
    if (!group || typeof group !== 'object' || typeof group.name !== 'string' || !group.name.trim()) return null
    if (!Array.isArray(group.buckets) || !group.buckets.length) return null
    const info = poolInfo(group.name.trim(), gi)
    if (usedPoolIds.has(info.id)) return null
    usedPoolIds.add(info.id)
    const buckets = []
    const seen = new Set()
    for (let bi = 0; bi < group.buckets.length; bi++) {
      const b = group.buckets[bi]
      if (!b || typeof b !== 'object' || typeof b.window !== 'string' || !b.window.trim()) return null
      const win = WINDOW_INFO[b.window]
      const key = win ? win.key : b.window.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 14)
      if (!key || seen.has(key)) return null
      seen.add(key)
      if (b.disabled !== undefined && typeof b.disabled !== 'boolean') return null
      const disabled = b.disabled === true
      // 上游在周额度耗尽时会把 5 小时桶标成 disabled，同时保留一个不再适用的历史剩余值。
      // 显式停用的桶只传达“当前暂停”，不把那个数值冒充可用额度。
      if (!disabled && (typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction) || b.remaining_fraction < 0 || b.remaining_fraction > 1)) return null
      let resetsAt = null
      if (!disabled && b.reset_time !== undefined && b.reset_time !== null) {
        if (typeof b.reset_time !== 'string') return null
        const t = Date.parse(b.reset_time)
        if (!Number.isFinite(t)) return null
        resetsAt = t
      }
      const percent = disabled ? null : clampPercent(b.remaining_fraction * 100)
      buckets.push({
        ring: {
          id: info.id + '-' + key, pool: info.id, label: win ? win.label : String(b.name || b.window).replace(/\s*Limit Remaining\s*$/i, '').slice(0, 40),
          kind: win ? win.kind : 'short', disabled, remainingPercent: percent, usedPercent: percent === null ? null : clampPercent(100 - percent),
          resetsAt, expiresAt: null, windowDurationMins: win ? win.mins : null,
        },
        order: win ? win.order : 2 + bi,
      })
    }
    buckets.sort((a, b) => a.order - b.order)
    parsed.push({
      info,
      pool: {
        id: info.id, label: info.label, subtitle: info.subtitle, name: group.name.trim().slice(0, 80),
        models: parseModels(group), rings: buckets.map((x) => x.ring.id),
      },
      rings: buckets.map((x) => x.ring),
    })
  }
  if (!parsed.length) return null
  parsed.sort((a, b) => a.info.rank - b.info.rank)
  return { pools: parsed.map((x) => x.pool), rings: parsed.flatMap((x) => x.rings) }
}

export async function probe(ctx = {}, deps = {}) {
  const now = ctx.now ?? Date.now()
  const runner = typeof deps.run === 'function' ? deps.run : run
  const exists = typeof deps.existsSync === 'function' ? deps.existsSync : (p) => fs.existsSync(p)
  const binary = antigravityBin(ctx.settings)
  try { if (!exists(binary)) return { ok: false, state: 'missing_cli', reason: '找不到 agy.exe，请安装 Antigravity CLI' } } catch { return { ok: false, state: 'missing_cli', reason: '找不到 agy.exe' } }
  const login = await loginStatus(binary, { run: runner })
  if (!login.signedIn) {
    // 超时/进程失败不是“未登录”：保留 error（可重试），避免把暂时性 CLI 故障误报成需要重新授权。
    if (login.outcome === 'error') {
      const why = sanitizeReason(login.reason || login.detail || '登录状态查询失败', 200)
      return { ok: false, state: 'error', retryable: true, reason: why }
    }
    const detail = sanitizeReason(login.detail, 120)
    return { ok: false, state: 'unauthenticated', reason: 'Antigravity 账号未登录' + (detail ? '（' + detail + '）' : '') + '；在终端运行 agy login 完成授权后即可读取订阅额度' }
  }
  let r
  try { r = await runner(binary, ['usage', '--json'], 15000) } catch (e) { return { ok: false, state: 'error', reason: 'agy usage 执行失败：' + sanitizeReason(e?.message ?? e) } }
  const text = clean(r.stdout)
  if (r.error || r.status !== 0) {
    const rawOutput = clean(`${r.stderr ?? ''}\n${text}`)
    // 登录态刚失效时 usage 自己会明确报未登录/无凭证：保持 unauthenticated，引导重新授权而不是报数据异常。
    if (!r.error && explicitLoginAbsent(rawOutput)) {
      const detail = sanitizeReason(lastLineOf(rawOutput), 120)
      return { ok: false, state: 'unauthenticated', reason: 'Antigravity 账号未登录' + (detail ? '（' + detail + '）' : '') + '；在终端运行 agy login 完成授权后即可读取订阅额度' }
    }
    const err = lastLineOf(rawOutput) || String(r.error?.message ?? '')
    return { ok: false, state: 'error', reason: 'agy usage 返回错误：' + sanitizeReason(err || ('exit ' + r.status)) }
  }
  let obj = null
  try { obj = JSON.parse(text) } catch { /* try last JSON line */ }
  if (!obj) {
    const lines = text.split(/\r?\n/).map((x) => x.trim()).filter((x) => x.startsWith('{') && x.endsWith('}'))
    for (let i = lines.length - 1; i >= 0 && !obj; i--) { try { obj = JSON.parse(lines[i]) } catch { /* next */ } }
  }
  if (!obj) return { ok: false, state: 'unsupported', reason: 'Antigravity usage 输出不是 JSON，解析尚未适配' }
  if (obj.status && obj.status !== 'SUCCESS') {
    const statusText = String(obj.status)
    if (/not[_\s-]?(?:logged[_\s-]?in|authenticated)|unauthenticated|login[_\s-]?required|未登录|未认证|未授权/i.test(statusText)) {
      return { ok: false, state: 'unauthenticated', reason: 'Antigravity 账号未登录（' + sanitizeReason(statusText, 60) + '）；在终端运行 agy login 完成授权后即可读取订阅额度' }
    }
    return { ok: false, state: 'error', reason: 'Antigravity usage 返回状态：' + sanitizeReason(obj.status, 60) }
  }
  const parsed = extractUsage(obj)
  if (!parsed) return { ok: false, state: 'unsupported', reason: 'Antigravity usage 输出结构不完整或已变更，暂不展示猜测值' }
  return {
    ok: true,
    data: {
      channel: 'antigravity', sampledAt: now, fetchedAt: now, source: 'live', planType: 'antigravity-account',
      rings: parsed.rings, pools: parsed.pools,
    },
  }
}

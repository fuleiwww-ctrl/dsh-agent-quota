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

export async function loginStatus(binary) {
  try {
    const r = await run(binary, ['login', '--status'], 10000)
    const detail = clean(`${r.stdout ?? ''}\n${r.stderr ?? ''}`).split(/\r?\n/).filter(Boolean).pop() ?? ''
    return { signedIn: r.status === 0 && !r.error, detail: detail || (r.error ? String(r.error.message ?? r.error) : '') }
  } catch (e) {
    return { signedIn: false, detail: String(e?.message ?? e) }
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

export async function probe(ctx = {}) {
  const now = ctx.now ?? Date.now()
  const binary = antigravityBin(ctx.settings)
  try { if (!fs.existsSync(binary)) return { ok: false, state: 'missing_cli', reason: '找不到 agy.exe，请安装 Antigravity CLI' } } catch { return { ok: false, state: 'missing_cli', reason: '找不到 agy.exe' } }
  const login = await loginStatus(binary)
  if (!login.signedIn) {
    const detail = sanitizeReason(login.detail, 120)
    return { ok: false, state: 'unauthenticated', reason: 'Antigravity 账号未登录' + (detail ? '（' + detail + '）' : '') + '；在终端运行 agy login 完成授权后即可读取订阅额度' }
  }
  let r
  try { r = await run(binary, ['usage', '--json'], 15000) } catch (e) { return { ok: false, state: 'error', reason: 'agy usage 执行失败：' + sanitizeReason(e?.message ?? e) } }
  const text = clean(r.stdout)
  if (r.error || r.status !== 0) {
    const err = clean(`${r.stderr ?? ''}\n${text}`).split(/\r?\n/).filter(Boolean).pop() || String(r.error?.message ?? '')
    return { ok: false, state: 'error', reason: 'agy usage 返回错误：' + sanitizeReason(err || ('exit ' + r.status)) }
  }
  let obj = null
  try { obj = JSON.parse(text) } catch { /* try last JSON line */ }
  if (!obj) {
    const lines = text.split(/\r?\n/).map((x) => x.trim()).filter((x) => x.startsWith('{') && x.endsWith('}'))
    for (let i = lines.length - 1; i >= 0 && !obj; i--) { try { obj = JSON.parse(lines[i]) } catch { /* next */ } }
  }
  if (!obj) return { ok: false, state: 'unsupported', reason: 'Antigravity usage 输出不是 JSON，解析尚未适配' }
  if (obj.status && obj.status !== 'SUCCESS') return { ok: false, state: 'error', reason: 'Antigravity usage 返回状态：' + sanitizeReason(obj.status, 60) }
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

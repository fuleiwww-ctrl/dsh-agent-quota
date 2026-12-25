// acp-codex（龙娘订阅，Codex ACP）会话的 token 用量采集。
// DSH 的 acp-codex assistant/message 事件不带 usage；但消息 source.replayState.response.agentSessionId
// 就是 Codex 线程 id，Codex 自己会把每次模型调用的累计 token_count 写进
//   <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*-<agentSessionId>.jsonl
// 本模块只读这些 rollout：用 info.total_token_usage 的相邻差值还原每次请求的用量（已实测等于 last_token_usage 且可跳过重复事件），
// 把 Codex 口径换算成额度账本口径：inputTokens=未命中缓存的输入，cacheReadTokens=缓存命中输入（Codex 的 input_tokens 含 cached_input_tokens）。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { homeDir } from './util.js'
import { resolveCodexHome } from './adapters/codex.js'

const AGENT_ID_RE = /^[0-9a-fA-F-]{16,64}$/
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/
const zeroTotals = () => ({ input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 })
const rolloutCache = new Map()   // `${codexHome}|${agentSessionId}` -> file
const rolloutStreams = new Map() // `${file}|${sessionId}|${provider}` -> { offset, pending, prev }

export function resetCodexUsageCaches() {
  rolloutCache.clear()
  rolloutStreams.clear()
}

/** 从 DSH assistant/message 的 source 里取 acp-codex 的 Codex 线程映射。 */
export function extractAcpCodexThread(source) {
  if (!source || typeof source !== 'object' || source.kind !== 'model') return null
  const provider = typeof source.provider === 'string' ? source.provider : ''
  if (provider !== 'acp-codex') return null
  const resp = source.replayState && source.replayState.response
  if (!resp || typeof resp !== 'object') return null
  if (resp.kind !== 'dsh-acp') return null
  if (resp.profileId && resp.profileId !== 'codex') return null
  const agentSessionId = resp.agentSessionId
  if (typeof agentSessionId !== 'string' || !AGENT_ID_RE.test(agentSessionId)) return null
  const model = typeof source.model === 'string' && source.model.trim() ? source.model.trim() : 'codex'
  return { agentSessionId, provider, model }
}

/** 在 <CODEX_HOME>/sessions 下按线程 id 找 rollout 文件（文件名包含 agentSessionId）。 */
export function findCodexRolloutFile(agentSessionId, { codexHome } = {}) {
  if (typeof agentSessionId !== 'string' || !AGENT_ID_RE.test(agentSessionId)) return null
  const home = codexHome || resolveCodexHome()
  const key = home + '|' + agentSessionId
  const cached = rolloutCache.get(key)
  if (cached) {
    try { if (fs.statSync(cached).isFile()) return cached } catch { /* vanished; rescan */ }
    rolloutCache.delete(key)
  }
  const root = path.join(home, 'sessions')
  const stack = [root]
  let found = null
  while (stack.length && !found) {
    const dir = stack.pop()
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) { stack.push(full); continue }
      if (ent.isFile() && ent.name.endsWith('.jsonl') && ent.name.includes(agentSessionId)) { found = full; break }
    }
  }
  if (found) rolloutCache.set(key, found)
  return found
}

/** 解析单个 token_count 事件为账本口径 delta；纯函数，方便离线测试。 */
export function tokenDeltaFromTotals(total, prev = zeroTotals(), last = null) {
  const t = {
    input: Number(total?.input_tokens) || 0,
    cached: Number(total?.cached_input_tokens) || 0,
    cacheWrite: Number(total?.cache_write_input_tokens) || 0,
    output: Number(total?.output_tokens) || 0,
    reasoning: Number(total?.reasoning_output_tokens) || 0,
  }
  const p = prev || zeroTotals()
  let delta = {
    input: t.input - (Number(p.input) || 0),
    cached: t.cached - (Number(p.cached) || 0),
    cacheWrite: t.cacheWrite - (Number(p.cacheWrite) || 0),
    output: t.output - (Number(p.output) || 0),
    reasoning: t.reasoning - (Number(p.reasoning) || 0),
  }
  // 计数器回退（极少见）时退回用 last_token_usage，避免负数；无 last 则按本次全量处理前先清零。
  if (delta.input < 0 || delta.cached < 0 || delta.cacheWrite < 0 || delta.output < 0 || delta.reasoning < 0) {
    if (last && typeof last === 'object') {
      delta = {
        input: Number(last.input_tokens) || 0,
        cached: Number(last.cached_input_tokens) || 0,
        cacheWrite: Number(last.cache_write_input_tokens) || 0,
        output: Number(last.output_tokens) || 0,
        reasoning: Number(last.reasoning_output_tokens) || 0,
      }
    } else {
      delta = { input: t.input, cached: t.cached, cacheWrite: t.cacheWrite, output: t.output, reasoning: t.reasoning }
    }
  }
  return { total: t, delta }
}

/**
 * 增量读取一个 Codex rollout：只消费新追加的完整行，用累计 total 差值产出每次请求的记录。
 * onRecord({ timestamp, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens })
 * 返回本次新增的记录数。
 */
export function readCodexRolloutUsage({
  agentSessionId, codexHome, provider = 'acp-codex', model = 'codex', sessionId = 'session-unknown', onRecord,
} = {}) {
  if (typeof onRecord !== 'function') return 0
  const file = findCodexRolloutFile(agentSessionId, { codexHome })
  if (!file) return 0
  let size
  try { size = fs.statSync(file).size } catch { return 0 }
  const key = file + '|' + sessionId + '|' + provider
  let st = rolloutStreams.get(key)
  if (!st || st.offset > size) { st = { offset: 0, pending: '', prev: zeroTotals() }; rolloutStreams.set(key, st) }
  if (st.offset === size) return 0
  const len = size - st.offset
  const buf = Buffer.alloc(len)
  let fd
  try {
    fd = fs.openSync(file, 'r')
    fs.readSync(fd, buf, 0, len, st.offset)
  } catch { return 0 } finally { if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } } }
  st.offset = size
  const text = st.pending + buf.toString('utf8')
  const lines = text.split('\n')
  st.pending = lines.pop() || ''
  let added = 0
  for (const raw of lines) {
    if (!raw.includes('token_count')) continue
    let obj
    try { obj = JSON.parse(raw) } catch { continue }
    if (!obj || obj.type !== 'event_msg' || obj.payload?.type !== 'token_count') continue
    const info = obj.payload.info
    if (!info || typeof info !== 'object') continue
    const totalRaw = info.total_token_usage || obj.payload.total_token_usage
    if (!totalRaw || typeof totalRaw !== 'object') continue
    const { total, delta } = tokenDeltaFromTotals(totalRaw, st.prev, info.last_token_usage || obj.payload.last_token_usage)
    st.prev = total
    if (delta.input <= 0 && delta.output <= 0 && delta.cached <= 0 && delta.cacheWrite <= 0) continue
    const cacheRead = Math.max(0, Math.min(delta.cached, delta.input))
    const cacheWrite = Math.max(0, Math.min(delta.cacheWrite, Math.max(0, delta.input - cacheRead)))
    const inputTokens = Math.max(0, delta.input - cacheRead - cacheWrite)
    const outputTokens = Math.max(0, delta.output)
    const ts = Date.parse(obj.timestamp || '')
    const rec = {
      timestamp: Number.isFinite(ts) ? ts : Date.now(),
      inputTokens,
      outputTokens,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      reasoningTokens: Math.max(0, Math.min(delta.reasoning, outputTokens)),
    }
    try { onRecord(rec); added += 1 } catch { /* 单条落账失败不影响后续 */ }
  }
  return added
}

/**
 * 从 DSH 会话文件（zstd 或明文）找出该会话所有 acp-codex 线程（agentSessionId）。
 * 用于插件热重载后首次打开旧会话时补齐历史：不依赖内存里是否见过实时事件。
 */
export async function listAcpCodexThreadsFromSession(sessionId, { sessionsDir, maxBytes = 128 * 1024 * 1024, maxOutputBytes = 128 * 1024 * 1024 } = {}) {
  try {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId) || sessionId.includes('..')) return []
    const root = path.resolve(sessionsDir || path.join(process.env.DSH_HOME || path.join(homeDir(), '.dsh'), 'sessions'))
    let dirs = []
    try { dirs = (await fsp.readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return [] }
    const names = sessionId.startsWith('session-') ? [sessionId] : [sessionId, 'session-' + sessionId]
    const candidates = []
    for (const sub of dirs) {
      if (!sub || sub.includes('/') || sub.includes('\\') || sub === '..') continue
      for (const name of names) {
        const dir = path.resolve(root, sub, name)
        if (!dir.startsWith(root + path.sep)) continue
        for (const file of ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl']) {
          const full = path.resolve(dir, file)
          try {
            const st = await fsp.stat(full)
            if (st.isFile() && st.size > 0 && st.size <= maxBytes) candidates.push({ full, zstd: file.endsWith('.zstd'), mtime: st.mtimeMs })
          } catch { /* not exist */ }
        }
      }
    }
    candidates.sort((a, b) => b.mtime - a.mtime)
    for (const c of candidates) {
      let text
      try {
        const buf = await fsp.readFile(c.full)
        if (c.zstd) {
          if (typeof zlib.zstdDecompressSync !== 'function') continue
          try { text = zlib.zstdDecompressSync(buf, { maxOutputLength: maxOutputBytes }).toString('utf8') } catch { continue }
        } else text = buf.toString('utf8')
      } catch { continue }
      const threads = new Map()
      for (const line of text.split(/\r?\n/)) {
        if (!line || line.indexOf('assistant/message') < 0 || line.indexOf('agentSessionId') < 0) continue
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (!ev || ev.type !== 'assistant/message') continue
        const thread = extractAcpCodexThread(ev?.data?.message?.source)
        if (thread) threads.set(thread.agentSessionId, thread)
      }
      if (threads.size) return [...threads.values()]
    }
  } catch { /* ignore */ }
  return []
}

/**
 * 从 DSH 会话日志（zstd/明文）读该会话最后一次出现的渠道/模型。
 * 用于额度插件热重载后 display-scope 的内存路由表被清空时，给空闲会话兜底恢复底部栏归属渠道。
 * 顺序：从最新行往前找 assistant/message(source) / model/selection / request/header / request/context。
 */
export async function readLatestDshSessionRoute(sessionId, { sessionsDir, maxBytes = 128 * 1024 * 1024, maxOutputBytes = 128 * 1024 * 1024 } = {}) {
  try {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId) || sessionId.includes('..')) return null
    const root = path.resolve(sessionsDir || path.join(process.env.DSH_HOME || path.join(homeDir(), '.dsh'), 'sessions'))
    let dirs = []
    try { dirs = (await fsp.readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name) } catch { return null }
    const names = sessionId.startsWith('session-') ? [sessionId] : [sessionId, 'session-' + sessionId]
    const candidates = []
    for (const sub of dirs) {
      if (!sub || sub.includes('/') || sub.includes('\\') || sub === '..') continue
      for (const name of names) {
        const dir = path.resolve(root, sub, name)
        if (!dir.startsWith(root + path.sep)) continue
        for (const file of ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl']) {
          const full = path.resolve(dir, file)
          try {
            const st = await fsp.stat(full)
            if (st.isFile() && st.size > 0 && st.size <= maxBytes) candidates.push({ full, zstd: file.endsWith('.zstd'), mtime: st.mtimeMs })
          } catch { /* not exist */ }
        }
      }
    }
    candidates.sort((a, b) => b.mtime - a.mtime)
    for (const c of candidates) {
      let text
      try {
        const buf = await fsp.readFile(c.full)
        if (c.zstd) {
          if (typeof zlib.zstdDecompressSync !== 'function') continue
          try { text = zlib.zstdDecompressSync(buf, { maxOutputLength: maxOutputBytes }).toString('utf8') } catch { continue }
        } else text = buf.toString('utf8')
      } catch { continue }
      const lines = text.split(/\r?\n/)
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]
        if (!line || line.indexOf('"provider"') < 0) continue
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        let provider = null
        let model = null
        if (ev.type === 'assistant/message') {
          const src = ev?.data?.message?.source
          if (src && src.kind === 'model') { provider = src.provider; model = src.model }
        } else if (ev.type === 'model/selection') {
          provider = ev?.data?.provider; model = ev?.data?.model
        } else if (ev.type === 'request/header') {
          const cfg = ev?.data?.header?.config
          if (cfg && typeof cfg === 'object') { provider = cfg.provider; model = cfg.model }
        } else if (ev.type === 'request/context') {
          provider = ev?.data?.provider; model = ev?.data?.model
        }
        if (typeof provider !== 'string' || !provider.trim()) continue
        return { provider: provider.trim(), model: typeof model === 'string' && model.trim() ? model.trim() : null }
      }
    }
  } catch { /* ignore */ }
  return null
}

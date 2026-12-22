// 旧账本（dsh-token-monitor usage.jsonl，约 150 MB / 11 万条）安全迁移：流式只读、幂等、可增量、可回滚。
//
// - 源文件只读：绝不打开写句柄；按字节偏移断点续传，源被截断/替换时自动全量重建。
// - 去重：与新插件自有账本（live usage.jsonl）按 (sessionId, sourceEventSeq) 对齐，重叠事件只保留 live 一份，不双算。
// - 产物全部落在新插件数据目录 legacy/ 下：ledger.bin（列式二进制）、manifest.json（来源指纹/计数/会话索引）。
//   回滚 = 删除该目录并重载插件；源文件与旧插件数据不受影响。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { createLegacyStore, legacyStorePush, legacyStoreGet, loadLegacyStore, saveLegacyStore, readLegacyManifest, writeLegacyManifest } from './legacyStore.js'
import { rulesFromLegacyState } from './billingRules.js'

export const LEGACY_IMPORT_VERSION = 1
const HEAD_BYTES = 65536

export function dedupeKeyOf(rec) {
  if (Number.isSafeInteger(rec?.sourceEventSeq) && rec.sourceEventSeq >= 0) return `${rec.sessionId}:${rec.sourceEventSeq}`
  return `${rec.sessionId}:${rec.timestamp}:${rec.provider}:${rec.model}:${rec.inputTokens}:${rec.outputTokens}:${rec.cacheReadTokens ?? 0}`
}

export function normalizeSessionId(id) {
  const value = String(id ?? '')
  return value.startsWith('session-') ? value.slice('session-'.length) : value
}

function fingerprint(st, sourcePath) {
  return crypto.createHash('sha256').update(`${sourcePath}|${st.size}|${Math.floor(st.mtimeMs)}|${st.ino ?? ''}`).digest('hex')
}

function sha256Head(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(HEAD_BYTES)
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0)
    return crypto.createHash('sha256').update(buf.subarray(0, n)).digest('hex')
  } finally { fs.closeSync(fd) }
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', resolve)
    stream.on('error', reject)
  })
  return hash.digest('hex')
}

/** 读取旧插件 request-details.jsonl 中的会话元数据（最新一条为准）：标题/项目目录/是否子会话；只读、容错。 */
export async function readLegacySessionMeta(file, { maxBytes = 256 * 1024 * 1024 } = {}) {
  const sessions = new Map()
  if (!file) return sessions
  let st
  try { st = fs.statSync(file) } catch { return sessions }
  if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return sessions
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      if (!line || line.length > 4096 || line[0] !== '{' || !line.includes('"kind":"session"')) continue
      let obj
      try { obj = JSON.parse(line) } catch { continue }
      const v = obj && obj.kind === 'session' && obj.value
      const id = typeof v?.id === 'string' ? v.id : null
      if (!id) continue
      sessions.set(id, {
        title: typeof v.title === 'string' ? v.title.slice(0, 300) : null,
        project: typeof v.project === 'string' ? v.project.slice(0, 1024) : null,
        child: v.child === true,
      })
    }
  } catch { /* 读取失败只影响标题展示 */ }
  return sessions
}

/**
 * 执行迁移。
 * @param {object} opts
 * @param {string} opts.sourcePath 旧 usage.jsonl 路径
 * @param {string} opts.dataDir 新插件数据目录
 * @param {Set<string>} [opts.liveKeys] live 账本去重键集合
 * @param {string} [opts.statePath] 旧 state.json（迁移计费规则）
 * @param {(rules:object, meta:object) => object} [opts.importRules] 规则入库回调
 * @param {string} [opts.sessionMetaPath] 旧 request-details.jsonl（会话标题）
 * @param {(msg:string) => void} [opts.log]
 * @param {number} [opts.maxBytes] 单次最多处理的字节数（默认 2 GB，防失控）
 */
export async function migrateLegacyLedger(opts) {
  const { sourcePath, dataDir, liveKeys = new Set(), statePath = null, importRules = null, sessionMetaPath = null, log = null, maxBytes = 2 * 1024 * 1024 * 1024 } = opts
  if (!sourcePath || !dataDir) return { ok: false, error: 'missing_arguments' }
  const t0 = Date.now()
  let st
  try { st = fs.statSync(sourcePath) } catch (e) { return { ok: false, error: 'source_unreachable', detail: e?.code || 'stat_failed' } }
  if (!st.isFile() || st.size <= 0) return { ok: false, error: 'source_empty' }
  if (st.size > maxBytes) return { ok: false, error: 'source_too_large', detail: String(st.size) }
  const fp = fingerprint(st, sourcePath)
  const head = sha256Head(sourcePath)
  const prev = readLegacyManifest(dataDir)

  // 幂等：来源未变（路径/大小/mtime/头 64KB 哈希全同）→ 直接返回 up-to-date。
  if (prev && prev.version === LEGACY_IMPORT_VERSION && prev.status === 'complete' && prev.source?.fingerprint === fp && prev.source?.headSha256 === head) {
    return { ok: true, status: 'up-to-date', manifest: prev, elapsedMs: Date.now() - t0 }
  }

  // 增量：同一来源（头哈希相同）、未截断、上次在行边界结束 → 从断点继续；否则全量重建。
  let resumeFrom = 0
  let incremental = false
  let store
  if (prev && prev.version === LEGACY_IMPORT_VERSION && prev.status === 'complete' && prev.source?.path === sourcePath
    && prev.source?.headSha256 === head && Number.isSafeInteger(prev.source.bytesProcessed) && prev.source.bytesProcessed > 0
    && prev.source.bytesProcessed <= st.size) {
    try {
      const loaded = loadLegacyStore(dataDir)
      if (!loaded || loaded.count !== prev.store?.count) throw new Error('store_mismatch')
      store = createLegacyStore({ sessionIds: loaded.sessionIds, providers: loaded.providers, models: loaded.models, currencies: loaded.currencies })
      for (let i = 0; i < loaded.count; i++) legacyStorePush(store, legacyStoreGet(loaded, i))
      resumeFrom = prev.source.bytesProcessed
      incremental = true
    } catch {
      incremental = false; resumeFrom = 0; store = null
    }
  }
  if (!store) store = createLegacyStore()
  store.meta = {
    ...(store.meta || {}),
    source: { path: sourcePath, fingerprint: fp, headSha256: head, size: st.size, mtimeMs: st.mtimeMs },
  }

  const stats = {
    bytesProcessed: resumeFrom,
    linesProcessed: incremental ? Number(prev.source.linesProcessed) || 0 : 0,
    malformedLines: incremental ? Number(prev.source.malformedLines) || 0 : 0,
    droppedDuplicates: incremental ? Number(prev.source.droppedDuplicates) || 0 : 0,
    newLines: 0, newDropped: 0, newMalformed: 0,
    firstTs: incremental ? prev.source.firstTimestamp ?? null : null,
    lastTs: incremental ? prev.source.lastTimestamp ?? null : null,
  }

  // 手动按字节切分行，精确记录断点（兼容 LF / CRLF、多字节 UTF-8）。
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(sourcePath, { start: resumeFrom })
    let carry = Buffer.alloc(0)
    stream.on('data', (chunk) => {
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk
      let idx
      while ((idx = carry.indexOf(0x0a)) >= 0) {
        let lineBuf = carry.subarray(0, idx)
        const consumedBytes = idx + 1
        if (lineBuf.length && lineBuf[lineBuf.length - 1] === 0x0d) lineBuf = lineBuf.subarray(0, lineBuf.length - 1)
        carry = carry.subarray(consumedBytes)
        stats.bytesProcessed += consumedBytes
        stats.linesProcessed += 1
        consumeLine(lineBuf.toString('utf8'))
      }
      // 单行超过 4 MB 视为损坏（旧记录最长约 2 KB）；跳过到下一个换行。
      if (carry.length > 4 * 1024 * 1024) {
        stats.malformedLines += 1; stats.newMalformed += 1
        carry = carry.subarray(carry.lastIndexOf(0x0a) + 1)
      }
    })
    stream.on('end', () => { carry = Buffer.alloc(0); resolve() })
    stream.on('error', reject)
  })

  function consumeLine(line) {
    if (!line.trim()) return
    let obj
    try { obj = JSON.parse(line) } catch { stats.malformedLines += 1; stats.newMalformed += 1; return }
    if (!obj || typeof obj !== 'object') { stats.malformedLines += 1; stats.newMalformed += 1; return }
    if (liveKeys.size && liveKeys.has(dedupeKeyOf(obj))) { stats.droppedDuplicates += 1; stats.newDropped += 1; return }
    if (!legacyStorePush(store, obj)) { stats.malformedLines += 1; stats.newMalformed += 1; return }
    stats.newLines += 1
    const ts = Number(obj.timestamp)
    if (Number.isSafeInteger(ts)) {
      if (stats.firstTs === null || ts < stats.firstTs) stats.firstTs = ts
      if (stats.lastTs === null || ts > stats.lastTs) stats.lastTs = ts
    }
  }

  // 会话索引（供徽标/会话表直接读取，不必扫全表）。
  const sessions = buildSessionIndex(store)
  // 会话标题（可选）。
  let sessionTitles = {}
  if (sessionMetaPath) {
    try {
      const meta = await readLegacySessionMeta(sessionMetaPath)
      for (const [id, v] of meta) sessionTitles[id] = v
    } catch { /* ignore */ }
  }

  const saved = saveLegacyStore(dataDir, store)
  const sha256 = incremental ? (prev.source.sha256 ?? null) : await sha256File(sourcePath).catch(() => null)
  const manifest = {
    version: LEGACY_IMPORT_VERSION,
    status: 'complete',
    importedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
    mode: incremental ? 'incremental' : 'full',
    source: {
      path: sourcePath, fingerprint: fp, headSha256: head, size: st.size, mtimeMs: st.mtimeMs, sha256,
      bytesProcessed: stats.bytesProcessed, linesProcessed: stats.linesProcessed, malformedLines: stats.malformedLines,
      droppedDuplicates: stats.droppedDuplicates, firstTimestamp: stats.firstTs, lastTimestamp: stats.lastTs,
    },
    store: { file: path.relative(dataDir, saved.file), bytes: saved.bytes, count: store.count },
    thisRun: { newLines: stats.newLines, droppedDuplicates: stats.newDropped, malformedLines: stats.newMalformed },
    sessions,
    sessionTitles,
    rules: null,
  }
  // 规则迁移：只在首次（billing.json 尚未标记来源）执行，由回调决定是否落库。
  if (statePath && typeof importRules === 'function') {
    try {
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
      const { rules, imported, rejected } = rulesFromLegacyState(state)
      if (rules) {
        const res = importRules(rules, { from: statePath, revision: state.revision ?? null, imported, rejected })
        manifest.rules = { from: statePath, revision: state.revision ?? null, imported, rejected, applied: res?.applied === true, skippedReason: res?.skippedReason || null }
      }
    } catch (e) {
      manifest.rules = { from: statePath, error: e?.code || 'read_failed' }
    }
  }
  writeLegacyManifest(dataDir, manifest)
  log?.(`dsh-agent-quota: 旧账本迁移完成（${manifest.mode}）：新增 ${stats.newLines} 条，去重 ${stats.newDropped}，损坏 ${stats.newMalformed}，耗时 ${manifest.elapsedMs} ms`)
  return { ok: true, status: incremental ? 'incremental' : 'full', manifest, elapsedMs: manifest.elapsedMs }
}

/** 为列式存储建立按会话聚合的索引（徽标用）。 */
export function buildSessionIndex(store) {
  const map = new Map()
  const c = store.cols
  for (let i = 0; i < store.count; i++) {
    const sid = store.sessionIds[c.sessionId[i]]
    let s = map.get(sid)
    if (!s) { s = emptySessionSummary(sid); map.set(sid, s) }
    accumulate(s, legacyGetLite(store, i))
  }
  return [...map.values()].map(finalizeSessionSummary).sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0))
}

function legacyGetLite(store, i) {
  const c = store.cols
  const flags = c.flags[i]
  return {
    timestamp: c.timestamp[i], provider: store.providers[c.provider[i]], model: store.models[c.model[i]],
    inputTokens: c.inputTokens[i], outputTokens: c.outputTokens[i], cacheReadTokens: c.cacheReadTokens[i], cacheWriteTokens: c.cacheWriteTokens[i], reasoningTokens: c.reasoningTokens[i],
    cost: c.cost[i], costInput: c.costInput[i], costCache: c.costCache[i], costOutput: c.costOutput[i],
    peak: (flags & 1) !== 0, billingStatus: (flags & 2) ? 'priced' : (flags & 4) ? 'disabled' : 'unpriced',
    currency: store.currencies[c.currency[i]] || 'CNY', origin: 'legacy',
  }
}

export function emptySessionSummary(sessionId) {
  return {
    sessionId, id: sessionId, normalizedId: normalizeSessionId(sessionId),
    status: 'priced', calls: 0, priced: 0, unpriced: 0, disabled: 0,
    cost: 0, currency: 'CNY', costByCurrency: {}, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0,
    costInput: 0, costCache: 0, costOutput: 0, peakCalls: 0,
    firstActivity: null, lastActivity: null, providers: {}, models: {}, origins: {},
  }
}

export function accumulate(s, r) {
  const ts = Number(r.timestamp)
  s.calls += 1
  s.inputTokens += r.inputTokens; s.outputTokens += r.outputTokens; s.cacheReadTokens += r.cacheReadTokens; s.cacheWriteTokens += r.cacheWriteTokens; s.reasoningTokens += r.reasoningTokens
  s.costInput += r.costInput || 0; s.costCache += r.costCache || 0; s.costOutput += r.costOutput || 0
  if (r.peak) s.peakCalls += 1
  const status = r.billingStatus === 'priced' ? 'priced' : r.billingStatus === 'disabled' ? 'disabled' : 'unpriced'
  if (status === 'priced') {
    s.priced += 1
    const cur = typeof r.currency === 'string' && r.currency ? r.currency : 'CNY'
    s.costByCurrency[cur] = (s.costByCurrency[cur] || 0) + r.cost
  } else if (status === 'disabled') s.disabled += 1
  else s.unpriced += 1
  s.providers[r.provider] = (s.providers[r.provider] || 0) + 1
  const pm = `${r.provider}/${r.model}`
  s.models[pm] = (s.models[pm] || 0) + 1
  if (r.origin) s.origins[r.origin] = (s.origins[r.origin] || 0) + 1
  if (Number.isFinite(ts)) {
    if (s.firstActivity === null || ts < s.firstActivity) s.firstActivity = ts
    if (s.lastActivity === null || ts > s.lastActivity) s.lastActivity = ts
  }
}

export function round6(v) { return Math.round(v * 1e6) / 1e6 }

/** 把 costByCurrency 收敛成展示字段：单一币种 → cost/currency；多币种 → cost=null + mixedCurrency。 */
export function finalizeSessionSummary(s) {
  const entries = Object.entries(s.costByCurrency)
  const positive = entries.filter(([, v]) => v > 0)
  const out = {
    ...s, costByCurrency: Object.fromEntries(entries.map(([k, v]) => [k, round6(v)])),
    cost: 0, currency: 'CNY', mixedCurrency: false,
    costInput: round6(s.costInput), costCache: round6(s.costCache), costOutput: round6(s.costOutput),
    totalTokens: s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens,
    providers: Object.keys(s.providers).sort(), models: Object.keys(s.models).sort(), origins: Object.keys(s.origins).sort(),
  }
  if (positive.length === 1) { out.cost = round6(positive[0][1]); out.currency = positive[0][0] }
  else if (positive.length > 1) { out.mixedCurrency = true; out.cost = null }
  else if (entries.length === 1) out.currency = entries[0][0]
  if (out.priced === 0 && out.unpriced > 0) out.status = 'unpriced'
  if (out.priced === 0 && out.disabled > 0) out.status = 'disabled'
  return out
}

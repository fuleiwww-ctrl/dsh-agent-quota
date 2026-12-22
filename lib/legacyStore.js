// 旧账本（dsh-token-monitor usage.jsonl）迁移后的列式二进制存储：只追加、幂等、可整目录删除回滚。
//
// 文件布局（小端）：
//   [8 字节魔数 "AQLCOST1"][4 字节 header 字节数][header JSON（UTF-8，补齐到 8 字节对齐）][列块…]
// 列块顺序固定，每列起始 8 字节对齐：
//   f64 ×7：timestamp, cost, costInput, costCache, costOutput, costCacheRead, costCacheWrite
//   u32 ×11：inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, sessionId, provider, model, sourceEventSeq, turn, step
//   u8 ×2：flags(bit0 peak, bit1 priced, bit2 disabled, bit3 imported), currency
// 字典（sessionId/provider/model/currency 字符串表）放在 header。11.6 万条约 12 MB，整载约 20–40 ms。
import fs from 'node:fs'
import path from 'node:path'

export const STORE_MAGIC = 'AQLCOST1'
const F64_COLUMNS = Object.freeze(['timestamp', 'cost', 'costInput', 'costCache', 'costOutput', 'costCacheRead', 'costCacheWrite'])
const U32_COLUMNS = Object.freeze(['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'sessionId', 'provider', 'model', 'sourceEventSeq', 'turn', 'step'])
const U8_COLUMNS = Object.freeze(['flags', 'currency'])
export const FLAG_PEAK = 1
export const FLAG_PRICED = 2
export const FLAG_DISABLED = 4
export const FLAG_IMPORTED = 8
const FLAG_UNKNOWN_SEQ = 0xffffffff
const DEFAULT_CURRENCIES = Object.freeze(['CNY', 'USD'])

function align8(n) { return (n + 7) & ~7 }

export function legacyStorePath(dataDir) { return path.join(dataDir, 'legacy', 'ledger.bin') }
export function legacyManifestPath(dataDir) { return path.join(dataDir, 'legacy', 'manifest.json') }

/** 构造一个空的列式存储（内存）。 */
export function createLegacyStore({ sessionIds = [], providers = [], models = [], currencies = [...DEFAULT_CURRENCIES] } = {}) {
  const cols = {}
  for (const c of F64_COLUMNS) cols[c] = []
  for (const c of U32_COLUMNS) cols[c] = []
  for (const c of U8_COLUMNS) cols[c] = []
  return {
    sessionIds: [...sessionIds], providers: [...providers], models: [...models], currencies: [...currencies],
    cols, count: 0,
    meta: { source: null, importedAt: null, sourceLines: 0, droppedDuplicates: 0, malformedLines: 0, skipped: 0 },
  }
}

function intern(list, value) {
  const i = list.indexOf(value)
  if (i >= 0) return i
  list.push(value)
  return list.length - 1
}

/** 向内存存储追加一条记录；非法记录返回 false。sourceEventSeq 缺失时写哨兵。 */
export function legacyStorePush(store, rec) {
  if (!rec || typeof rec !== 'object') return false
  const ts = Number(rec.timestamp)
  if (!Number.isSafeInteger(ts) || ts < 0) return false
  const sid = typeof rec.sessionId === 'string' && rec.sessionId ? rec.sessionId : null
  const provider = typeof rec.provider === 'string' && rec.provider ? rec.provider : null
  const model = typeof rec.model === 'string' && rec.model ? rec.model : null
  if (!sid || !provider || !model) return false
  const tokens = [rec.inputTokens, rec.outputTokens, rec.cacheReadTokens ?? 0, rec.cacheWriteTokens ?? 0, rec.reasoningTokens ?? 0].map(Number)
  if (!tokens.every((v) => Number.isSafeInteger(v) && v >= 0)) return false
  const costs = [rec.cost, rec.costInput, rec.costCache, rec.costOutput, rec.costCacheRead, rec.costCacheWrite].map((v) => Number(v ?? 0))
  if (!costs.every((v) => Number.isFinite(v) && v >= 0)) return false
  const status = rec.billingStatus === 'priced' ? 'priced' : rec.billingStatus === 'disabled' ? 'disabled' : 'unpriced'
  let flags = FLAG_IMPORTED
  if (rec.peak === true) flags |= FLAG_PEAK
  if (status === 'priced') flags |= FLAG_PRICED
  if (status === 'disabled') flags |= FLAG_DISABLED
  const currency = typeof rec.currency === 'string' && /^[A-Z]{3}$/.test(rec.currency) ? rec.currency : 'CNY'
  const c = store.cols
  c.timestamp.push(ts)
  c.cost.push(costs[0]); c.costInput.push(costs[1]); c.costCache.push(costs[2]); c.costOutput.push(costs[3]); c.costCacheRead.push(costs[4]); c.costCacheWrite.push(costs[5])
  c.inputTokens.push(tokens[0]); c.outputTokens.push(tokens[1]); c.cacheReadTokens.push(tokens[2]); c.cacheWriteTokens.push(tokens[3]); c.reasoningTokens.push(tokens[4])
  c.sessionId.push(intern(store.sessionIds, sid))
  c.provider.push(intern(store.providers, provider))
  c.model.push(intern(store.models, model))
  c.sourceEventSeq.push(Number.isSafeInteger(rec.sourceEventSeq) && rec.sourceEventSeq >= 0 ? rec.sourceEventSeq : FLAG_UNKNOWN_SEQ)
  c.turn.push(Number.isSafeInteger(rec.turn) && rec.turn >= 0 ? Math.min(rec.turn, 0xfffffffe) : 0)
  c.step.push(Number.isSafeInteger(rec.step) && rec.step >= 0 ? Math.min(rec.step, 0xfffffffe) : 0)
  c.flags.push(flags)
  c.currency.push(intern(store.currencies, currency))
  store.count += 1
  return true
}

export function legacyStoreGet(store, i) {
  if (!(i >= 0) || i >= store.count) return null
  const c = store.cols
  const flags = c.flags[i]
  return {
    sessionId: store.sessionIds[c.sessionId[i]],
    timestamp: c.timestamp[i],
    provider: store.providers[c.provider[i]],
    model: store.models[c.model[i]],
    inputTokens: c.inputTokens[i], outputTokens: c.outputTokens[i], cacheReadTokens: c.cacheReadTokens[i], cacheWriteTokens: c.cacheWriteTokens[i], reasoningTokens: c.reasoningTokens[i],
    cost: c.cost[i], costInput: c.costInput[i], costCache: c.costCache[i], costCacheRead: c.costCacheRead[i], costCacheWrite: c.costCacheWrite[i], costOutput: c.costOutput[i],
    peak: (flags & FLAG_PEAK) !== 0,
    billingStatus: (flags & FLAG_PRICED) ? 'priced' : (flags & FLAG_DISABLED) ? 'disabled' : 'unpriced',
    currency: store.currencies[c.currency[i]] || 'CNY',
    origin: 'legacy',
    ...(c.sourceEventSeq[i] !== FLAG_UNKNOWN_SEQ ? { sourceEventSeq: c.sourceEventSeq[i] } : {}),
    ...(c.turn[i] ? { turn: c.turn[i] } : {}),
    ...(c.step[i] ? { step: c.step[i] } : {}),
  }
}

/** 序列化为 Buffer（header + 列块）。 */
export function serializeLegacyStore(store) {
  const n = store.count
  const header = {
    magic: STORE_MAGIC, format: 1, count: n, writtenAt: new Date().toISOString(),
    sessionIds: store.sessionIds, providers: store.providers, models: store.models, currencies: store.currencies,
    meta: store.meta || null,
    columns: {},
  }
  let offset = 0
  const plan = []
  for (const name of F64_COLUMNS) { plan.push({ name, type: 'f64', offset }); offset += align8(n * 8) }
  for (const name of U32_COLUMNS) { plan.push({ name, type: 'u32', offset }); offset += align8(n * 4) }
  for (const name of U8_COLUMNS) { plan.push({ name, type: 'u8', offset }); offset += align8(n) }
  for (const p of plan) header.columns[p.name] = { type: p.type, offset: p.offset }
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8')
  const headerPadded = align8(8 + 4 + headerBuf.length) - 8 - 4
  const total = 8 + 4 + headerPadded + offset
  const out = Buffer.alloc(total, 0)
  out.write(STORE_MAGIC, 0, 'ascii')
  out.writeUInt32LE(headerPadded, 8)
  headerBuf.copy(out, 12)
  const base = 12 + headerPadded
  for (const p of plan) {
    const arr = store.cols[p.name]
    if (p.type === 'f64') { const v = new Float64Array(arr.length); for (let i = 0; i < arr.length; i++) v[i] = arr[i]; Buffer.from(v.buffer, v.byteOffset, v.byteLength).copy(out, base + p.offset) }
    else if (p.type === 'u32') { const v = new Uint32Array(arr.length); for (let i = 0; i < arr.length; i++) v[i] = arr[i]; Buffer.from(v.buffer, v.byteOffset, v.byteLength).copy(out, base + p.offset) }
    else { const v = new Uint8Array(arr.length); for (let i = 0; i < arr.length; i++) v[i] = arr[i]; Buffer.from(v.buffer, v.byteOffset, v.byteLength).copy(out, base + p.offset) }
  }
  return out
}

/** 从 Buffer 读出列块为 typed array 视图（零拷贝）。 */
export function parseLegacyStore(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.toString('ascii', 0, 8) !== STORE_MAGIC) throw new Error('bad_legacy_store')
  const headerLen = buf.readUInt32LE(8)
  if (12 + headerLen > buf.length) throw new Error('bad_legacy_store_header')
  const header = JSON.parse(buf.toString('utf8', 12, 12 + headerLen).replace(/\0+$/, ''))
  if (!header || header.format !== 1 || !Number.isSafeInteger(header.count) || header.count < 0) throw new Error('bad_legacy_store_header')
  const n = header.count
  const base = 12 + headerLen
  const cols = {}
  for (const [name, spec] of Object.entries(header.columns || {})) {
    const start = base + spec.offset
    if (spec.type === 'f64') cols[name] = new Float64Array(buf.buffer, buf.byteOffset + start, n)
    else if (spec.type === 'u32') cols[name] = new Uint32Array(buf.buffer, buf.byteOffset + start, n)
    else cols[name] = new Uint8Array(buf.buffer, buf.byteOffset + start, n)
  }
  for (const name of [...F64_COLUMNS, ...U32_COLUMNS, ...U8_COLUMNS]) if (!cols[name]) throw new Error('bad_legacy_store_columns')
  return {
    sessionIds: header.sessionIds || [], providers: header.providers || [], models: header.models || [], currencies: header.currencies || [...DEFAULT_CURRENCIES],
    cols, count: n, meta: header.meta || null, writtenAt: header.writtenAt || null,
  }
}

export function loadLegacyStore(dataDir) {
  const file = legacyStorePath(dataDir)
  let buf
  try { buf = fs.readFileSync(file) } catch (e) { if (e && e.code === 'ENOENT') return null; throw e }
  if (!buf || buf.length < 12) return null
  const store = parseLegacyStore(buf)
  store.file = file
  return store
}

export function saveLegacyStore(dataDir, store) {
  const file = legacyStorePath(dataDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  const buf = serializeLegacyStore(store)
  fs.writeFileSync(tmp, buf)
  // 保留上一版作为回滚点（最多一个）。
  try { if (fs.existsSync(file)) fs.copyFileSync(file, file + '.prev') } catch { /* ignore */ }
  fs.renameSync(tmp, file)
  return { file, bytes: buf.length }
}

export function readLegacyManifest(dataDir) {
  try { return JSON.parse(fs.readFileSync(legacyManifestPath(dataDir), 'utf8')) } catch { return null }
}

export function writeLegacyManifest(dataDir, manifest) {
  const file = legacyManifestPath(dataDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  return file
}

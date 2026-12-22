// 旧账本历史迁移的运行时读取：迁移存储只读，按文件变化缓存会话索引，并与新账本实时会话合并。
import fs from 'node:fs'
import { loadLegacyStore, legacyStorePath, readLegacyManifest } from './legacyStore.js'
import { buildSessionIndex } from './legacyImport.js'

function round6(v) { return Math.round(v * 1e6) / 1e6 }
function normalizeId(id) {
  const s = String(id ?? '').trim()
  return s.startsWith('session-') ? s.slice('session-'.length) : s
}

/** 合并新旧会话汇总：迁移阶段已剔除与新账本重叠的事件，这里按归一化会话号相加。多币种不混加。 */
export function mergeSessionSummaries(liveSessions = [], legacySessions = []) {
  const groups = new Map()
  const add = (summary) => {
    if (!summary || typeof summary !== 'object') return
    const id = normalizeId(summary.id || summary.sessionId)
    if (!id) return
    let g = groups.get(id)
    if (!g) {
      g = {
        id, sessionId: id, sums: new Map(), pricedCalls: 0, unpricedCalls: 0, calls: 0,
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
        lastActivity: 0, providers: new Set(), models: new Set(), origins: new Set(),
      }
      groups.set(id, g)
    }
    const entries = summary.costByCurrency && typeof summary.costByCurrency === 'object'
      ? Object.entries(summary.costByCurrency)
      : (summary.cost !== null && summary.cost !== undefined && Number(summary.cost) > 0 ? [[summary.currency || 'CNY', Number(summary.cost)]] : [])
    for (const [cur, value] of entries) {
      const n = Number(value)
      if (!/^[A-Z]{3}$/.test(cur) || !Number.isFinite(n) || n < 0) continue
      g.sums.set(cur, (g.sums.get(cur) || 0) + n)
    }
    const pricedCalls = Number(summary.pricedCalls ?? summary.priced ?? 0) || 0
    const unpricedCalls = Number(summary.unpricedCalls ?? summary.unpriced ?? 0) || 0
    g.pricedCalls += pricedCalls
    g.unpricedCalls += unpricedCalls
    g.calls += Number(summary.calls ?? (pricedCalls + unpricedCalls)) || 0
    g.inputTokens += Number(summary.inputTokens) || 0
    g.outputTokens += Number(summary.outputTokens) || 0
    g.cacheReadTokens += Number(summary.cacheReadTokens) || 0
    g.cacheWriteTokens += Number(summary.cacheWriteTokens) || 0
    const total = Number(summary.totalTokens)
    g.totalTokens += Number.isFinite(total) && total > 0
      ? total
      : (Number(summary.inputTokens) || 0) + (Number(summary.outputTokens) || 0) + (Number(summary.cacheReadTokens) || 0) + (Number(summary.cacheWriteTokens) || 0)
    g.lastActivity = Math.max(g.lastActivity, Number(summary.lastActivity) || 0)
    for (const [key, target] of [['providers', g.providers], ['models', g.models], ['origins', g.origins]]) {
      const raw = summary[key]
      const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.keys(raw) : [])
      for (const item of list) target.add(String(item))
    }
  }
  for (const s of Array.isArray(legacySessions) ? legacySessions : []) add(s)
  for (const s of Array.isArray(liveSessions) ? liveSessions : []) add(s)
  return [...groups.values()].map((g) => {
    const currencies = [...g.sums.keys()]
    const positive = currencies.filter((c) => g.sums.get(c) > 0)
    const mixedCurrency = positive.length > 1
    const currency = mixedCurrency ? null : (positive[0] || (currencies.length === 1 ? currencies[0] : 'CNY'))
    const cost = mixedCurrency ? null : round6(positive.length === 1 ? g.sums.get(positive[0]) : 0)
    const costByCurrency = Object.fromEntries(currencies.map((cur) => [cur, round6(g.sums.get(cur))]))
    return {
      id: g.id, sessionId: g.id, cost, currency, mixedCurrency, costByCurrency,
      pricedCalls: g.pricedCalls, unpricedCalls: g.unpricedCalls, calls: g.calls,
      totalTokens: g.totalTokens, inputTokens: g.inputTokens, outputTokens: g.outputTokens,
      cacheReadTokens: g.cacheReadTokens, cacheWriteTokens: g.cacheWriteTokens,
      lastActivity: g.lastActivity,
      providers: [...g.providers].sort(), models: [...g.models].sort(), origins: [...g.origins].sort(),
    }
  }).sort((a, b) => b.lastActivity - a.lastActivity || a.id.localeCompare(b.id))
}

/** 按迁移存储文件变化自动失效的只读缓存；文件不存在时返回空历史，不影响新账本实时功能。 */
export function createLegacyHistoryReader(dataDir) {
  let cached = null
  return {
    getSessions() {
      const file = legacyStorePath(dataDir)
      let st
      try { st = fs.statSync(file) } catch { cached = null; return [] }
      const manifest = readLegacyManifest(dataDir)
      const key = `${st.mtimeMs}:${st.size}:${manifest?.importedAt || ''}`
      if (cached && cached.key === key) return cached.sessions
      try {
        const store = loadLegacyStore(dataDir)
        if (!store) { cached = null; return [] }
        const sessions = buildSessionIndex(store)
        cached = { key, sessions, manifest, count: store.count }
        return sessions
      } catch {
        cached = null
        return []
      }
    },
    getStatus() {
      const sessions = this.getSessions()
      if (!cached) return { available: false, sessions: 0, records: 0 }
      return {
        available: true,
        sessions: sessions.length,
        records: cached.count,
        importedAt: cached.manifest?.importedAt || cached.manifest?.source?.importedAt || null,
        source: cached.manifest?.source?.path || null,
      }
    },
  }
}

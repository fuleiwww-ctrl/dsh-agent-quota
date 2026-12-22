// 费用与用量统一查询层：自有 live 账本（usage.jsonl）+ 旧账本迁移存储（legacy/ledger.bin）+ 计费规则（billing.json）。
// 只做只读查询与聚合；写入 live 记录仍由 createUsageLedger 负责，规则写入由 createBillingRulesStore 负责。
import fs from 'node:fs'
import path from 'node:path'
import { readJsonFile, writeJsonAtomic } from './util.js'
import {
  defaultBillingRules, normalizeBillingRules, publicBillingRules, upsertBillingRule, removeBillingRule, setBillingEnabled,
} from './billingRules.js'
import { loadLegacyStore, legacyStoreGet, legacyManifestPath } from './legacyStore.js'
import {
  emptySessionSummary, accumulate, finalizeSessionSummary, normalizeSessionId, round6, dedupeKeyOf,
} from './legacyImport.js'
import { VALID_USAGE_RANGES, beijingDateString, shiftDate, sameProviderFamily, summarizeUsageRecords } from './deepseekBilling.js'

export const COST_BREAKDOWN_KEYS = Object.freeze(['provider', 'model', 'session', 'day', 'currency', 'origin'])
export const VALID_COST_RANGES = Object.freeze([...VALID_USAGE_RANGES])

// ---------- 规则存储 ----------

export function billingRulesPath(dataDir) { return path.join(dataDir, 'billing.json') }

/** 规则存储：内置默认 ⊕ 用户覆盖（billing.json），带修订号与原子写入。 */
export function createBillingRulesStore({ dataDir, logger = null, now = () => Date.now() } = {}) {
  const filePath = dataDir ? billingRulesPath(dataDir) : null
  const persisted = filePath ? readJsonFile(filePath, null) : null
  let state = normalizePersisted(persisted)

  function normalizePersisted(raw) {
    const base = defaultBillingRules()
    if (!raw || typeof raw !== 'object') {
      return { revision: 0, user: { version: base.version, providers: [] }, legacyImportedFrom: null, updatedAt: null }
    }
    const user = raw.user && typeof raw.user === 'object' ? raw.user : { version: base.version, providers: [] }
    return {
      revision: Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
      user: { version: Number.isSafeInteger(user.version) ? user.version : base.version, providers: Array.isArray(user.providers) ? user.providers : [] },
      legacyImportedFrom: typeof raw.legacyImportedFrom === 'string' ? raw.legacyImportedFrom.slice(0, 1024) : null,
      updatedAt: raw.updatedAt ?? null,
    }
  }

  function save() {
    state.revision += 1
    state.updatedAt = new Date(now()).toISOString()
    if (filePath) {
      try { writeJsonAtomic(filePath, state) } catch (e) { logger?.warn?.('dsh-agent-quota: 写入计费规则失败：' + String(e?.message || e)) }
    }
    return state.revision
  }

  return {
    filePath,
    get revision() { return state.revision },
    /** 内置默认 ⊕ 用户覆盖后的生效规则。 */
    effective() {
      const merged = normalizeBillingRules(state.user, defaultBillingRules())
      return { version: merged.version, providers: merged.providers }
    },
    /** 用户覆盖部分（用于界面编辑）。 */
    user() { return JSON.parse(JSON.stringify(state.user)) },
    defaults() { return publicBillingRules(defaultBillingRules()) },
    effectivePublic() { return publicBillingRules(this.effective()) },
    meta() { return { revision: state.revision, updatedAt: state.updatedAt, legacyImportedFrom: state.legacyImportedFrom, filePath } },
    setUserRules(userRules) {
      const normalized = normalizeBillingRules(userRules && typeof userRules === 'object' ? userRules : { providers: [] })
      state.user = { version: normalized.version, providers: normalized.providers }
      const rejected = normalized.rejected
      save()
      return { ok: true, revision: state.revision, rejected }
    },
    upsert(provider, rule) {
      // 以“默认 ⊕ 当前用户”为底稿修改，再把结果整体写回用户层，保证默认规则被用户改过之后不会又回到默认。
      const current = normalizeBillingRules(state.user, defaultBillingRules())
      const res = upsertBillingRule({ version: current.version, providers: current.providers }, provider, rule)
      if (!res.ok) return res
      state.user = { version: res.rules.version, providers: res.rules.providers }
      save()
      return { ok: true, revision: state.revision }
    },
    remove(provider, model) {
      const current = normalizeBillingRules(state.user, defaultBillingRules())
      const res = removeBillingRule({ version: current.version, providers: current.providers }, provider, model)
      if (!res.ok) return res
      state.user = { version: res.rules.version, providers: res.rules.providers }
      save()
      return { ok: true, revision: state.revision }
    },
    setEnabled(provider, model, enabled) {
      const current = normalizeBillingRules(state.user, defaultBillingRules())
      const res = setBillingEnabled({ version: current.version, providers: current.providers }, provider, model, enabled)
      if (!res.ok) return res
      state.user = { version: res.rules.version, providers: res.rules.providers }
      save()
      return { ok: true, revision: state.revision }
    },
    /** 首次迁移旧插件规则；再次调用（已迁移过）默认跳过，除非 force。 */
    importLegacyRules(rules, meta = {}, { force = false } = {}) {
      if (state.legacyImportedFrom && !force) return { applied: false, skippedReason: 'already-imported', from: state.legacyImportedFrom }
      const current = normalizeBillingRules(state.user, defaultBillingRules())
      // 旧规则整体覆盖默认（它本身就是“完整规则集”），用户之后的修改在其之上继续生效。
      const merged = normalizeBillingRules(rules, { version: current.version, providers: current.providers })
      state.user = { version: merged.version, providers: merged.providers }
      state.legacyImportedFrom = String(meta.from || 'legacy-state').slice(0, 1024)
      save()
      return { applied: true, revision: state.revision }
    },
  }
}

// ---------- 统一账本 ----------

function rangeBounds(range, now) {
  const today = beijingDateString(now) || '1970-01-01'
  const to = range === 'yesterday' ? shiftDate(today, -1) : today
  let from = null
  if (range === 'today' || range === 'yesterday') from = to
  else if (range === '7d') from = shiftDate(to, -6)
  else if (range === '30d') from = shiftDate(to, -29)
  return { from, to }
}

function inRange(ts, bounds, now) {
  if (!Number.isFinite(ts) || ts > now + 60000) return false
  if (bounds.from === null) return true
  const d = beijingDateString(ts)
  return d !== null && d >= bounds.from && d <= bounds.to
}

function matchesFilter(r, f) {
  if (f.provider && !sameProviderFamily(f.provider, r.provider)) return false
  if (f.model && r.model !== f.model) return false
  if (f.sessionId && normalizeSessionId(r.sessionId) !== normalizeSessionId(f.sessionId)) return false
  if (f.status && r.billingStatus !== f.status) return false
  if (f.origin && r.origin !== f.origin) return false
  return true
}

function emptyAggregate() {
  return {
    requestCount: 0, pricedCount: 0, unpricedCount: 0, disabledCount: 0, peakCount: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0,
    costInput: 0, costCache: 0, costOutput: 0, costByCurrency: {},
    days: new Set(), firstTimestamp: null, lastTimestamp: null,
    liveCount: 0, legacyCount: 0,
  }
}

function accumAggregate(a, r) {
  a.requestCount += 1
  a.inputTokens += r.inputTokens; a.outputTokens += r.outputTokens; a.cacheReadTokens += r.cacheReadTokens; a.cacheWriteTokens += r.cacheWriteTokens; a.reasoningTokens += r.reasoningTokens
  a.totalTokens = a.inputTokens + a.outputTokens + a.cacheReadTokens + a.cacheWriteTokens
  if (r.peak) a.peakCount += 1
  if (r.billingStatus === 'priced') {
    a.pricedCount += 1
    const cur = r.currency || 'CNY'
    a.costByCurrency[cur] = (a.costByCurrency[cur] || 0) + (r.cost || 0)
    a.costInput += r.costInput || 0; a.costCache += r.costCache || 0; a.costOutput += r.costOutput || 0
  } else if (r.billingStatus === 'disabled') a.disabledCount += 1
  else a.unpricedCount += 1
  if (r.origin === 'legacy') a.legacyCount += 1; else a.liveCount += 1
  const d = beijingDateString(r.timestamp)
  if (d) a.days.add(d)
  if (Number.isFinite(r.timestamp)) {
    if (a.firstTimestamp === null || r.timestamp < a.firstTimestamp) a.firstTimestamp = r.timestamp
    if (a.lastTimestamp === null || r.timestamp > a.lastTimestamp) a.lastTimestamp = r.timestamp
  }
}

function finishAggregate(a, { range, provider, now, peakPeriod }) {
  const byCurrency = Object.fromEntries(Object.entries(a.costByCurrency).map(([k, v]) => [k, round6(v)]))
  const positive = Object.entries(byCurrency).filter(([, v]) => v > 0)
  const denom = a.inputTokens + a.cacheReadTokens
  return {
    range, provider: provider || null,
    currency: 'CNY', spendCny: typeof byCurrency.CNY === 'number' ? byCurrency.CNY : (a.pricedCount === 0 && a.requestCount > 0 ? null : 0),
    cost: positive.length === 1 ? positive[0][1] : null, costCurrency: positive.length === 1 ? positive[0][0] : null,
    mixedCurrency: positive.length > 1, costByCurrency: byCurrency,
    requestCount: a.requestCount, pricedCount: a.pricedCount, unpricedCount: a.unpricedCount, disabledCount: a.disabledCount, peakCount: a.peakCount,
    inputTokens: a.inputTokens, outputTokens: a.outputTokens, cacheReadTokens: a.cacheReadTokens, cacheWriteTokens: a.cacheWriteTokens, cacheHitTokens: a.cacheReadTokens,
    reasoningTokens: a.reasoningTokens, totalTokens: a.totalTokens,
    costInput: round6(a.costInput), costCache: round6(a.costCache), costOutput: round6(a.costOutput),
    cacheHitRate: denom > 0 ? a.cacheReadTokens / denom : 0,
    activeDays: a.days.size, firstTimestamp: a.firstTimestamp, lastTimestamp: a.lastTimestamp,
    liveCount: a.liveCount, legacyCount: a.legacyCount,
    peakPeriod: peakPeriod ?? null,
    estimated: true,
  }
}

/**
 * @param {object} opts
 * @param {ReturnType<import('./deepseekBilling.js').createUsageLedger>} opts.live
 * @param {ReturnType<typeof createBillingRulesStore>} opts.rulesStore
 * @param {string} opts.dataDir
 */
export function createCostLedger({ live, rulesStore, dataDir, now = () => Date.now(), getSchedule = () => null, logger = null, evaluatePeak = null } = {}) {
  let legacy = null
  let manifest = null
  let sessionIndexCache = null
  let sessionIndexVersion = -1
  let liveVersion = 0

  function loadLegacy() {
    legacy = null
    manifest = null
    if (!dataDir) return
    try {
      legacy = loadLegacyStore(dataDir)
      if (legacy) manifest = readJsonFile(legacyManifestPath(dataDir), null)
    } catch (e) {
      logger?.warn?.('dsh-agent-quota: 读取旧账本迁移存储失败：' + String(e?.message || e))
    }
    sessionIndexCache = null
  }
  loadLegacy()

  function touch() { liveVersion += 1; sessionIndexCache = null }

  function buildSessionIndex() {
    const map = new Map()
    const liveKeys = new Set()
    for (const r of live.all()) {
      liveKeys.add(dedupeKeyOf(r))
      const key = normalizeSessionId(r.sessionId)
      let s = map.get(key)
      if (!s) { s = emptySessionSummary(r.sessionId); map.set(key, s) }
      accumulate(s, { ...r, origin: 'live' })
    }
    if (legacy) {
      const c = legacy.cols
      for (let i = 0; i < legacy.count; i++) {
        const r = legacyStoreGet(legacy, i)
        if (liveKeys.has(dedupeKeyOf(r))) continue
        const key = normalizeSessionId(r.sessionId)
        let s = map.get(key)
        if (!s) { s = emptySessionSummary(r.sessionId); map.set(key, s) }
        accumulate(s, r)
      }
    }
    const titles = manifest?.sessionTitles && typeof manifest.sessionTitles === 'object' ? manifest.sessionTitles : {}
    const sessions = [...map.entries()].map(([key, s]) => {
      const out = finalizeSessionSummary(s)
      out.id = key
      const title = titles[s.sessionId] || titles[key]
      if (title) { out.title = title.title; out.project = title.project; out.child = title.child }
      return out
    }).sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0))
    return { sessions, byId: new Map(sessions.map((s) => [s.id, s])) }
  }

  function sessionIndex() {
    if (!sessionIndexCache || sessionIndexVersion !== liveVersion) {
      sessionIndexCache = buildSessionIndex()
      sessionIndexVersion = liveVersion
    }
    return sessionIndexCache
  }

  function* iterate(filter, bounds, tNow) {
    for (const raw of live.all()) {
      const r = { ...raw, origin: 'live' }
      if (!inRange(r.timestamp, bounds, tNow)) continue
      if (!matchesFilter(r, filter)) continue
      yield r
    }
    if (legacy) {
      for (let i = 0; i < legacy.count; i++) {
        const ts = legacy.cols.timestamp[i]
        if (!inRange(ts, bounds, tNow)) continue
        const r = legacyStoreGet(legacy, i)
        if (!matchesFilter(r, filter)) continue
        yield r
      }
    }
  }

  function resolveFilter({ range = 'all', provider = null, model = null, sessionId = null, status = null, origin = null, from = null, to = null } = {}) {
    const tNow = now()
    let bounds
    if (from || to) {
      bounds = { from: from || null, to: to || beijingDateString(tNow) }
    } else {
      if (!VALID_COST_RANGES.includes(range)) return null
      bounds = rangeBounds(range, tNow)
    }
    if (provider !== null && typeof provider !== 'string') return null
    return { filter: { provider: provider || null, model: model || null, sessionId: sessionId || null, status: status || null, origin: origin || null }, bounds, now: tNow }
  }

  return {
    get legacyStore() { return legacy },
    get legacyManifest() { return manifest },
    reloadLegacy: loadLegacy,
    touch,
    rules: rulesStore,
    /** 所有会话的费用汇总（徽标/会话表用），按最近活动倒序。 */
    sessionSummaries() { return sessionIndex().sessions },
    sessionSummary(sessionId) {
      if (!sessionId) return null
      const idx = sessionIndex()
      return idx.byId.get(normalizeSessionId(sessionId)) || null
    },
    /** 兼容旧接口：单会话记录列表（live + legacy 合并，时间升序）。 */
    listBySession(sessionId, { provider = null } = {}) {
      const page = this.records({ range: 'all', sessionId, provider }, { limit: 2000, offset: 0, order: 'asc' })
      return page ? page.records : []
    },
    summarize(options = {}) {
      const resolved = resolveFilter(options)
      if (!resolved) return null
      const a = emptyAggregate()
      for (const r of iterate(resolved.filter, resolved.bounds, resolved.now)) accumAggregate(a, r)
      const peakPeriod = evaluatePeak ? evaluatePeak(resolved.now) : null
      const out = finishAggregate(a, { range: options.range || 'custom', provider: resolved.filter.provider, now: resolved.now, peakPeriod })
      out.from = resolved.bounds.from
      out.to = resolved.bounds.to
      return out
    },
    /** 分项：按 provider / model / session / day / currency / origin 聚合。 */
    breakdown(options = {}, by = 'model') {
      if (!COST_BREAKDOWN_KEYS.includes(by)) return null
      const resolved = resolveFilter(options)
      if (!resolved) return null
      const groups = new Map()
      for (const r of iterate(resolved.filter, resolved.bounds, resolved.now)) {
        let key
        if (by === 'provider') key = r.provider
        else if (by === 'model') key = `${r.provider}/${r.model}`
        else if (by === 'session') key = r.sessionId
        else if (by === 'day') key = beijingDateString(r.timestamp) || 'unknown'
        else if (by === 'currency') key = r.billingStatus === 'priced' ? (r.currency || 'CNY') : 'unpriced'
        else key = r.origin || 'live'
        let g = groups.get(key)
        if (!g) { g = emptyAggregate(); g.key = key; g.provider = r.provider; g.model = r.model; groups.set(key, g) }
        accumAggregate(g, r)
      }
      const rows = [...groups.values()].map((g) => {
        const out = finishAggregate(g, { range: options.range || 'custom', provider: null, now: resolved.now })
        return { key: g.key, provider: g.provider, model: g.model, requestCount: out.requestCount, pricedCount: out.pricedCount, unpricedCount: out.unpricedCount, disabledCount: out.disabledCount,
          peakCount: out.peakCount, inputTokens: out.inputTokens, outputTokens: out.outputTokens, cacheReadTokens: out.cacheReadTokens, cacheWriteTokens: out.cacheWriteTokens, cacheHitTokens: out.cacheHitTokens,
          totalTokens: out.totalTokens, cacheHitRate: out.cacheHitRate, cost: out.cost, costCurrency: out.costCurrency, mixedCurrency: out.mixedCurrency, costByCurrency: out.costByCurrency,
          costInput: out.costInput, costCache: out.costCache, costOutput: out.costOutput, firstTimestamp: out.firstTimestamp, lastTimestamp: out.lastTimestamp, liveCount: out.liveCount, legacyCount: out.legacyCount }
      })
      const rank = (row) => (row.costByCurrency?.CNY || 0)
      rows.sort((a, b) => rank(b) - rank(a) || b.requestCount - a.requestCount || String(a.key).localeCompare(String(b.key)))
      const total = this.summarize(options)
      return { by, range: options.range || 'custom', from: resolved.bounds.from, to: resolved.bounds.to, groups: rows, total }
    },
    /** 明细记录（分页，默认按时间倒序）。 */
    records(options = {}, { limit = 100, offset = 0, order = 'desc' } = {}) {
      const resolved = resolveFilter(options)
      if (!resolved) return null
      const rows = []
      for (const r of iterate(resolved.filter, resolved.bounds, resolved.now)) rows.push(r)
      rows.sort((a, b) => order === 'asc' ? a.timestamp - b.timestamp || (a.sourceEventSeq ?? 0) - (b.sourceEventSeq ?? 0) : b.timestamp - a.timestamp || (b.sourceEventSeq ?? 0) - (a.sourceEventSeq ?? 0))
      const lim = Math.min(2000, Math.max(1, Number(limit) || 100))
      const off = Math.max(0, Number(offset) || 0)
      return { total: rows.length, offset: off, limit: lim, records: rows.slice(off, off + lim).map((r) => ({ ...r, date: beijingDateString(r.timestamp) })) }
    },
    /** 未计价清单：按 provider/model 聚合，诚实列出未配价的真实渠道。 */
    unpricedInventory() {
      const tNow = now()
      const groups = new Map()
      for (const r of iterate({ status: 'unpriced' }, { from: null, to: null }, tNow)) {
        const key = `${r.provider}/${r.model}`
        let g = groups.get(key)
        if (!g) { g = { provider: r.provider, model: r.model, requestCount: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, lastTimestamp: null, sessions: new Set(), origins: {} }; groups.set(key, g) }
        g.requestCount += 1; g.inputTokens += r.inputTokens; g.outputTokens += r.outputTokens; g.cacheReadTokens += r.cacheReadTokens
        g.lastTimestamp = Math.max(g.lastTimestamp ?? 0, r.timestamp); g.sessions.add(r.sessionId)
        g.origins[r.origin] = (g.origins[r.origin] || 0) + 1
      }
      return [...groups.values()].map((g) => ({ ...g, sessions: g.sessions.size, origins: Object.keys(g.origins), lastTimestamp: g.lastTimestamp || null }))
        .sort((a, b) => b.requestCount - a.requestCount)
    },
    /** 口径与来源透明：live/legacy 记录数、会话数、迁移状态。 */
    provenance() {
      const liveCount = live.size
      const idx = sessionIndex()
      return {
        live: { file: live.filePath, records: liveCount },
        legacy: legacy ? { file: legacy.file || legacyManifestPath(dataDir), records: legacy.count, importedAt: manifest?.importedAt ?? null, source: manifest?.source ? { path: manifest.source.path, size: manifest.source.size, linesProcessed: manifest.source.linesProcessed, droppedDuplicates: manifest.source.droppedDuplicates, malformedLines: manifest.source.malformedLines, mode: manifest.mode } : null } : null,
        sessions: idx.sessions.length,
        rules: rulesStore ? rulesStore.meta() : null,
        estimated: true,
      }
    },
    /** 旧接口兼容：按供应商族过滤的今日/区间汇总（与 0.14–0.16 的 /fee/usage-summary 同形）。 */
    legacySummary({ range = 'today', provider = null } = {}) {
      if (!VALID_USAGE_RANGES.includes(range)) return null
      const merged = []
      for (const r of iterate({ provider: null }, rangeBounds(range, now()), now())) if (sameProviderFamily(provider, r.provider)) merged.push(r)
      return summarizeUsageRecords(merged, { range, provider, now: now(), schedule: getSchedule() })
    },
  }
}

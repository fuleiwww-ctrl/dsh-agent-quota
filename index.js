// DSH 多智能体资源监控插件 · 宿主入口（独立可发布版）。
// 只向本机 DSH 网页端暴露同源只读/设置接口；凭据只留在服务端进程内，不经任何接口或日志返回。
import { createEngine, ALL_CHANNELS, STATE_LABEL } from './lib/engine.js'
import { discoverProviderIdentities } from './lib/providerDiscovery.js'
import { createReadOnlyScheduleView } from './lib/readOnlySchedule.js'
import { createDisplayScopeTracker } from './lib/feeRoutes.js'
import { createActiveRouteTracker } from './lib/activeRoute.js'
import { createGenerationTracker, createOpenRouterService, isValidSessionId, isValidModelSlug } from './lib/openrouter.js'
import { createLegacyHistoryReader, mergeSessionSummaries } from './lib/legacyHistory.js'
import { createCostLedger, COST_BREAKDOWN_KEYS, VALID_COST_RANGES } from './lib/costLedger.js'
import {
  createDeepSeekBalanceService,
  createUsageLedger,
  isValidProviderId,
  resolveDefaultOfficialIdentity,
  VALID_USAGE_RANGES,
} from './lib/deepseekBilling.js'
import { listAcpCodexThreadsFromSession, readLatestDshSessionRoute } from './lib/codexUsage.js'

export const name = 'agent-quota'

function sendJson(res, status, value) {
  if (res.headersSent) { try { res.end() } catch { /* ignore */ } return }
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJson(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('too_large')); try { req.destroy() } catch { /* ignore */ } return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) { resolve({}); return }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(new Error('bad_json')) }
    })
    req.on('error', reject)
  })
}

/** 宿主在路由表之外再做一次同源准入，兼容旧 connection 服务与 DSH 0.3.0+ webServer peer 鉴权。 */
function admissionRejection(web, req, peer) {
  let connection
  try { connection = Reflect.get(web, 'connection') } catch { connection = undefined }
  if (typeof connection?.requestRejection === 'function') {
    const rejection = connection.requestRejection(req)
    if (rejection === undefined || rejection === null) return undefined
    return typeof rejection === 'number' ? rejection : 401
  }
  if (typeof connection?.admit === 'function') {
    const host = String(req.headers?.host ?? 'localhost')
    const protocol = req.socket?.encrypted ? 'https:' : (web.webServer?.protocol ?? 'http:')
    let url
    try { url = new URL(req.url ?? '/', protocol + '//' + host) } catch { return 400 }
    const decision = connection.admit({
      headers: req.headers ?? {}, method: req.method ?? 'GET', url, transport: 'http', socket: req.socket,
    })
    if (decision && typeof decision.rejection === 'number') return decision.rejection
    if (decision && decision.peer) return undefined
    return 401
  }
  // DSH 0.3.0-rc.3+：webServer 自身执行 auth:'required' 并在通过后传入未中止的 peer。
  if (peer && peer.signal && peer.signal.aborted === false) return undefined
  return peer ? 403 : 401
}

export function apply(ctx, config = {}) {
  const initialSettings = config?.defaultModelSchedule
    ? { ...(config?.settings || {}), defaultModelSchedule: config.defaultModelSchedule }
    : config?.settings
  // 独立 DeepSeek 费用与本地用量账本：不再依赖任何外部费用插件。
  let boundDeepSeekAccount = config?.deepseekAccount || (typeof ctx.get === 'function' ? ctx.get('deepseekAccount') : null)
  const balanceService = config?.deepseekBalanceService || createDeepSeekBalanceService({
    readOfficialIdentity: () => resolveDefaultOfficialIdentity(ctx),
    getAccountService: () => boundDeepSeekAccount || (typeof ctx.get === 'function' ? ctx.get('deepseekAccount') : null),
    now: config?.now,
    ...(config?.deepseekBalanceOptions || {}),
  })
  const discoverProviders = typeof config?.discoverProviders === 'function'
    ? config.discoverProviders
    : () => discoverProviderIdentities(ctx, {
        getDeepSeekAccountService: () => boundDeepSeekAccount || (typeof ctx.get === 'function' ? ctx.get('deepseekAccount') : null),
      })
  const routeTracker = config?.activeRouteTracker || createActiveRouteTracker({ now: config?.now })
  const readActiveRoute = (channel) => {
    try {
      const service = boundDefaultModel || (typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null)
      const selection = typeof service?.currentSelection === 'function' ? service.currentSelection() : null
      if (selection) routeTracker.noteDefault(selection)
    } catch { /* 默认路由服务暂不可用时沿用最近一次实际调用 */ }
    return routeTracker.resolve(channel)
  }
  const engine = createEngine({
    dataDir: config?.dataDir,
    settings: initialSettings,
    now: config?.now,
    discoverProviders,
    balanceService,
    getRouteHint: typeof config?.getRouteHint === 'function' ? config.getRouteHint : readActiveRoute,
    ...(Number.isFinite(config?.routePollMs) ? { routePollMs: config.routePollMs } : {}),
    ...(config?.adapters ? { adapters: config.adapters } : {}),
    ...(config?.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    ...(config?.allowHttpForTest ? { allowHttpForTest: true } : {}),
    logger: ctx?.logger ?? null,
  })
  const scopeTracker = createDisplayScopeTracker()
  const generationTracker = createGenerationTracker({ sessionsDir: config?.sessionsDir })
  const openrouter = config?.openrouterService || createOpenRouterService({ tracker: generationTracker })

  const usageLedger = config?.usageLedger || createUsageLedger({
    dataDir: engine.dataDir,
    now: config?.now,
    getSchedule: () => engine.settings.defaultModelSchedule,
    getCustomPricing: () => config?.customPricing || null,
    logger: ctx?.logger || null,
  })
  const legacyHistory = config?.legacyHistory || createLegacyHistoryReader(engine.dataDir)
  const costLedger = config?.costLedger || createCostLedger({
    live: usageLedger,
    dataDir: engine.dataDir,
    now: config?.now,
    getSchedule: () => engine.settings.defaultModelSchedule,
    logger: ctx?.logger || null,
  })
  const acpCodexThreadsCache = new Map()
  const scopeFallbackCache = new Map()

  // 给调度插件提供只读共用快照：同一份缓存、同一套新鲜度规则，不另开采集或刷新通道。
  if (typeof ctx?.provide === 'function') {
    ctx.provide('agentQuota', Object.freeze({
      getSnapshot: () => engine.getSnapshot(),
      refreshForDispatch: (opts) => engine.refreshForDispatch(opts),
      // 只读透出 OpenRouter 账户余额（由 quota 内部适配器读凭据并缓存；不返回 key、不写任何模型选择）。
      getOpenRouterState: async () => {
        try {
          const state = await openrouter.getState(null)
          return {
            ok: !!state?.ok,
            balance: state?.balance ?? null,
            balanceError: state?.balanceError ?? null,
            updatedAt: state?.updatedAt ?? null,
          }
        } catch {
          return { ok: false, balance: null, balanceError: 'service_error', updatedAt: Date.now() }
        }
      },
      contract: 'dsh-agent-quota/readonly-snapshot/v1',
    }))
  }

  let boundDefaultModel = config?.agentDefaultModel || (typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null)
  const checkModelAvailable = typeof config?.checkModelAvailable === 'function'
    ? config.checkModelAvailable
    : async (selection) => {
      const llm = typeof ctx.get === 'function' ? ctx.get('llm') : null
      if (!llm || typeof llm.isModelInCatalog !== 'function') return { ok: true }
      const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
      if (Array.isArray(providers) && providers.length > 0 && !providers.some((p) => p && p.id === selection.provider)) {
        return { ok: false, reason: `未注册提供商：${selection.provider}` }
      }
      try {
        const listed = await llm.isModelInCatalog(selection.provider, selection.model)
        if (!listed) return { ok: false, reason: `目录中未找到模型：${selection.provider}/${selection.model}` }
        return { ok: true }
      } catch (e) {
        return { ok: false, transient: true, reason: String(e?.message || e) }
      }
    }

  // 主路由所有权已迁移到 dsh-flash-pool（2026-12-23）：
  // agent-quota 不再创建调度器、不再有定时写默认模型或 restoreFallback 的路径，只保留只读展示。
  const scheduleView = createReadOnlyScheduleView({
    getConfig: () => engine.settings.defaultModelSchedule,
    getAgentDefaultModel: () => boundDefaultModel || (typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null),
    now: config?.now,
  })
  engine.setScheduleStatusProvider(() => scheduleView.getStatus())

  const boot = () => { engine.start() }
  const dispose = () => { engine.stop(); balanceService.invalidateAll?.() }
  if (typeof ctx.effect === 'function') ctx.effect(() => { boot(); return dispose }, 'agent-quota: engine')
  else { boot(); if (typeof ctx.on === 'function') ctx.on('dispose', dispose) }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['agentDefaultModel'], (sub) => {
      const attach = () => {
        boundDefaultModel = sub.agentDefaultModel
      }
      const detach = () => {
        if (boundDefaultModel === sub.agentDefaultModel) boundDefaultModel = null
      }
      if (typeof sub.effect === 'function') sub.effect(() => { attach(); return detach }, 'agent-quota: default-model-schedule')
      else attach()
    })
    ctx.inject(['deepseekAccount'], (sub) => {
      const attach = () => {
        boundDeepSeekAccount = sub.deepseekAccount
        balanceService.invalidateAccount?.()
        engine.invalidateExtras?.()
      }
      const detach = () => {
        if (boundDeepSeekAccount === sub.deepseekAccount) boundDeepSeekAccount = null
        balanceService.invalidateAccount?.()
        engine.invalidateExtras?.()
      }
      if (typeof sub.on === 'function') sub.on('credentials/record-updated', () => { balanceService.invalidateAccount?.(); engine.invalidateExtras?.() })
      if (typeof sub.effect === 'function') sub.effect(() => { attach(); return detach }, 'agent-quota: deepseek-account-balance')
      else attach()
    })
  }

  if (typeof ctx.effect === 'function') ctx.effect(() => {
    const offs = []
    const on = (eventName, fn) => {
      const off = ctx.on(eventName, fn)
      if (typeof off === 'function') offs.push(off)
    }
    if (typeof ctx.on === 'function') {
      on('agent/assistant-stream', (event) => {
        scopeTracker.onAssistantStream(event)
        if (routeTracker.onAssistantStream(event)) engine.syncRouteHints()
      })
      on('agent/status', (event) => scopeTracker.onAgentStatus(event))
      on('session/event', (session, event) => {
        generationTracker.onSessionEvent(session, event)
        usageLedger.onSessionEvent(session, event)
        costLedger.touch()
      })
      on('credentials/record-updated', () => { balanceService.invalidateAll?.(); engine.invalidateExtras?.() })
      // 会话被销毁/移出存储时，同时丢掉它的执行路由和最近一次生成记录，不让内存表随使用无限增长。
      on('session/disposed', (session) => {
        const sid = session && typeof session === 'object' ? session.id : session
        if (!sid) return
        scopeTracker.forget?.(sid)
        generationTracker.forget?.(sid)
      })
    }
    return () => {
      for (const off of offs.splice(0)) { try { off() } catch { /* ignore */ } }
      scopeTracker.clear(); generationTracker.clear(); routeTracker.clear?.()
    }
  }, 'agent-quota: display scope & usage ledger')

  ctx.inject(['webServer'], (web) => {
    const guard = (handler) => async (req, res, peer) => {
      try {
        const rejection = admissionRejection(web, req, peer)
        if (rejection !== undefined && rejection !== null) {
          sendJson(res, rejection, { error: rejection === 403 ? 'forbidden' : 'unauthorized' })
          return
        }
        await handler(req, res)
      } catch {
        sendJson(res, 500, { error: 'internal' })
      }
    }
    const register = (routePath, handler, label) => {
      const route = { kind: 'exact', path: routePath, auth: 'required', handler }
      if (typeof web.effect === 'function') web.effect(() => web.webServer.register(route), 'agent-quota: ' + label)
      else web.webServer.register(route)
    }

    register('/api/agent-quota/display-scope', guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      let sid = null
      try { sid = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionId') } catch { sid = null }
      let route = scopeTracker.get(sid)
      // 热重载/重启后内存路由表会清空；空闲会话没有新的 assistant stream，前端模型目录又读不到时，
      // 底部栏会沿用上一个会话的渠道。这里从会话日志回退恢复最后渠道/模型（缓存 60s），保证切换能更新。
      if (!route && sid && isValidSessionId(sid)) {
        const hit = scopeFallbackCache.get(sid)
        if (hit && Date.now() - hit.at < 60000) route = hit.route
        else {
          let resolved = null
          try { resolved = await readLatestDshSessionRoute(sid) } catch { resolved = null }
          if (!resolved) {
            try {
              const rows = usageLedger.listBySession(sid)
              const last = rows.length ? rows[rows.length - 1] : null
              if (last && typeof last.provider === 'string' && last.provider) resolved = { provider: last.provider, model: last.model || null }
            } catch { /* ignore */ }
          }
          route = resolved ? { provider: resolved.provider, model: resolved.model || null, at: Date.now(), active: false, source: 'session-log' } : null
          scopeFallbackCache.set(sid, { at: Date.now(), route })
          if (scopeFallbackCache.size > 500) { const first = scopeFallbackCache.keys().next().value; scopeFallbackCache.delete(first) }
        }
      }
      sendJson(res, 200, { sessionId: sid, route })
    }), 'display-scope')

    register('/api/agent-quota/openrouter', guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      let sid = null, model = null
      try {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams
        sid = params.get('sessionId')
        model = params.get('model') || null
      } catch { sid = null }
      if (!sid) { sendJson(res, 400, { error: 'session_required' }); return }
      // 会话号与模型名只接受严格格式，拒绝路径分隔符与 ..，避免把上游查询或本地日志读取导向别处。
      if (!isValidSessionId(sid)) { sendJson(res, 400, { error: 'bad_session' }); return }
      if (model !== null && !isValidModelSlug(model)) { sendJson(res, 400, { error: 'bad_model' }); return }
      const state = await openrouter.getState(sid, model)
      sendJson(res, 200, state)
    }), 'openrouter')

    register('/api/agent-quota/fee/balance', guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      let provider = null, preferred = null
      try {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams
        provider = params.get('provider')
        preferred = params.get('preferred')
      } catch { provider = null }
      if (provider && provider !== 'auto') {
        if (!isValidProviderId(provider)) { sendJson(res, 400, { error: 'invalid_provider' }); return }
        const result = await balanceService.getBalance(provider)
        sendJson(res, 200, result)
        return
      }
      if (preferred && !isValidProviderId(preferred)) { sendJson(res, 400, { error: 'invalid_provider' }); return }
      const result = await balanceService.getOfficialBalance({ preferredProvider: preferred || null })
      sendJson(res, 200, result)
    }), 'fee-balance')

    register('/api/agent-quota/fee/usage-summary', guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      let range = 'today', provider = null
      try {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams
        range = params.get('range') || 'today'
        provider = params.get('provider') || null
      } catch { range = 'today' }
      if (!VALID_USAGE_RANGES.includes(range)) { sendJson(res, 400, { error: 'invalid_range' }); return }
      if (provider !== null && !isValidProviderId(provider)) { sendJson(res, 400, { error: 'invalid_provider' }); return }
      const summary = costLedger.summarize({ range, provider })
      sendJson(res, 200, summary)
    }), 'fee-usage-summary')

    register('/api/agent-quota/fee/usage', guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      let sid = null, provider = null
      try {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams
        sid = params.get('sessionId')
        provider = params.get('provider') || null
      } catch { sid = null }
      if (!sid) { sendJson(res, 400, { error: 'session_required' }); return }
      if (!isValidSessionId(sid)) { sendJson(res, 400, { error: 'bad_session' }); return }
      if (provider !== null && !isValidProviderId(provider)) { sendJson(res, 400, { error: 'invalid_provider' }); return }
      // acp-codex 的 DSH 事件不带 usage：按会话日志里的 agentSessionId 找到 Codex rollout，
      // 增量补账后再查——热重载后首次打开旧会话也能立即显示本会话 token 用量。
      if (provider === 'acp-codex' || provider === null) {
        try {
          let link = acpCodexThreadsCache.get(sid)
          if (!link || Date.now() - link.at > 60000) {
            link = { at: Date.now(), threads: await listAcpCodexThreadsFromSession(sid) }
            acpCodexThreadsCache.set(sid, link)
            if (acpCodexThreadsCache.size > 500) { const first = acpCodexThreadsCache.keys().next().value; acpCodexThreadsCache.delete(first) }
          }
          if (link.threads.length && typeof usageLedger.syncAcpCodexSession === 'function') usageLedger.syncAcpCodexSession(sid, link.threads)
        } catch { /* 回填失败不影响原查询 */ }
      }
      const records = costLedger.listBySession(sid, { provider })
      sendJson(res, 200, { sessionId: sid, provider, records })
    }), 'fee-usage')

    // 统一查询：新旧账本合并后的区间汇总、维度分组与分页明细，全部只读。
    const readCostFilter = (params) => {
      const out = {}
      const range = params.get('range')
      if (range) {
        if (!VALID_COST_RANGES.includes(range)) return { error: 'invalid_range' }
        out.range = range
      }
      for (const key of ['provider', 'model', 'sessionId', 'origin', 'status']) {
        const value = params.get(key)
        if (value) out[key] = value
      }
      const dateRe = /^\d{4}-\d{2}-\d{2}$/
      for (const key of ['from', 'to']) {
        const value = params.get(key)
        if (value) {
          if (!dateRe.test(value)) return { error: 'invalid_' + key }
          out[key] = value
        }
      }
      if (out.origin && !['live', 'legacy'].includes(out.origin)) return { error: 'invalid_origin' }
      if (out.status && !['priced', 'unpriced', 'disabled'].includes(out.status)) return { error: 'invalid_status' }
      if (out.provider && out.provider.length > 96) return { error: 'invalid_provider' }
      if (out.model && out.model.length > 200) return { error: 'invalid_model' }
      if (out.sessionId && !isValidSessionId(out.sessionId)) return { error: 'invalid_session' }
      return out
    }

    register('/api/agent-quota/fee/statistics', guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      let filter
      try { filter = readCostFilter(new URL(req.url ?? '/', 'http://localhost').searchParams) } catch { filter = { error: 'bad_query' } }
      if (filter.error) { sendJson(res, 400, { error: filter.error }); return }
      const opts = { range: 'today', ...filter }
      sendJson(res, 200, {
        generatedAt: Date.now(), filter: opts,
        summary: costLedger.summarize(opts), unpricedInventory: costLedger.unpricedInventory(), provenance: costLedger.provenance(),
      })
    }), 'fee-statistics')

    register('/api/agent-quota/fee/breakdown', guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      let filter, by
      try {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams
        by = params.get('by') || 'model'
        filter = readCostFilter(params)
      } catch { filter = { error: 'bad_query' } }
      if (filter.error) { sendJson(res, 400, { error: filter.error }); return }
      if (!COST_BREAKDOWN_KEYS.includes(by)) { sendJson(res, 400, { error: 'invalid_by' }); return }
      const result = costLedger.breakdown({ range: 'today', ...filter }, by)
      if (!result) { sendJson(res, 400, { error: 'invalid_query' }); return }
      sendJson(res, 200, result)
    }), 'fee-breakdown')

    register('/api/agent-quota/fee/records', guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      let filter, limit, offset, order
      try {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams
        filter = readCostFilter(params)
        limit = params.get('limit') ?? undefined
        offset = params.get('offset') ?? undefined
        order = params.get('order') || 'desc'
      } catch { filter = { error: 'bad_query' } }
      if (filter.error) { sendJson(res, 400, { error: filter.error }); return }
      if (!['asc', 'desc'].includes(order)) { sendJson(res, 400, { error: 'invalid_order' }); return }
      const result = costLedger.records({ range: 'today', ...filter }, { limit, offset, order })
      if (!result) { sendJson(res, 400, { error: 'invalid_query' }); return }
      sendJson(res, 200, result)
    }), 'fee-records')

    register('/api/agent-quota/fee/session-costs', guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      const live = usageLedger.sessionSummaries()
      const legacy = legacyHistory.getSessions()
      const sessions = mergeSessionSummaries(live, legacy)
      sendJson(res, 200, {
        generatedAt: Date.now(), source: legacy.length ? 'agent-quota-ledger+legacy-history' : 'agent-quota-ledger',
        currency: 'CNY', sessions, sources: { liveRecords: usageLedger.size, legacy: legacyHistory.getStatus() },
      })
    }), 'fee-session-costs')

    register('/api/agent-quota/snapshot', guard(async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      sendJson(res, 200, engine.getSnapshot())
    }), 'snapshot')

    register('/api/agent-quota/refresh', guard(async (req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      let body
      try { body = await readJson(req) } catch { sendJson(res, 400, { error: 'bad_json' }); return }
      const channel = body?.channel
      if (channel !== undefined && channel !== null && !ALL_CHANNELS.includes(channel)) { sendJson(res, 400, { error: 'unknown_channel' }); return }
      const snapshot = await engine.refreshNow(channel ? { channels: [channel] } : {})
      sendJson(res, 200, snapshot)
    }), 'refresh')

    register('/api/agent-quota/settings', guard(async (req, res) => {
      if (req.method === 'GET' || req.method === 'HEAD') {
        sendJson(res, 200, { settings: engine.settings, stateLabel: STATE_LABEL, schedule: scheduleView.getStatus() })
        return
      }
      if (req.method !== 'POST') { sendJson(res, 405, { error: 'method_not_allowed' }); return }
      let body
      try { body = await readJson(req) } catch { sendJson(res, 400, { error: 'bad_json' }); return }
      const action = typeof body?.scheduleAction === 'string' ? body.scheduleAction : null
      const incoming = body?.settings ?? (action ? null : body)
      // 默认模型/路由相关设置已归 dsh-flash-pool 独占；本插件对路由只读，任何 schedule 写入入口都拒绝。
      if (action !== null || (incoming && typeof incoming === 'object' && Object.prototype.hasOwnProperty.call(incoming, 'defaultModelSchedule'))) {
        sendJson(res, 409, {
          error: 'schedule_readonly',
          message: 'default-model routing is owned by dsh-flash-pool; agent-quota is read-only for routing',
          schedule: scheduleView.getStatus(),
        })
        return
      }
      const settings = incoming && typeof incoming === 'object' ? engine.updateSettings(incoming) : engine.settings
      sendJson(res, 200, { ok: true, settings, schedule: scheduleView.getStatus(), snapshot: engine.getSnapshot() })
    }), 'settings')
  })
}

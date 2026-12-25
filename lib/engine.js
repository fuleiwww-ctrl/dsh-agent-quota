// 采集引擎：与界面完全分离。负责设置、缓存、单飞、后台刷新与失败隔离。
import path from 'node:path'
import { clampPercent, homeDir, readJsonFile, sanitizeReason, writeJsonAtomic } from './util.js'
import { defaultModelScheduleConfig, evaluatePeakPeriod, normalizeModelScheduleConfig } from './peakSchedule.js'
import {
  EXTRA_CHANNELS,
  EXTRA_CHANNEL_META,
  evaluateBalanceStatus,
  normalizeBudgetReference,
} from './providerIdentity.js'
import { discoverProviderIdentities } from './providerDiscovery.js'
import * as codex from './adapters/codex.js'
import * as antigravity from './adapters/antigravity.js'
import * as glm from './adapters/glm.js'
import * as kimi from './adapters/kimi.js'
import * as grok from './adapters/grok.js'
import * as qwen from './adapters/qwen.js'
import * as deepseek from './adapters/deepseek.js'
import * as opencode from './adapters/opencode.js'
import * as openai from './adapters/openai.js'

export const CHANNELS = ['codex', 'antigravity', 'glm']
export { EXTRA_CHANNELS }
export const ALL_CHANNELS = [...CHANNELS, ...EXTRA_CHANNELS]

export const CHANNEL_META = {
  codex: { name: '龙娘', alias: '龙娘', order: 10 },
  antigravity: { name: 'Antigravity', alias: '极其猫', order: 20 },
  glm: { name: 'GLM', alias: '嘎啦嘛', order: 30 },
  kimi: { name: EXTRA_CHANNEL_META.kimi.name, alias: EXTRA_CHANNEL_META.kimi.alias, order: 40 },
  grok: { name: EXTRA_CHANNEL_META.grok.name, alias: EXTRA_CHANNEL_META.grok.alias, order: 50 },
  qwen: { name: EXTRA_CHANNEL_META.qwen.name, alias: EXTRA_CHANNEL_META.qwen.alias, order: 60 },
  deepseek: { name: EXTRA_CHANNEL_META.deepseek.name, alias: EXTRA_CHANNEL_META.deepseek.alias, order: 70 },
  opencode: { name: EXTRA_CHANNEL_META.opencode.name, alias: EXTRA_CHANNEL_META.opencode.alias, order: 80 },
  openai: { name: EXTRA_CHANNEL_META.openai.name, alias: EXTRA_CHANNEL_META.openai.alias, order: 90 },
}

export const DEFAULT_ALERT = { light: 45, warn: 30, critical: 10 }

export function defaultSettings() {
  return {
    version: 1,
    enabled: { codex: true, antigravity: true, glm: true },
    extraEnabled: { kimi: 'auto', grok: 'auto', qwen: 'auto', deepseek: 'auto', opencode: 'auto', openai: 'auto' },
    balanceBudgets: { kimi: null, grok: null, qwen: null, deepseek: null, opencode: null, openai: null },
    deepseekFooterArt: 'price',
    order: [...CHANNELS],
    refreshSec: 300,
    staleAfterSec: 900,
    codexReservePercent: 30,
    alerts: { default: { ...DEFAULT_ALERT }, codex: {}, glm: {}, antigravity: {}, kimi: {}, grok: {}, qwen: {}, deepseek: {}, opencode: {}, openai: {} },
    defaultModelSchedule: defaultModelScheduleConfig(),
  }
}

function triple(raw, base) {
  const out = { ...base }
  for (const k of ['light', 'warn', 'critical']) {
    if (raw && raw[k] !== undefined && Number.isFinite(Number(raw[k]))) out[k] = clampPercent(raw[k])
  }
  // 必须满足 轻度 ≥ 明显 ≥ 严重；顺序不对时按降序重排。
  const sorted = [out.light, out.warn, out.critical].sort((a, b) => b - a)
  return { light: sorted[0], warn: sorted[1], critical: sorted[2] }
}

/** 收敛任意来源的设置对象，返回干净的新对象。 */
export function normalizeSettings(input, base = defaultSettings()) {
  const s = input && typeof input === 'object' ? input : {}
  const src = { ...base, ...s }
  const out = defaultSettings()
  for (const id of CHANNELS) out.enabled[id] = src.enabled && typeof src.enabled === 'object' && src.enabled[id] !== undefined ? !!src.enabled[id] : true
  for (const id of EXTRA_CHANNELS) {
    const rawMode = src.extraEnabled && typeof src.extraEnabled === 'object' ? src.extraEnabled[id] : undefined
    out.extraEnabled[id] = rawMode === true || rawMode === false ? rawMode : 'auto'
    const rawBudget = src.balanceBudgets && typeof src.balanceBudgets === 'object' ? src.balanceBudgets[id] : undefined
    out.balanceBudgets[id] = EXTRA_CHANNEL_META[id]?.supportsBudget ? normalizeBudgetReference(rawBudget) : null
  }
  out.deepseekFooterArt = src.deepseekFooterArt === 'quota' ? 'quota' : 'price'
  const order = Array.isArray(src.order) ? src.order.filter((id) => CHANNELS.includes(id)) : []
  out.order = [...new Set([...order, ...CHANNELS])]
  const refresh = Number(src.refreshSec)
  out.refreshSec = Number.isFinite(refresh) ? Math.min(3600, Math.max(60, Math.round(refresh))) : 300
  const stale = Number(src.staleAfterSec)
  out.staleAfterSec = Number.isFinite(stale) ? Math.min(86400, Math.max(120, Math.round(stale))) : 900
  const reserve = Number(src.codexReservePercent)
  out.codexReservePercent = Number.isFinite(reserve) ? clampPercent(reserve) : 30
  out.alerts.default = triple(src.alerts?.default, DEFAULT_ALERT)
  for (const id of ALL_CHANNELS) {
    const per = src.alerts?.[id]
    out.alerts[id] = {}
    if (per && typeof per === 'object') {
      for (const [ringId, val] of Object.entries(per)) {
        if (!/^[a-z0-9_-]{1,24}$/i.test(ringId)) continue
        out.alerts[id][ringId] = triple(val, out.alerts.default)
      }
    }
  }
  if (typeof src.antigravityBin === 'string' && src.antigravityBin.trim()) out.antigravityBin = src.antigravityBin.trim().slice(0, 400)
  out.defaultModelSchedule = normalizeModelScheduleConfig(src.defaultModelSchedule, base?.defaultModelSchedule)
  return out
}

export function resolveThresholds(settings, channel, ringId) {
  const g = settings.alerts?.default ?? DEFAULT_ALERT
  const per = settings.alerts?.[channel] ?? {}
  const merged = { ...g, ...(per.default ?? {}), ...(ringId && per[ringId] ? per[ringId] : {}) }
  return { light: merged.light, warn: merged.warn, critical: merged.critical }
}

const ADAPTERS = { codex, antigravity, glm, kimi, grok, qwen, deepseek, opencode, openai }
const ROUTE_ACCESS = {
  glm: ['coding', 'package'],
  kimi: ['coding', 'moonshot'],
  deepseek: ['account', 'official'],
}

const TRANSIENT_REFRESH_RE = /(?:超时|timeout|timed\s*out|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|socket\s+hang\s+up|fetch\s+failed|failed\s+to\s+fetch|network|网络(?:异常|错误|失败|不可用)?|连接(?:失败|超时|被重置|中断)|\b(?:5\d\d|429)\b|too\s+many\s+requests|rate[\s_-]?limit(?:ed|ing)?|限流|频率(?:限制|过高)?|触发频率|频繁|频控|\b1002\b)/i

function normalizeRefreshParams({ force = false, manual = false, cooldownMs = 1500, maxAgeMs = null, forceLive = false } = {}) {
  return {
    force: force === true,
    manual: manual === true,
    cooldownMs: Number.isFinite(cooldownMs) ? cooldownMs : 1500,
    maxAgeMs: Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : null,
    forceLive: forceLive === true,
  }
}

/** 判断新调用是否比在途探针要求更强；同强或更弱才允许复用单飞任务。 */
function isStrongerRefresh(next, current) {
  if (next.forceLive !== current.forceLive) return next.forceLive === true
  const nextFinite = Number.isFinite(next.maxAgeMs)
  const currentFinite = Number.isFinite(current.maxAgeMs)
  if (nextFinite !== currentFinite) return nextFinite
  if (nextFinite && next.maxAgeMs !== current.maxAgeMs) return next.maxAgeMs < current.maxAgeMs
  if (next.force !== current.force) return next.force === true
  return false
}

function isTransientRefreshFailure(err) {
  if (!err) return false
  const state = String(err.state ?? '')
  if (state && state !== 'error' && state !== 'stale') return false
  const reason = String(err.reason ?? '')
  if (!reason.trim()) return false
  // 数据格式/配置类问题重试也不会好，不能因为文案里带“网络/超时”等字样就当成瞬时失败。
  if (/不支持网络请求|不是合法\s*JSON|JSON\s*解析|响应结构|结构不完整|结构变化|数据格式|格式非法|未配置|未安装/i.test(reason)) return false
  return TRANSIENT_REFRESH_RE.test(reason)
}

/** 旧缓存没有 routeAccess 时从既有产品标记还原；无法确认则返回 null。 */
function cachedRouteAccess(id, data) {
  if (ROUTE_ACCESS[id]?.includes(data?.routeAccess)) return data.routeAccess
  if (id === 'glm') {
    if (data?.planType === 'glm-coding') return 'coding'
    if (data?.planType === 'token-package') return 'package'
  }
  if (id === 'kimi') {
    if (data?.planType === 'kimi-code' && data?.routeAccess !== 'combined') return data.routeAccess === 'coding' ? 'coding' : (data?.balance ? null : 'coding')
    if (data?.planType === 'moonshot-balance') return 'moonshot'
  }
  if (id === 'deepseek') {
    if (data?.planType === 'deepseek-account') return 'account'
    if (data?.planType === 'deepseek-official') return 'official'
  }
  return null
}

export const STATE_LABEL = {
  ok: '正常', stale: '已过期', error: '数据异常', unauthenticated: '未登录', unconfigured: '未配置', unsupported: '暂不可用', missing_cli: '未安装', loading: '读取中', disabled: '已隐藏',
}

export function createEngine(options = {}) {
  const nowFn = options.now ?? (() => Date.now())
  const dir = options.dataDir || path.join(homeDir(), '.dsh', 'agent-quota')
  const settingsPath = path.join(dir, 'settings.json')
  const cachePath = path.join(dir, 'cache.json')
  const adapters = { ...ADAPTERS, ...(options.adapters ?? {}) }
  const discoverProvidersFn = typeof options.discoverProviders === 'function'
    ? options.discoverProviders
    : () => discoverProviderIdentities(null)
  const balanceService = options.balanceService ?? null
  const fetchImpl = options.fetchImpl
  const allowHttpForTest = options.allowHttpForTest === true
  const logger = options.logger ?? null
  const retryDelayMs = Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0 ? options.retryDelayMs : 800
  const getRouteHint = typeof options.getRouteHint === 'function' ? options.getRouteHint : null
  let scheduleStatusProvider = typeof options.getScheduleStatus === 'function' ? options.getScheduleStatus : null
  let settings = options.settings ? normalizeSettings(options.settings) : normalizeSettings(readJsonFile(settingsPath, null))
  const persisted = readJsonFile(cachePath, null)
  const cache = {}
  if (persisted && persisted.channels && typeof persisted.channels === 'object') {
    for (const id of ALL_CHANNELS) {
      const entry = persisted.channels[id]
      if (entry && entry.data && Array.isArray(entry.data.rings) && entry.data.rings.length) cache[id] = entry
    }
  }
  const errors = new Map()
  const inflight = new Map()
  const routeHints = new Map()
  const routeGeneration = new Map()
  let discovered = {
    glm: { detected: false, detectedVia: [], routes: [] },
    kimi: { detected: false, detectedVia: [] },
    grok: { detected: false, detectedVia: [] },
    qwen: { detected: false, detectedVia: [] },
    deepseek: { detected: false, detectedVia: [] },
    opencode: { detected: false, detectedVia: [] },
  }
  let discoveredAt = 0
  let discoveryPromise = null
  let timer = null
  let routeTimer = null
  let started = false
  let stopped = false

  function logWarn(message) {
    try {
      if (typeof logger?.warn === 'function') logger.warn(sanitizeReason(String(message ?? ''), 360))
    } catch { /* 日志失败不能影响采集 */ }
  }

  async function ensureDiscovery(force = false) {
    const now = nowFn()
    if (!force && discoveredAt > 0 && now - discoveredAt < 15000) return discovered
    if (discoveryPromise) return discoveryPromise
    discoveryPromise = (async () => {
      try {
        const res = await discoverProvidersFn()
        if (res && typeof res === 'object') {
          const next = {}
          for (const id of ['glm', ...EXTRA_CHANNELS]) {
            const item = res[id]
            next[id] = item && typeof item === 'object'
              ? {
                  ...item, detected: item.detected === true,
                  detectedVia: Array.isArray(item.detectedVia) ? [...item.detectedVia] : [],
                  ...(id === 'glm' ? { routes: Array.isArray(item.routes) ? item.routes.map((r) => ({ ...r })) : [] } : {}),
                }
              : { detected: false, detectedVia: [], ...(id === 'glm' ? { routes: [] } : {}) }
          }
          discovered = next
        }
      } catch { /* 自动发现异常不影响主采集引擎 */ }
      discoveredAt = nowFn()
      return discovered
    })().finally(() => { discoveryPromise = null })
    return discoveryPromise
  }

  function isExtraActive(id) {
    const mode = settings.extraEnabled?.[id]
    if (mode === false) return false
    if (mode === true) return true
    return discovered[id]?.detected === true
  }

  function saveSettings() {
    try { writeJsonAtomic(settingsPath, settings) } catch { /* 设置保存失败不影响内存生效 */ }
  }
  function saveCache() {
    try { writeJsonAtomic(cachePath, { version: 1, savedAt: nowFn(), channels: cache }) } catch { /* 缓存写失败只影响重启续显 */ }
  }

  /** 轮询宿主当前接入；一旦切换，旧接入的数值立即失效，并马上按新接入采集。 */
  function syncRouteHints({ refresh = true } = {}) {
    if (!getRouteHint) return []
    const switched = []
    let cacheChanged = false
    for (const id of Object.keys(ROUTE_ACCESS)) {
      let raw = null
      try { raw = getRouteHint(id) } catch { raw = null }
      const access = raw && ROUTE_ACCESS[id].includes(raw.access) ? raw.access : null
      const previous = routeHints.get(id)
      if (!access) {
        if (!previous) continue
        routeHints.set(id, null)
        routeGeneration.set(id, (routeGeneration.get(id) || 0) + 1)
        switched.push(id)
        if (cache[id]) {
          delete cache[id]
          cacheChanged = true
        }
        errors.delete(id)
        continue
      }
      const next = { providerId: raw.providerId ?? null, access, source: raw.source ?? null, at: raw.at ?? null }
      if (previous?.access === access) {
        routeHints.set(id, { ...previous, ...next })
        continue
      }
      routeHints.set(id, next)
      // 首次拿到路由信号只建立基线，不当作切换：不能借此作废在途探针或清掉已有缓存。
      if (previous === undefined) continue
      // 路由未知(null)后重新拿到有效信号也不算切换：只同步缓存归属，不 bump generation、不触强刷。
      if (previous === null) {
        const entry = cache[id]
        if (entry && cachedRouteAccess(id, entry.data) !== access) {
          delete cache[id]
          errors.delete(id)
          cacheChanged = true
        }
        continue
      }
      routeGeneration.set(id, (routeGeneration.get(id) || 0) + 1)
      switched.push(id)
      const entry = cache[id]
      if (entry && cachedRouteAccess(id, entry.data) !== access) {
        delete cache[id]
        errors.delete(id)
        cacheChanged = true
      }
    }
    if (cacheChanged) saveCache()
    if (refresh && started && !stopped) {
      for (const id of switched) void ensureRefresh(id, { force: true, manual: false, cooldownMs: 0 })
    }
    return switched
  }

  function applyDynamicRingProjection(id, ring) {
    const projected = { ...ring, thresholds: resolveThresholds(settings, id, ring.id) }
    if (projected.kind === 'balance' && EXTRA_CHANNELS.includes(id)) {
      const budgetRef = settings.balanceBudgets?.[id] ?? null
      const evalBal = evaluateBalanceStatus({
        balanceAmount: projected.balanceAmount,
        budgetReference: budgetRef,
        isAvailable: projected.balanceAmount > 0,
      })
      projected.budgetReference = evalBal.budgetReference
      projected.percentBasis = evalBal.percentBasis
      projected.remainingPercent = evalBal.remainingPercent
      projected.usedPercent = evalBal.usedPercent
    }
    return projected
  }

  function viewChannel(id, now) {
    const isExtra = EXTRA_CHANNELS.includes(id)
    const meta = CHANNEL_META[id]
    const extraMeta = isExtra ? EXTRA_CHANNEL_META[id] : null
    const disc = isExtra ? (discovered[id] || { detected: false, detectedVia: [] }) : null
    const enabled = isExtra ? isExtraActive(id) : (settings.enabled[id] !== false)
    const entry = cache[id]
    const err = errors.get(id)
    const pending = inflight.has(id)
    const out = {
      id, name: meta.name, alias: meta.alias, enabled,
      state: 'loading', quality: 'pending', reason: '', source: null, sourceLabel: null,
      sampledAt: null, fetchedAt: null, rings: [], thresholdsDefault: resolveThresholds(settings, id, 'default'),
    }
    if (isExtra) {
      out.extra = true
      out.character = extraMeta.character
      out.detected = disc.detected === true
      out.detectedVia = [...disc.detectedVia]
      out.credentialHints = [...extraMeta.credentialHints]
      out.supportsBudget = extraMeta.supportsBudget
      out.budgetReference = settings.balanceBudgets?.[id] ?? null
      out.visibilityMode = settings.extraEnabled?.[id] ?? 'auto'
      out.dataMode = entry?.data?.dataMode || (disc.detected ? 'pending' : 'unconfigured')
    }
    if (entry?.data && (!isExtra || disc.detected || entry.data.source === 'manual')) {
      const data = entry.data
      const age = now - Number(data.sampledAt || entry.fetchedAt || 0)
      // 手动记录没有自动采集，不按缓存时限变灰；提示里始终标明“手动”。
      const staleByAge = !data.manual && age > settings.staleAfterSec * 1000
      out.sampledAt = data.sampledAt ?? entry.fetchedAt ?? null
      out.fetchedAt = entry.fetchedAt ?? null
      out.source = data.source ?? null
      out.manual = data.manual === true
      if (data.updatedAt !== undefined) out.updatedAt = data.updatedAt
      out.sourceLabel = data.sourceLabel
        || (data.source === 'manual' ? '手动备份（非实时）' : data.source === 'task-event' ? '任务事件快照' : id === 'antigravity' ? '官方 CLI 实时读取' : '官方接口实时读取')
      if (data.note) out.note = data.note
      if (data.dataMode) out.dataMode = data.dataMode
      if (data.routeAccess) out.routeAccess = data.routeAccess
      if (data.billingMode) out.billingMode = data.billingMode
      if (data.billingLabel) out.billingLabel = data.billingLabel
      if (data.planLabel) out.planLabel = data.planLabel
      if (data.balance && typeof data.balance === 'object') {
        const balCopy = { ...data.balance }
        if (isExtra && EXTRA_CHANNEL_META[id]?.supportsBudget) {
          const evalBal = evaluateBalanceStatus({
            balanceAmount: balCopy.amount,
            budgetReference: settings.balanceBudgets?.[id] ?? null,
            isAvailable: balCopy.amount > 0,
          })
          balCopy.budgetReference = evalBal.budgetReference
          balCopy.percentBasis = evalBal.percentBasis
        }
        out.balance = balCopy
      }
      out.rings = data.rings.map((ring) => applyDynamicRingProjection(id, ring))
      // 可选的多额度池描述（目前由 Antigravity 提供）。旧的缓存没有该字段也能照常显示单环/双环。
      if (Array.isArray(data.pools) && data.pools.length) {
        out.pools = data.pools.map((pool) => ({ ...pool, models: Array.isArray(pool.models) ? [...pool.models] : [], rings: Array.isArray(pool.rings) ? [...pool.rings] : [] }))
      }
      if (data.planType) out.planType = data.planType
      if (typeof data.ordinaryUsageAllowed === 'boolean') out.ordinaryUsageAllowed = data.ordinaryUsageAllowed
      // 重置卡提示只需状态与绝对到期时间；旧缓存没有该字段时保持省略，不能据余额猜测。
      if (id === 'codex' && data.resetCredits && typeof data.resetCredits === 'object') {
        const summary = data.resetCredits
        if (Number.isSafeInteger(summary.availableCount) && summary.availableCount >= 0) {
          out.resetCredits = {
            availableCount: summary.availableCount,
            credits: Array.isArray(summary.credits)
              ? summary.credits.map((credit) => ({
                  status: credit && typeof credit.status === 'string' ? credit.status : 'unknown',
                  expiresAt: Number.isFinite(credit?.expiresAt) ? credit.expiresAt : null,
                }))
              : null,
            observedAt: Number.isFinite(summary.observedAt) ? summary.observedAt : null,
          }
        }
      }
      if (id === 'codex') out.reservePercent = settings.codexReservePercent
      if (data.degradedReason) {
        out.state = 'stale'; out.quality = 'stale'
        out.reason = (err ? `更新失败：${err.reason}；` : '') + data.degradedReason
      } else if (err) {
        out.state = 'stale'; out.quality = 'stale'
        out.reason = `更新失败（${STATE_LABEL[err.state] ?? err.state}）：${err.reason}；显示最近一次有效值`
      } else if (staleByAge) {
        out.state = 'stale'; out.quality = 'stale'
        out.reason = `超过 ${Math.round(settings.staleAfterSec / 60)} 分钟没有新数据，显示最近一次有效值`
      } else {
        out.state = 'ok'; out.quality = out.manual ? 'manual' : 'live'
      }
    } else if (isExtra && !disc.detected) {
      out.state = 'unconfigured'
      out.quality = 'error'
      out.dataMode = 'unconfigured'
      out.reason = `未检测到已配置的 ${meta.name} 凭据（支持 ${extraMeta.credentialHints.join(' / ')}）`
    } else if (err) {
      out.state = err.state || 'error'
      out.quality = 'error'
      out.reason = err.reason
    } else if (pending) {
      out.state = 'loading'; out.quality = 'pending'; out.reason = '正在读取真实状态…'
    } else if (!enabled) {
      out.state = 'disabled'; out.reason = '已隐藏'
    } else {
      out.reason = '等待首次读取'
    }
    out.loading = pending
    out.lastErrorAt = err?.at ?? null
    return out
  }

  function getSnapshot() {
    const now = nowFn()
    const peakPeriod = evaluatePeakPeriod(now, settings.defaultModelSchedule)
    const schedule = scheduleStatusProvider ? scheduleStatusProvider() : null
    const extras = EXTRA_CHANNELS.map((id) => viewChannel(id, now))
    return {
      schemaVersion: 1,
      generatedAt: now,
      settings,
      peakPeriod,
      ...(schedule ? { defaultModelSchedule: schedule } : {}),
      channels: settings.order.map((id) => viewChannel(id, now)),
      extras,
      detectedProviders: extras.filter((c) => c.detected).map((c) => c.id),
    }
  }

  function ensureRefresh(channel, options = {}, restart = false) {
    if (!ALL_CHANNELS.includes(channel)) return Promise.resolve()
    const params = normalizeRefreshParams(options)
    const isExtra = EXTRA_CHANNELS.includes(channel)
    if (!isExtra && settings.enabled[channel] === false) return Promise.resolve()
    if (isExtra && settings.extraEnabled?.[channel] === false && !params.force) return Promise.resolve()
    const current = inflight.get(channel)
    if (current) {
      if (!isStrongerRefresh(params, current.params)) return current.task
      // 更强调用不复用弱探针：等旧任务清理完 inflight 后，按自身参数真实再探一次。
      return current.cleaned.then(() => {
        if (stopped) return undefined
        // restart=true：跳过刚被弱探针写入的缓存新鲜度与 manual 冷却，避免更强调用被误挡。
        return ensureRefresh(channel, params, true)
      })
    }
    if (stopped) return Promise.resolve()
    const entry = cache[channel]
    const now = nowFn()
    if (!restart && !params.force && entry && now - entry.fetchedAt < settings.refreshSec * 1000) return Promise.resolve()
    if (!restart && params.force && params.manual && entry && now - entry.fetchedAt < params.cooldownMs) return Promise.resolve()
    const routeAtStart = routeHints.get(channel) ?? null
    const generationAtStart = routeGeneration.get(channel) || 0
    const preferredAccess = routeAtStart?.access ?? cachedRouteAccess(channel, entry?.data) ?? null
    const preferredProviderId = routeAtStart?.providerId ?? null
    let retryAfterRouteChange = false
    const task = (async () => {
      let identity = null
      if (isExtra || channel === 'glm') {
        const disc = await ensureDiscovery(params.force)
        identity = disc[channel] || { detected: false, detectedVia: [], ...(channel === 'glm' ? { routes: [] } : {}) }
        if (stopped) {
          logWarn(`[agent-quota] 渠道 ${channel} 已停用，丢弃晚到的发现结果`)
          return
        }
        if (isExtra && !identity.detected) {
          delete cache[channel]
          errors.set(channel, {
            state: 'unconfigured',
            reason: `未检测到已配置的 ${CHANNEL_META[channel].name} 凭据（支持 ${EXTRA_CHANNEL_META[channel].credentialHints.join(' / ')}）`,
            at: nowFn(),
          })
          return
        }
        if ((routeGeneration.get(channel) || 0) !== generationAtStart) {
          retryAfterRouteChange = true
          logWarn(`[agent-quota] 渠道 ${channel} 丢弃在途探针（接入已切换）`)
          return
        }
      }
      let result
      try {
        result = await adapters[channel].probe({
          settings, dataDir: dir, prev: entry?.data ?? null, staleAfterMs: settings.staleAfterSec * 1000, now: nowFn(),
          ...(identity ? { identity } : {}),
          ...(preferredAccess ? { preferredAccess, ...(preferredProviderId ? { preferredProviderId } : {}) } : {}),
          ...(isExtra ? { balanceService, ...(fetchImpl ? { fetchImpl } : {}), allowHttpForTest } : {}),
          ...(!isExtra && channel === 'glm' && fetchImpl ? { fetchImpl } : {}),
          ...(Number.isFinite(params.maxAgeMs) && params.maxAgeMs >= 0 ? { maxAgeMs: params.maxAgeMs } : {}),
          ...(params.forceLive ? { forceLive: true } : {}),
        })
      } catch (e) {
        result = { ok: false, state: 'error', reason: '适配器异常：' + sanitizeReason(e?.message ?? e) }
      }
      // 旧接入的在途请求即使更晚返回也作废；回收 inflight 后立刻用新接入再采一次。
      if ((routeGeneration.get(channel) || 0) !== generationAtStart) {
        retryAfterRouteChange = true
        logWarn(`[agent-quota] 渠道 ${channel} 丢弃晚到探针结果（接入已切换）`)
        return
      }
      // 停用后的晚到结果不得写入状态或缓存，更不能触发 saveCache。
      if (stopped) {
        logWarn(`[agent-quota] 渠道 ${channel} 已停用，丢弃晚到探针结果`)
        return
      }
      if (result?.ok && preferredAccess && result.data?.routeAccess && result.data.routeAccess !== preferredAccess) {
        result = { ok: false, state: 'error', reason: `采集结果属于另一接入（${result.data.routeAccess}），当前需要 ${preferredAccess}` }
      }
      const at = nowFn()
      const data = result?.data
      const hasRings = Array.isArray(data?.rings) && data.rings.length > 0
      if (result?.ok && data && hasRings) {
        const degradedReason = typeof data.degradedReason === 'string' && data.degradedReason.trim() ? data.degradedReason.trim() : ''
        const existing = cache[channel]
        const existingData = existing?.data
        const existingSampledAt = Number(existingData?.sampledAt ?? existing?.fetchedAt)
        const incomingSampledAt = Number(data.sampledAt ?? at)
        const cleanExisting = !!existingData && Array.isArray(existingData.rings) && existingData.rings.length > 0 && !existingData.degradedReason
        const keepClean = !!degradedReason && cleanExisting && Number.isFinite(existingSampledAt) && existingSampledAt > 0 && existingSampledAt >= incomingSampledAt
        if (keepClean) {
          const reason = sanitizeReason(degradedReason)
          errors.set(channel, { state: 'error', reason, at })
          logWarn(`[agent-quota] 渠道 ${channel} 实时查询失败，丢弃降级结果并保留较新的干净缓存：${reason}`)
        } else {
          cache[channel] = {
            fetchedAt: at,
            data: { ...data, fetchedAt: at, ...(degradedReason ? { degradedReason } : {}) },
          }
          if (degradedReason) {
            const reason = sanitizeReason(degradedReason)
            errors.set(channel, { state: 'error', reason, at })
            logWarn(`[agent-quota] 渠道 ${channel} 实时查询降级：${reason}`)
          } else {
            errors.delete(channel)
          }
          saveCache()
        }
      } else {
        const state = result?.state || 'error'
        const reason = sanitizeReason(result?.reason || (result?.ok ? '采集未返回有效额度窗口' : '采集未返回有效数据'))
        errors.set(channel, { state, reason, at })
        logWarn(`[agent-quota] 渠道 ${channel} 采集失败（${state}）：${reason}`)
      }
    })()
    const record = { task, params, cleaned: null }
    const cleanup = () => {
      if (inflight.get(channel) !== record) return
      inflight.delete(channel)
      if (retryAfterRouteChange && started && !stopped) {
        logWarn(`[agent-quota] 渠道 ${channel} 接入切换，按原始刷新参数重试`)
        // 保留原始 maxAgeMs/forceLive；仅强制绕过缓存与冷却，保证新接入立即重新采样。
        void ensureRefresh(channel, { ...params, force: true, manual: false, cooldownMs: 0 })
      }
    }
    // cleaned 在 cleanup 执行完（含重新采样调度）后兑现，更强调用显式等它再发起自身探针。
    record.cleaned = task.then(cleanup, cleanup)
    inflight.set(channel, record)
    return task
  }

  function tick() {
    if (stopped) return
    const now = nowFn()
    for (const id of settings.order) {
      if (settings.enabled[id] === false || inflight.has(id)) continue
      const entry = cache[id]
      if (!entry || now - entry.fetchedAt >= settings.refreshSec * 1000) void ensureRefresh(id)
    }
    void ensureDiscovery(false).then((disc) => {
      if (stopped) return
      const t = nowFn()
      for (const id of EXTRA_CHANNELS) {
        if (settings.extraEnabled?.[id] === false || inflight.has(id)) continue
        if (!disc[id]?.detected) continue
        const entry = cache[id]
        if (!entry || t - entry.fetchedAt >= settings.refreshSec * 1000) void ensureRefresh(id)
      }
    })
  }

  function start() {
    if (started || stopped) return
    started = true
    syncRouteHints()
    tick()
    timer = setInterval(tick, 30000)
    if (typeof timer.unref === 'function') timer.unref()
    if (getRouteHint) {
      const pollMs = Math.max(100, Number(options.routePollMs) || 1000)
      routeTimer = setInterval(() => { syncRouteHints() }, pollMs)
      if (typeof routeTimer.unref === 'function') routeTimer.unref()
    }
  }
  function stop() {
    stopped = true
    if (timer) clearInterval(timer)
    if (routeTimer) clearInterval(routeTimer)
    timer = null
    routeTimer = null
  }

  async function refreshNow({ channels, manual = true } = {}) {
    if (Array.isArray(channels) && channels.length) {
      const list = channels.filter((c) => ALL_CHANNELS.includes(c))
      await Promise.allSettled(list.map((c) => ensureRefresh(c, { force: true, manual, cooldownMs: 1200 })))
      return getSnapshot()
    }
    const disc = await ensureDiscovery(true)
    const primary = settings.order.filter((id) => settings.enabled[id] !== false)
    const extras = EXTRA_CHANNELS.filter((id) => settings.extraEnabled?.[id] !== false && disc[id]?.detected === true)
    const list = [...primary, ...extras]
    await Promise.allSettled(list.map((c) => ensureRefresh(c, { force: true, manual, cooldownMs: 1200 })))
    return getSnapshot()
  }

  function invalidateExtras() {
    discoveredAt = 0
    for (const id of EXTRA_CHANNELS) {
      errors.delete(id)
    }
    if (started && !stopped) {
      void ensureDiscovery(true).then((disc) => {
        if (stopped) return
        for (const id of EXTRA_CHANNELS) {
          if (disc[id]?.detected && settings.extraEnabled?.[id] !== false) {
            void ensureRefresh(id, { force: true, manual: false })
          }
        }
      })
    }
  }

  // 调度准入要求样本足够新，不能被界面默认 300 秒缓存周期拖成陈旧。
  // 只刷新被点名的渠道；已是最新则复用缓存，同一频道的并发请求共用一次采集。
  // force=true 专供终态后的手动结账取证：即使样本仍在 15 秒窗内也重新采样，
  // 不能把任务结束前读到的快照拿来充当结束后的第一份证据。
  async function refreshForDispatch({ channels = [], maxAgeMs = 15000, force = false, retryDelayMs: retryDelayOverride } = {}) {
    const list = Array.isArray(channels)
      ? [...new Set(channels.filter((c) => ALL_CHANNELS.includes(c) && (EXTRA_CHANNELS.includes(c) ? settings.extraEnabled?.[c] !== false : settings.enabled[c] !== false)))]
      : []
    const stillEnabled = (id) => EXTRA_CHANNELS.includes(id) ? settings.extraEnabled?.[id] !== false : settings.enabled[id] !== false
    const now = nowFn()
    const due = force ? list : list.filter((id) => {
      const entry = cache[id]
      // fetchedAt 只是本机何时取得这份缓存；派单准入的新鲜度看样本真实采样时刻。
      // Codex 的 task-event 可能在本次刷新时被重新读出，但 sampledAt 仍是旧事件时间，不能因此冒充新读数。
      const sampledAt = Number(entry?.data?.sampledAt ?? entry?.fetchedAt)
      return !entry || !Number.isFinite(sampledAt) || sampledAt <= 0 || sampledAt > now || now - sampledAt >= maxAgeMs
    })
    const refreshOpts = {
      force: true, manual: false, maxAgeMs, ...(force ? { forceLive: true } : {}),
    }
    const retryWaitMs = Number.isFinite(retryDelayOverride) && retryDelayOverride >= 0 ? retryDelayOverride : retryDelayMs
    if (due.length) {
      await Promise.allSettled(due.map(async (id) => {
        await ensureRefresh(id, refreshOpts)
        if (stopped || !stillEnabled(id)) return
        const err = errors.get(id)
        if (!isTransientRefreshFailure(err)) return
        const reason = sanitizeReason(err.reason)
        logWarn(`[agent-quota] 渠道 ${id} 派单刷新遇到瞬时失败，等待 ${retryWaitMs}ms 后强制重试一次：${reason}`)
        await new Promise((resolve) => setTimeout(resolve, retryWaitMs))
        if (stopped || !stillEnabled(id)) return
        // 等待期间若已被其它刷新治愈或变成不可重试错误，不再额外打接口。
        if (!isTransientRefreshFailure(errors.get(id))) return
        await ensureRefresh(id, { ...refreshOpts, force: true, manual: false, cooldownMs: 0 })
      }))
    }
    return getSnapshot()
  }

  function updateSettings(patch) {
    const incoming = patch && typeof patch === 'object' && patch.settings && typeof patch.settings === 'object' ? patch.settings : patch
    if (!incoming || typeof incoming !== 'object') return settings
    // 合并一层，便于只提交部分字段（例如只改 enabled、balanceBudgets 或某个阈值）。
    const merged = {
      ...settings,
      ...incoming,
      enabled: { ...settings.enabled, ...(incoming.enabled ?? {}) },
      extraEnabled: { ...(settings.extraEnabled ?? {}), ...(incoming.extraEnabled ?? {}) },
      balanceBudgets: { ...(settings.balanceBudgets ?? {}), ...(incoming.balanceBudgets ?? {}) },
      alerts: { ...settings.alerts },
    }
    if (incoming.alerts && typeof incoming.alerts === 'object') {
      for (const k of ['default', ...ALL_CHANNELS]) if (incoming.alerts[k] !== undefined) merged.alerts[k] = incoming.alerts[k]
    }
    if (incoming.defaultModelSchedule && typeof incoming.defaultModelSchedule === 'object') {
      const curSched = settings.defaultModelSchedule || defaultModelScheduleConfig()
      const incSched = incoming.defaultModelSchedule
      merged.defaultModelSchedule = {
        ...curSched,
        ...incSched,
        ...(incSched.valleyModel ? { valleyModel: incSched.valleyModel } : {}),
        ...(incSched.peakModel ? { peakModel: incSched.peakModel } : {}),
        ...(incSched.fallbackModel ? { fallbackModel: incSched.fallbackModel } : {}),
      }
    }
    settings = normalizeSettings(merged, settings)
    saveSettings()
    return settings
  }

  function setScheduleStatusProvider(fn) {
    scheduleStatusProvider = typeof fn === 'function' ? fn : null
  }

  return { get settings() { return settings }, getSnapshot, ensureRefresh, refreshNow, refreshForDispatch, invalidateExtras, updateSettings, setScheduleStatusProvider, syncRouteHints, start, stop, tick, dataDir: dir }
}

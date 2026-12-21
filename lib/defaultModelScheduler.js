// 新会话默认模型峰谷调度器。
// 只读写宿主原生 agentDefaultModel 服务（volatile 热生效，只影响新建/空白会话，不改动已在跑或已记录模型的旧会话）。
// 幂等、防并发重入、不乱写 profile，并在时段边界、启动/重载与系统休眠唤醒后准确触发。

import { evaluatePeakPeriod, sameModelSelection } from './peakSchedule.js'
import { sanitizeReason } from './util.js'

const MAX_BOUNDARY_TIMEOUT_MS = 3600 * 1000 // 单次 setTimeout 最长 1 小时，到点重算，避免大延迟溢出或时钟漂移
const DEFAULT_POLL_MS = 30 * 1000
const DEFAULT_BOUNDARY_BUFFER_MS = 500
const STARTUP_RETRY_DELAY_MS = 5000
const MAX_STARTUP_RETRIES = 2

export function createDefaultModelScheduler({
  getConfig,
  getAgentDefaultModel = () => null,
  checkModelAvailable = null,
  now = () => Date.now(),
  pollIntervalMs = DEFAULT_POLL_MS,
  boundaryBufferMs = DEFAULT_BOUNDARY_BUFFER_MS,
  logger = null,
  // 可选：在宿主 HMR 重载期间创建的定时器/回调会继承重载事务上下文，
  // 此时再调用 saveSelection() 会被 HMR 当成「嵌套事务」拒绝；由宿主适配器提供跳出该上下文的方法。
  runOutsideHmrTransaction = null,
} = {}) {
  const detach = typeof runOutsideHmrTransaction === 'function' ? runOutsideHmrTransaction : (fn) => fn()
  let started = false
  let stopped = false
  let boundaryTimer = null
  let pollTimer = null
  let retryTimer = null
  let startupRetries = 0
  let queue = Promise.resolve()

  const state = {
    lastSeenPeriod: null,
    lastCheckAt: null,
    lastAppliedAt: null,
    lastAppliedPeriod: null,
    lastAppliedSelection: null,
    lastAppliedReason: null,
    lastOutcome: 'idle', // idle | paused | unbound | noop | switched | manual_override | unavailable | error | restored
    lastError: null,
  }

  function readCurrentSelection() {
    const svc = getAgentDefaultModel()
    if (!svc || typeof svc.currentSelection !== 'function') return null
    try {
      const cur = svc.currentSelection()
      if (!cur || !cur.provider || !cur.model) return null
      return cur.reasoningEffort ? { provider: cur.provider, model: cur.model, reasoningEffort: String(cur.reasoningEffort) } : { provider: cur.provider, model: cur.model }
    } catch {
      return null
    }
  }

  function clearTimers() {
    if (boundaryTimer) { clearTimeout(boundaryTimer); boundaryTimer = null }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
  }

  function scheduleBoundaryTimer() {
    if (boundaryTimer) { clearTimeout(boundaryTimer); boundaryTimer = null }
    if (!started || stopped) return
    const cfg = getConfig()
    if (!cfg || !cfg.enabled) return
    const t = now()
    const ev = evaluatePeakPeriod(t, cfg)
    if (!Number.isFinite(ev.nextTransitionAt)) return
    const rawDelay = ev.nextTransitionAt - t + boundaryBufferMs
    const delay = Math.max(250, Math.min(MAX_BOUNDARY_TIMEOUT_MS, rawDelay))
    boundaryTimer = setTimeout(() => {
      boundaryTimer = null
      if (!started || stopped) return
      const curEv = evaluatePeakPeriod(now(), getConfig())
      const crossed = state.lastSeenPeriod !== null && curEv.period !== state.lastSeenPeriod
      void sync({ reason: crossed ? 'boundary' : 'timer' })
    }, delay)
    if (typeof boundaryTimer.unref === 'function') boundaryTimer.unref()
  }

  function enqueue(fn) {
    const run = queue.then(fn, fn)
    queue = run.catch(() => {})
    return run
  }

  async function runSync({ reason = 'poll', force = false } = {}) {
    if (stopped) return getStatus()
    const cfg = getConfig()
    const t = now()
    const ev = evaluatePeakPeriod(t, cfg)
    const prevPeriod = state.lastSeenPeriod
    const periodChanged = prevPeriod !== null && ev.period !== prevPeriod
    state.lastCheckAt = t
    if (ev.period === 'peak' || ev.period === 'valley') state.lastSeenPeriod = ev.period

    const effectiveReason = (reason === 'poll' || reason === 'timer') && periodChanged ? 'boundary' : reason

    if (!cfg || !cfg.enabled) {
      state.lastOutcome = 'paused'
      state.lastError = null
      scheduleBoundaryTimer()
      return getStatus()
    }

    const svc = getAgentDefaultModel()
    if (!svc || typeof svc.currentSelection !== 'function' || typeof svc.saveSelection !== 'function') {
      state.lastOutcome = 'unbound'
      scheduleBoundaryTimer()
      return getStatus()
    }

    const target = ev.targetModel
    if (!target) {
      state.lastOutcome = 'error'
      state.lastError = 'invalid_schedule_target'
      scheduleBoundaryTimer()
      return getStatus()
    }

    const current = readCurrentSelection()
    if (sameModelSelection(current, target)) {
      state.lastOutcome = 'noop'
      state.lastError = null
      startupRetries = 0
      scheduleBoundaryTimer()
      return getStatus()
    }

    // 同一 provider/model 只缺目标要求的推理档位：常见于界面里重选模型时只写回模型名。
    // 这属于缺档漂移，不是换了别的模型；巡检时主动补齐，不能误当手动覆盖放过。
    const missingEffort = !!(current && target
      && current.provider === target.provider
      && current.model === target.model
      && target.reasoningEffort
      && !current.reasoningEffort)
    const applyReason = missingEffort && (effectiveReason === 'poll' || effectiveReason === 'timer')
      ? 'effort_repair'
      : effectiveReason

    const shouldWrite = force
      || missingEffort
      || effectiveReason === 'startup'
      || effectiveReason === 'boundary'
      || effectiveReason === 'config'
      || effectiveReason === 'manual'
      || effectiveReason === 'service_ready'
      || !!cfg.enforceOnDrift

    if (!shouldWrite) {
      // 同一个时段内用户手动切换了全局默认模型：不与用户打架，等待下个时段边界或手动点同步。
      state.lastOutcome = 'manual_override'
      state.lastError = null
      scheduleBoundaryTimer()
      return getStatus()
    }

    if (typeof checkModelAvailable === 'function') {
      let avail = { ok: true }
      try {
        const r = await checkModelAvailable(target)
        avail = typeof r === 'boolean' ? { ok: r } : (r && typeof r === 'object' ? r : { ok: true })
      } catch (e) {
        avail = { ok: false, transient: true, reason: sanitizeReason(e?.message ?? e) }
      }
      if (!avail.ok) {
        state.lastOutcome = 'unavailable'
        state.lastError = avail.reason || `目标模型当前不可用：${target.provider}/${target.model}`
        logger?.warn?.('[agent-quota] default-model-schedule skipped:', state.lastError)
        // 启动阶段 LLM 目录可能仍在异步发现：短暂重试几次，不盲目写坏配置。
        if ((effectiveReason === 'startup' || effectiveReason === 'service_ready') && startupRetries < MAX_STARTUP_RETRIES && !retryTimer && !stopped) {
          startupRetries++
          retryTimer = setTimeout(() => {
            retryTimer = null
            if (!stopped) void sync({ reason: 'startup' })
          }, STARTUP_RETRY_DELAY_MS)
          if (typeof retryTimer.unref === 'function') retryTimer.unref()
        }
        scheduleBoundaryTimer()
        return getStatus()
      }
    }

    // 写入前再复核一次当前默认模型，保证串行队列中绝对幂等。
    if (sameModelSelection(readCurrentSelection(), target)) {
      state.lastOutcome = 'noop'
      state.lastError = null
      scheduleBoundaryTimer()
      return getStatus()
    }

    try {
      await svc.saveSelection({ ...target })
      const verified = readCurrentSelection()
      state.lastAppliedAt = now()
      state.lastAppliedPeriod = ev.period
      state.lastAppliedSelection = verified || { ...target }
      state.lastAppliedReason = applyReason
      state.lastOutcome = 'switched'
      state.lastError = null
      startupRetries = 0
      logger?.info?.(`[agent-quota] default-model switched (${applyReason}, ${ev.period}) -> ${target.provider}/${target.model}${target.reasoningEffort ? ` (${target.reasoningEffort})` : ''}`)
    } catch (e) {
      state.lastOutcome = 'error'
      state.lastError = sanitizeReason(e?.message ?? e)
      logger?.warn?.('[agent-quota] default-model saveSelection failed:', state.lastError)
    }

    scheduleBoundaryTimer()
    return getStatus()
  }

  function sync(opts = {}) {
    return detach(() => enqueue(() => runSync(opts)))
  }

  function restoreFallback() {
    return detach(() => enqueue(async () => {
      if (stopped) return getStatus()
      const cfg = getConfig()
      const target = cfg?.fallbackModel
      const svc = getAgentDefaultModel()
      state.lastCheckAt = now()
      if (!svc || typeof svc.saveSelection !== 'function' || !target) {
        state.lastOutcome = svc ? 'paused' : 'unbound'
        return getStatus()
      }
      const current = readCurrentSelection()
      if (sameModelSelection(current, target)) {
        state.lastOutcome = 'restored'
        state.lastError = null
        return getStatus()
      }
      try {
        await svc.saveSelection({ ...target })
        state.lastAppliedAt = now()
        state.lastAppliedPeriod = 'fallback'
        state.lastAppliedSelection = readCurrentSelection() || { ...target }
        state.lastAppliedReason = 'disable_restore'
        state.lastOutcome = 'restored'
        state.lastError = null
      } catch (e) {
        state.lastOutcome = 'error'
        state.lastError = sanitizeReason(e?.message ?? e)
      }
      return getStatus()
    }))
  }

  function onConfigChanged() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
    startupRetries = 0
    return sync({ reason: 'config' })
  }

  function onServiceReady() {
    startupRetries = 0
    if (!started || stopped) return Promise.resolve(getStatus())
    return sync({ reason: 'service_ready' })
  }

  function start() {
    if (started || stopped) return
    started = true
    void sync({ reason: 'startup' })
    if (pollIntervalMs > 0) {
      pollTimer = setInterval(() => {
        if (!stopped) void sync({ reason: 'poll' })
      }, pollIntervalMs)
      if (typeof pollTimer.unref === 'function') pollTimer.unref()
    }
  }

  function stop() {
    stopped = true
    started = false
    clearTimers()
  }

  function getStatus() {
    const cfg = getConfig()
    const t = now()
    const ev = evaluatePeakPeriod(t, cfg)
    const svc = getAgentDefaultModel()
    const serviceBound = !!(svc && typeof svc.currentSelection === 'function' && typeof svc.saveSelection === 'function')
    const currentSelection = serviceBound ? readCurrentSelection() : null
    const targetSelection = ev.targetModel
    const inSync = !!(serviceBound && targetSelection && sameModelSelection(currentSelection, targetSelection))
    const manualOverride = !!(cfg?.enabled && serviceBound && targetSelection && currentSelection && !inSync && state.lastOutcome === 'manual_override')
    return {
      enabled: !!cfg?.enabled,
      serviceBound,
      period: ev.period,
      isPeak: ev.isPeak,
      localDate: ev.localDate,
      localTime: ev.localTime,
      weekday: ev.weekday,
      holiday: ev.holiday,
      calendarExpired: ev.calendarExpired,
      reason: ev.reason,
      timezoneOffsetMinutes: ev.timezoneOffsetMinutes,
      nextTransitionAt: ev.nextTransitionAt,
      targetSelection,
      currentSelection,
      inSync,
      manualOverride,
      enforceOnDrift: !!cfg?.enforceOnDrift,
      valleyModel: cfg?.valleyModel || null,
      peakModel: cfg?.peakModel || null,
      fallbackModel: cfg?.fallbackModel || null,
      lastCheckAt: state.lastCheckAt,
      lastAppliedAt: state.lastAppliedAt,
      lastAppliedPeriod: state.lastAppliedPeriod,
      lastAppliedSelection: state.lastAppliedSelection,
      lastAppliedReason: state.lastAppliedReason,
      lastOutcome: state.lastOutcome,
      lastError: state.lastError,
    }
  }

  return { start, stop, sync, restoreFallback, onConfigChanged, onServiceReady, getStatus }
}

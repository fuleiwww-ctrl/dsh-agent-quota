// 只读峰谷视图：agent-quota 不再选择主模型，也不写默认模型。
// 路由与默认选择的唯一所有者是 dsh-flash-pool；本模块只把旧设置里的峰谷时段翻译成展示状态。
import { evaluatePeakPeriod } from './peakSchedule.js'

export function createReadOnlyScheduleView({
  getConfig,
  getAgentDefaultModel = () => null,
  now = () => Date.now(),
} = {}) {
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

  function getStatus() {
    const cfg = getConfig()
    const t = now()
    const ev = evaluatePeakPeriod(t, cfg)
    const svc = getAgentDefaultModel()
    const serviceBound = !!(svc && typeof svc.currentSelection === 'function')
    return {
      readOnly: true,
      owner: 'dsh-flash-pool',
      enabled: false,
      selectionEnabled: false,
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
      targetSelection: null,
      currentSelection: serviceBound ? readCurrentSelection() : null,
      inSync: false,
      manualOverride: false,
      enforceOnDrift: false,
      valleyModel: null,
      peakModel: null,
      fallbackModel: null,
      lastCheckAt: t,
      lastAppliedAt: null,
      lastAppliedPeriod: null,
      lastAppliedSelection: null,
      lastAppliedReason: null,
      lastOutcome: 'readonly',
      lastError: null,
    }
  }

  return { getStatus }
}

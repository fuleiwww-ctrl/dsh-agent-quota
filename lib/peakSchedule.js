// DeepSeek 官方峰谷时段规则与默认模型映射（单一真相源）。
// 宿主调度器与前端峰谷徽章/小鲸鱼共享同一份规则、时区、时段窗口与节假日表。

export const DEFAULT_TIMEZONE_OFFSET_MINUTES = 480 // 北京时间 UTC+8

export const DEFAULT_PEAK_DAYS = [1, 2, 3, 4, 5] // 周一至周五（0=周日..6=周六）

export const DEFAULT_PEAK_WINDOWS = [
  { start: '09:00', end: '12:00' },
  { start: '14:00', end: '18:00' },
]

// 2026–2027 中国法定节假日（官方规则：工作日 09:00-12:00、14:00-18:00 为峰价，其余含周末及法定节假日全天为谷价）。
// 可在 settings.json 的 defaultModelSchedule.holidays 中直接增补/维护后续年份。
export const DEFAULT_PEAK_HOLIDAYS = [
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
  '2027-01-01', '2027-01-02', '2027-01-03',
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13',
  '2027-04-03', '2027-04-04', '2027-04-05',
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
  '2027-06-09',
  '2027-09-15',
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
]

// 历史兼容点：原插件在 2026-09-25 00:00 北京时间（UTC 2026-09-24 16:00）前不按节假日免峰价。
const HOLIDAY_EFFECTIVE_UTC_MS = Date.UTC(2026, 8, 24, 16, 0, 0)

export const DEFAULT_VALLEY_MODEL = Object.freeze({
  provider: 'deepseek-account',
  model: 'deepseek-flash',
})

export const DEFAULT_PEAK_MODEL = Object.freeze({
  provider: 'openrouter',
  model: 'deepseek/deepseek-v4.1-flash-1214',
  reasoningEffort: 'high',
})

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TIME_RE = /^(\d{1,2}):(\d{2})$/
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/
const EFFORT_RE = /^[A-Za-z0-9_-]{1,32}$/

export function parseTimeMinutes(text) {
  if (typeof text !== 'string') return null
  const m = text.trim().match(TIME_RE)
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (!Number.isInteger(hh) || !Number.isInteger(mm)) return null
  if (mm < 0 || mm > 59) return null
  if (hh === 24 && mm === 0) return 1440
  if (hh < 0 || hh > 23) return null
  return hh * 60 + mm
}

export function formatMinutes(totalMin) {
  const m = Math.max(0, Math.min(1440, Math.round(totalMin)))
  const hh = Math.floor(m / 60)
  const mm = m % 60
  return String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0')
}

export function normalizeModelSelection(input, fallback) {
  const fb = fallback && typeof fallback === 'object' ? fallback : DEFAULT_VALLEY_MODEL
  const raw = input && typeof input === 'object' ? input : {}
  const provider = typeof raw.provider === 'string' && ID_RE.test(raw.provider.trim()) ? raw.provider.trim() : fb.provider
  const model = typeof raw.model === 'string' && ID_RE.test(raw.model.trim()) ? raw.model.trim() : fb.model
  const out = { provider, model }
  if (raw.reasoningEffort !== undefined) {
    if (typeof raw.reasoningEffort === 'string' && EFFORT_RE.test(raw.reasoningEffort.trim())) {
      out.reasoningEffort = raw.reasoningEffort.trim()
    }
  } else if (input === undefined && fb.reasoningEffort) {
    out.reasoningEffort = fb.reasoningEffort
  }
  return out
}

export function sameModelSelection(a, b) {
  if (!a || !b) return false
  const effA = typeof a.reasoningEffort === 'string' && a.reasoningEffort.trim() ? a.reasoningEffort.trim() : undefined
  const effB = typeof b.reasoningEffort === 'string' && b.reasoningEffort.trim() ? b.reasoningEffort.trim() : undefined
  return a.provider === b.provider && a.model === b.model && effA === effB
}

export function defaultModelScheduleConfig() {
  return {
    enabled: true,
    timezoneOffsetMinutes: DEFAULT_TIMEZONE_OFFSET_MINUTES,
    peakDays: [...DEFAULT_PEAK_DAYS],
    peakWindows: DEFAULT_PEAK_WINDOWS.map((w) => ({ start: w.start, end: w.end })),
    holidays: [...DEFAULT_PEAK_HOLIDAYS],
    extraWorkdays: [],
    valleyModel: { ...DEFAULT_VALLEY_MODEL },
    peakModel: { ...DEFAULT_PEAK_MODEL },
    fallbackModel: { ...DEFAULT_VALLEY_MODEL },
    enforceOnDrift: false,
  }
}

function normalizeDateList(list, fallback) {
  if (!Array.isArray(list)) return [...fallback]
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const s = item.trim()
    if (!DATE_RE.test(s) || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  out.sort()
  return out
}

function normalizePeakWindows(list, fallback) {
  if (!Array.isArray(list)) return fallback.map((w) => ({ start: w.start, end: w.end }))
  const parsed = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const s = parseTimeMinutes(item.start)
    const e = parseTimeMinutes(item.end)
    if (s === null || e === null || e <= s) continue
    parsed.push({ s, e })
  }
  if (!parsed.length) return fallback.map((w) => ({ start: w.start, end: w.end }))
  parsed.sort((a, b) => a.s - b.s || a.e - b.e)
  // 合并重叠或紧邻区间，防止产生无意义的零时长抖动边界。
  const merged = []
  for (const cur of parsed) {
    const prev = merged[merged.length - 1]
    if (prev && cur.s <= prev.e) prev.e = Math.max(prev.e, cur.e)
    else merged.push({ s: cur.s, e: cur.e })
  }
  return merged.map((w) => ({ start: formatMinutes(w.s), end: formatMinutes(w.e) }))
}

function normalizePeakDays(list, fallback) {
  if (!Array.isArray(list)) return [...fallback]
  const out = [...new Set(list.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b)
  return out.length ? out : [...fallback]
}

export function normalizeModelScheduleConfig(input, base = defaultModelScheduleConfig()) {
  const b = base && typeof base === 'object' ? base : defaultModelScheduleConfig()
  const s = input && typeof input === 'object' ? input : {}
  const tz = Number(s.timezoneOffsetMinutes !== undefined ? s.timezoneOffsetMinutes : b.timezoneOffsetMinutes)
  const timezoneOffsetMinutes = Number.isFinite(tz) ? Math.max(-720, Math.min(840, Math.round(tz))) : DEFAULT_TIMEZONE_OFFSET_MINUTES
  return {
    enabled: s.enabled !== undefined ? !!s.enabled : b.enabled !== false,
    timezoneOffsetMinutes,
    peakDays: normalizePeakDays(s.peakDays !== undefined ? s.peakDays : b.peakDays, DEFAULT_PEAK_DAYS),
    peakWindows: normalizePeakWindows(s.peakWindows !== undefined ? s.peakWindows : b.peakWindows, DEFAULT_PEAK_WINDOWS),
    holidays: normalizeDateList(s.holidays !== undefined ? s.holidays : b.holidays, DEFAULT_PEAK_HOLIDAYS),
    extraWorkdays: normalizeDateList(s.extraWorkdays !== undefined ? s.extraWorkdays : b.extraWorkdays, []),
    valleyModel: normalizeModelSelection(s.valleyModel !== undefined ? s.valleyModel : b.valleyModel, DEFAULT_VALLEY_MODEL),
    peakModel: normalizeModelSelection(s.peakModel !== undefined ? s.peakModel : b.peakModel, DEFAULT_PEAK_MODEL),
    fallbackModel: normalizeModelSelection(s.fallbackModel !== undefined ? s.fallbackModel : b.fallbackModel, DEFAULT_VALLEY_MODEL),
    enforceOnDrift: s.enforceOnDrift !== undefined ? !!s.enforceOnDrift : !!b.enforceOnDrift,
  }
}

function localParts(ts, offsetMinutes) {
  const local = new Date(ts + offsetMinutes * 60000)
  const year = local.getUTCFullYear()
  const month = local.getUTCMonth() + 1
  const day = local.getUTCDate()
  const weekday = local.getUTCDay()
  const hour = local.getUTCHours()
  const minute = local.getUTCMinutes()
  const second = local.getUTCSeconds()
  const dateStr = String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0')
  const timeStr = String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0')
  return { year, weekday, hour, minute, second, minuteOfDay: hour * 60 + minute, dateStr, timeStr }
}

function compileRule(schedule) {
  const cfg = normalizeModelScheduleConfig(schedule)
  const peakDaysSet = new Set(cfg.peakDays)
  const holidaySet = new Set(cfg.holidays)
  const extraWorkdaySet = new Set(cfg.extraWorkdays)
  const windows = cfg.peakWindows.map((w) => ({
    start: w.start,
    end: w.end,
    startMin: parseTimeMinutes(w.start),
    endMin: parseTimeMinutes(w.end),
  })).filter((w) => w.startMin !== null && w.endMin !== null && w.endMin > w.startMin)
  let maxHolidayYear = 0
  for (const d of cfg.holidays) {
    const y = Number(d.slice(0, 4))
    if (Number.isInteger(y) && y > maxHolidayYear) maxHolidayYear = y
  }
  return { cfg, peakDaysSet, holidaySet, extraWorkdaySet, windows, maxHolidayYear }
}

function judgeAt(ts, compiled) {
  const { cfg, peakDaysSet, holidaySet, extraWorkdaySet, windows, maxHolidayYear } = compiled
  const p = localParts(ts, cfg.timezoneOffsetMinutes)
  const holidayActive = ts >= HOLIDAY_EFFECTIVE_UTC_MS
  const isHoliday = holidayActive && holidaySet.has(p.dateStr)
  const isExtraWorkday = extraWorkdaySet.has(p.dateStr)
  const isPeakDay = isExtraWorkday || (peakDaysSet.has(p.weekday) && !isHoliday)
  const inWindow = isPeakDay && windows.some((w) => p.minuteOfDay >= w.startMin && p.minuteOfDay < w.endMin)
  const calendarExpired = maxHolidayYear > 0 && p.year > maxHolidayYear
  let reason = 'off_peak_window'
  if (isHoliday && !isExtraWorkday) reason = 'holiday'
  else if (!isPeakDay) reason = 'weekend_or_off_day'
  else if (inWindow) reason = 'peak_window'
  return {
    isPeak: inWindow,
    period: inWindow ? 'peak' : 'valley',
    localDate: p.dateStr,
    localTime: p.timeStr,
    weekday: p.weekday,
    holiday: isHoliday && !isExtraWorkday,
    calendarExpired,
    reason,
  }
}

/** 精确计算严格晚于 ts 的下一次 peak <-> valley 翻转时刻（UTC 毫秒时间戳）。 */
export function nextTransitionAfter(ts, schedule, maxDays = 16) {
  const t = Number(ts)
  if (!Number.isFinite(t)) return null
  const compiled = compileRule(schedule)
  const cur = judgeAt(t, compiled)
  const offsetMs = compiled.cfg.timezoneOffsetMinutes * 60000
  const localNowMs = t + offsetMs
  const dayMs = 86400000
  const localDayStartMs = Math.floor(localNowMs / dayMs) * dayMs

  const minuteMarks = new Set([0])
  for (const w of compiled.windows) {
    minuteMarks.add(w.startMin)
    minuteMarks.add(w.endMin)
  }
  const sortedMarks = [...minuteMarks].sort((a, b) => a - b)

  for (let d = 0; d <= maxDays; d++) {
    const baseLocal = localDayStartMs + d * dayMs
    for (const min of sortedMarks) {
      const candUtc = baseLocal + min * 60000 - offsetMs
      if (candUtc <= t) continue
      const next = judgeAt(candUtc, compiled)
      if (next.isPeak !== cur.isPeak) return candUtc
    }
  }
  return null
}

/** 评估给定时间戳下的峰谷状态、目标模型与下一次切换边界。 */
export function evaluatePeakPeriod(ts = Date.now(), schedule = defaultModelScheduleConfig()) {
  const t = Number(ts)
  const compiled = compileRule(schedule)
  if (!Number.isFinite(t)) {
    return {
      isPeak: null,
      period: 'unknown',
      localDate: null,
      localTime: null,
      weekday: null,
      holiday: false,
      calendarExpired: false,
      reason: 'invalid_time',
      targetModel: null,
      nextTransitionAt: null,
      timezoneOffsetMinutes: compiled.cfg.timezoneOffsetMinutes,
    }
  }
  const judged = judgeAt(t, compiled)
  const targetModel = judged.isPeak ? { ...compiled.cfg.peakModel } : { ...compiled.cfg.valleyModel }
  const nextTransitionAt = nextTransitionAfter(t, compiled.cfg)
  return {
    ...judged,
    targetModel,
    nextTransitionAt,
    timezoneOffsetMinutes: compiled.cfg.timezoneOffsetMinutes,
  }
}

export function formatSelectionLabel(sel) {
  if (!sel || !sel.provider || !sel.model) return '未设置'
  return sel.provider + '/' + sel.model + (sel.reasoningEffort ? ' (' + sel.reasoningEffort + ')' : '')
}

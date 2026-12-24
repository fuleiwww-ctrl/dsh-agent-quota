// 新会话峰谷默认模型调度测试：覆盖统一峰谷规则、节假日、边界计算、幂等写入、
// 启动/跨时段/休眠兜底、手动覆盖保护、不可用模型守卫、关闭恢复以及宿主 HTTP 接口联调。
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import vm from 'node:vm'
import {
  defaultModelScheduleConfig,
  evaluatePeakPeriod,
  nextTransitionAfter,
  normalizeModelScheduleConfig,
  sameModelSelection,
} from '../lib/peakSchedule.js'
import { createDefaultModelScheduler } from '../lib/defaultModelScheduler.js'
import { apply } from '../index.js'

const tmpBase = os.tmpdir()
const dir = fs.mkdtempSync(path.join(tmpBase, 'dsh-agent-quota-sched-'))
let passed = 0
const check = (cond, label) => { assert.ok(cond, label); passed++; console.log('PASS ' + label) }

// 北京时间 (UTC+8) 辅助构造器
const bjt = (isoWithoutTz) => Date.parse(isoWithoutTz + '+08:00')

function callPath(route, url, { method = 'GET', headers = {}, raw, peer } = {}) {
  return new Promise((resolve) => {
    const req = new PassThrough()
    req.method = method; req.headers = headers; req.url = url; req.socket = {}
    let status = 0, out = ''
    const res = {
      headersSent: false,
      writeHead(s) { status = s },
      end(chunk) { if (chunk) out += String(chunk); this.headersSent = true; resolve({ status, body: out ? JSON.parse(out) : null }) },
    }
    route.handler(req, res, peer)
    req.end(raw === undefined ? '' : raw)
  })
}

try {
  const def = defaultModelScheduleConfig()

  // 1. 工作日峰谷边界精确判定（2026-12-21 周一）
  check(evaluatePeakPeriod(bjt('2026-12-21T08:59:59'), def).isPeak === false, '周一 08:59:59 为谷价')
  check(evaluatePeakPeriod(bjt('2026-12-21T09:00:00'), def).isPeak === true, '周一 09:00:00 进入峰价')
  check(evaluatePeakPeriod(bjt('2026-12-21T11:59:59'), def).isPeak === true, '周一 11:59:59 仍为峰价')
  check(evaluatePeakPeriod(bjt('2026-12-21T12:00:00'), def).isPeak === false, '周一 12:00:00 午休切回谷价')
  check(evaluatePeakPeriod(bjt('2026-12-21T13:59:59'), def).isPeak === false, '周一 13:59:59 仍为谷价')
  check(evaluatePeakPeriod(bjt('2026-12-21T14:00:00'), def).isPeak === true, '周一 14:00:00 下午进入峰价')
  check(evaluatePeakPeriod(bjt('2026-12-21T17:59:59'), def).isPeak === true, '周一 17:59:59 仍为峰价')
  check(evaluatePeakPeriod(bjt('2026-12-21T18:00:00'), def).isPeak === false, '周一 18:00:00 晚间切回谷价')

  // 2. 周末与法定节假日全天谷价
  const sat = evaluatePeakPeriod(bjt('2026-12-19T10:30:00'), def)
  check(sat.isPeak === false && sat.reason === 'weekend_or_off_day', '周六 10:30 全天谷价')
  check(sat.nextTransitionAt === bjt('2026-12-21T09:00:00'), '周六 10:30 下次翻转精确指向周一 09:00')

  const natDay = evaluatePeakPeriod(bjt('2026-10-01T10:30:00'), def)
  check(natDay.isPeak === false && natDay.holiday === true && natDay.reason === 'holiday', '国庆节 2026-10-01 10:30 为节假日谷价')
  check(natDay.nextTransitionAt === bjt('2026-10-08T09:00:00'), '国庆假期下次翻转跨过 7 天精确指向 10-08 09:00')

  const spring2027 = evaluatePeakPeriod(bjt('2027-02-08T15:00:00'), def)
  check(spring2027.isPeak === false && spring2027.holiday === true, '2027 春节工作日 15:00 仍为谷价')

  // 3. 超过内置节假日年份时给出提示但不停摆
  const y2028 = evaluatePeakPeriod(bjt('2028-03-06T10:00:00'), def)
  check(y2028.isPeak === true && y2028.calendarExpired === true, '超出内置节假日年份时标记待更新但仍正常判定峰谷')

  // 4. 默认模型映射与自定义规则/节假日/时区
  const peakEv = evaluatePeakPeriod(bjt('2026-12-21T10:00:00'), def)
  check(peakEv.targetModel.provider === 'openrouter' && peakEv.targetModel.model === 'deepseek/deepseek-v4.1-flash-1214' && peakEv.targetModel.reasoningEffort === 'high', '峰价目标模型为 OpenRouter Flash 1214 High')
  const valEv = evaluatePeakPeriod(bjt('2026-12-21T22:00:00'), def)
  check(valEv.targetModel.provider === 'deepseek-account' && valEv.targetModel.model === 'deepseek-flash' && valEv.targetModel.reasoningEffort === undefined, '谷价目标模型为官方 deepseek-account/deepseek-flash')

  const customCfg = normalizeModelScheduleConfig({
    timezoneOffsetMinutes: 0,
    peakWindows: [{ start: '10:00', end: '12:00' }, { start: '11:00', end: '13:00' }],
    holidays: ['2026-12-22'],
  })
  check(customCfg.peakWindows.length === 1 && customCfg.peakWindows[0].start === '10:00' && customCfg.peakWindows[0].end === '13:00', '重叠峰价窗口自动合并避免抖动')
  check(evaluatePeakPeriod(Date.parse('2026-12-22T11:00:00Z'), customCfg).isPeak === false, '自定义时区与节假日生效')
  check(nextTransitionAfter(Date.parse('2026-12-21T11:00:00Z'), customCfg) === Date.parse('2026-12-21T13:00:00Z'), '自定义窗口精确计算下一次边界')

  // 5. 调度器：启动、幂等、跨边界、休眠兜底、手动覆盖保护、enforceOnDrift、不可用模型守卫、关闭恢复
  let fakeNow = bjt('2026-12-21T08:50:00') // 谷价
  let curSel = { provider: 'deepseek-account', model: 'deepseek-flash' }
  const writes = []
  const fakeDefaultModel = {
    currentSelection: () => ({ ...curSel }),
    async saveSelection(next) {
      writes.push({ at: fakeNow, next: { ...next } })
      curSel = { ...next }
    },
  }
  let schedCfg = defaultModelScheduleConfig()
  let available = true

  const scheduler = createDefaultModelScheduler({
    getConfig: () => schedCfg,
    getAgentDefaultModel: () => fakeDefaultModel,
    checkModelAvailable: async () => available,
    now: () => fakeNow,
    pollIntervalMs: 0,
  })

  // 5a. 启动落在谷价且已一致 -> 幂等，0 次写盘
  await scheduler.sync({ reason: 'startup' })
  check(writes.length === 0 && scheduler.getStatus().lastOutcome === 'noop' && scheduler.getStatus().inSync === true, '启动时已处于目标谷价模型：幂等零写入')

  // 5b. 跨过 09:00 进入峰价（模拟休眠唤醒后 poll 检测）
  fakeNow = bjt('2026-12-21T09:00:05')
  await scheduler.sync({ reason: 'poll' })
  check(writes.length === 1 && sameModelSelection(curSel, schedCfg.peakModel) && scheduler.getStatus().lastAppliedReason === 'boundary', '跨过 09:00 边界自动切换为 OpenRouter 峰价模型')

  // 5c. 重复触发 poll -> 幂等零写入
  await scheduler.sync({ reason: 'poll' })
  check(writes.length === 1 && scheduler.getStatus().lastOutcome === 'noop', '峰价期重复巡检完全幂等不重复写 profile')

  // 5c2. 界面重选模型时只写回 provider/model、漏了 reasoningEffort：同模型缺档不是手动换模型，巡检应自动补齐
  curSel = { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214' }
  fakeNow = bjt('2026-12-21T09:20:00')
  await scheduler.sync({ reason: 'poll' })
  check(writes.length === 2 && sameModelSelection(curSel, schedCfg.peakModel) && scheduler.getStatus().lastAppliedReason === 'effort_repair' && scheduler.getStatus().inSync === true && scheduler.getStatus().manualOverride === false, '同模型只缺 reasoningEffort 时巡检自动补齐 high 档并解除手动覆盖误判')
  await scheduler.sync({ reason: 'poll' })
  check(writes.length === 2 && scheduler.getStatus().lastOutcome === 'noop', '补齐推理档位后重复巡检完全幂等')

  // 5c3. 同模型被显式选了其它推理档位：仍视为用户手动选择，不抢写
  curSel = { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214', reasoningEffort: 'low' }
  await scheduler.sync({ reason: 'poll' })
  check(writes.length === 2 && scheduler.getStatus().manualOverride === true && scheduler.getStatus().lastOutcome === 'manual_override', '同模型显式选了其它档位时仍尊重用户选择')

  // 5d. 用户在同一峰价时段内手动切了别的模型 -> 默认尊重手动覆盖，不乱写回
  curSel = { provider: 'bigmodel', model: 'glm-5.3' }
  fakeNow = bjt('2026-12-21T09:30:00')
  await scheduler.sync({ reason: 'poll' })
  check(writes.length === 2 && scheduler.getStatus().manualOverride === true && scheduler.getStatus().lastOutcome === 'manual_override', '同一时段内用户手动切换模型时默认尊重不覆盖')

  // 5e. 开启 enforceOnDrift 后巡检会自动拉回
  schedCfg = { ...schedCfg, enforceOnDrift: true }
  await scheduler.sync({ reason: 'poll' })
  check(writes.length === 3 && sameModelSelection(curSel, schedCfg.peakModel), '开启 enforceOnDrift 后检测到漂移自动拉回当前时段默认')
  schedCfg = { ...schedCfg, enforceOnDrift: false }

  // 5f. 跨过 12:00 边界回到谷价 -> 即便此前手动切过也按新时段恢复
  curSel = { provider: 'bigmodel', model: 'glm-5.3' }
  fakeNow = bjt('2026-12-21T12:00:02')
  await scheduler.sync({ reason: 'poll' })
  check(writes.length === 4 && sameModelSelection(curSel, schedCfg.valleyModel), '跨过 12:00 边界切回官方谷价模型')

  // 5g. 目标模型不可用时不盲目写坏 profile
  available = false
  fakeNow = bjt('2026-12-21T14:00:02')
  await scheduler.sync({ reason: 'boundary' })
  check(writes.length === 4 && scheduler.getStatus().lastOutcome === 'unavailable' && !!scheduler.getStatus().lastError, '目标模型不可用时拒绝写入并记录错误')
  available = true
  await scheduler.sync({ reason: 'manual', force: true })
  check(writes.length === 5 && sameModelSelection(curSel, schedCfg.peakModel), '目标恢复可用后手动同步立即生效')

  // 5h. 关闭并恢复单一默认模型
  schedCfg = { ...schedCfg, enabled: false }
  await scheduler.restoreFallback()
  check(writes.length === 6 && sameModelSelection(curSel, schedCfg.fallbackModel) && scheduler.getStatus().lastOutcome === 'restored', '关闭调度并一键恢复单一默认模型成功')
  fakeNow = bjt('2026-12-21T14:30:00')
  await scheduler.sync({ reason: 'boundary' })
  check(writes.length === 6 && scheduler.getStatus().lastOutcome === 'paused', '关闭后不再触发任何自动写入')
  scheduler.stop()

  // 6. 宿主 HTTP 路由集成联调（保持 5 条路由不变，snapshot/settings 完整返回峰谷与调度状态）
  const routes = new Map()
  let hostNow = bjt('2026-12-21T10:15:00') // 峰价
  let hostSel = { provider: 'deepseek-account', model: 'deepseek-flash' }
  const hostWrites = []
  // 模拟宿主 HMR：重载事务里的保存会被 hmr.runExclusive() 判为嵌套事务
  const hmrExecuting = new AsyncLocalStorage()
  const fakeHmr = { executing: hmrExecuting }
  const hostDefaultModel = {
    currentSelection: () => ({ ...hostSel }),
    async saveSelection(next) {
      hostWrites.push({ ...next })
      if (hmrExecuting.getStore()) throw new Error('HMR transactions cannot be nested')
      hostSel = { ...next }
    },
  }
  const web = {
    webServer: { protocol: 'http:', register(route) { routes.set(route.path, route); return () => {} } },
    effect(fn) { fn() },
  }
  const disposers = []
  const hostCtx = {
    get(name) {
      if (name === 'hmr') return fakeHmr
      if (name === 'agentDefaultModel') return hostDefaultModel
      return undefined
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    on() {},
    inject(names, fn) {
      if (names.includes('webServer')) fn(web)
      if (names.includes('agentDefaultModel')) fn({ agentDefaultModel: hostDefaultModel, effect(f) { const d = f(); if (typeof d === 'function') disposers.push(d) } })
    },
  }
  // 宿主热重载时插件在 HMR 事务上下文里启动；默认模型/峰谷调度已归 dsh-flash-pool 独占，
  // 本插件只读：启动不得写入宿主默认模型，也不得改写宿主当前选择。
  hmrExecuting.run(true, () => {
    apply(hostCtx, { dataDir: dir, now: () => hostNow, schedulePollIntervalMs: 0, checkModelAvailable: async () => true })
  })
  // 等待异步 startup/service_ready 完成（若残留调度器会在此窗口内触发写盘）
  await new Promise((r) => setTimeout(r, 30))

  const peer = { signal: { aborted: false } }
  check(routes.size === 12 && routes.has('/api/agent-quota/fee/statistics') && routes.has('/api/agent-quota/fee/breakdown') && routes.has('/api/agent-quota/fee/records'), '宿主集成保持 12 条精确路由（含历史统计与明细查询）不回归')
  check(hostWrites.length === 0 && hostSel.provider === 'deepseek-account' && hostSel.model === 'deepseek-flash' && hostSel.reasoningEffort === undefined, '宿主启动后不再写入宿主默认模型：hostWrites.length===0 且 hostSel 保持 deepseek-account/deepseek-flash')

  const snapRes = await callPath(routes.get('/api/agent-quota/snapshot'), '/api/agent-quota/snapshot', { peer })
  const snapSched = snapRes.body && snapRes.body.defaultModelSchedule
  check(snapRes.status === 200 && snapRes.body.peakPeriod?.isPeak === true, 'snapshot 返回统一 peakPeriod（峰价时段 isPeak=true）')
  check(snapSched?.readOnly === true && snapSched.owner === 'dsh-flash-pool' && snapSched.enabled === false && snapSched.selectionEnabled === false && snapSched.inSync === false, 'snapshot.defaultModelSchedule 为只读视图：readOnly/owner=dsh-flash-pool/enabled=false/selectionEnabled=false/inSync=false')
  check(snapSched.currentSelection?.provider === 'deepseek-account' && snapSched.currentSelection?.model === 'deepseek-flash' && snapRes.body.settings?.refreshSec === 300 && snapRes.body.settings?.defaultModelSchedule?.enabled === true, '只读快照仅展示宿主当前选择，持久化配置保持原值')

  // 通过 settings 接口写入调度：scheduleAction 与 defaultModelSchedule 均应 409 schedule_readonly，且不写宿主默认模型
  const disRes = await callPath(routes.get('/api/agent-quota/settings'), '/api/agent-quota/settings', {
    method: 'POST', peer, raw: JSON.stringify({ scheduleAction: 'disableAndRestore' }),
  })
  check(disRes.status === 409 && disRes.body?.error === 'schedule_readonly' && hostWrites.length === 0 && hostSel.provider === 'deepseek-account' && hostSel.model === 'deepseek-flash', 'POST scheduleAction=disableAndRestore 返回 409 schedule_readonly，hostWrites 仍为 0 且 hostSel 未改')

  const reOnRes = await callPath(routes.get('/api/agent-quota/settings'), '/api/agent-quota/settings', {
    method: 'POST', peer, raw: JSON.stringify({ settings: { defaultModelSchedule: { enabled: true } } }),
  })
  check(reOnRes.status === 409 && reOnRes.body?.error === 'schedule_readonly' && hostWrites.length === 0 && hostSel.provider === 'deepseek-account' && hostSel.model === 'deepseek-flash', 'POST settings.defaultModelSchedule 返回 409 schedule_readonly，hostWrites 仍为 0 且 hostSel 未改')

  // 仅提交可写设置（与 client.js saveSettings 剔除 defaultModelSchedule 后的载荷一致）：200 落盘，服务端保留只读调度原值
  const writeRes = await callPath(routes.get('/api/agent-quota/settings'), '/api/agent-quota/settings', {
    method: 'POST', peer, raw: JSON.stringify({ settings: { refreshSec: 180 } }),
  })
  check(writeRes.status === 200 && writeRes.body?.ok === true && writeRes.body.settings?.refreshSec === 180 && writeRes.body.settings?.defaultModelSchedule?.enabled === true && writeRes.body.schedule?.readOnly === true && hostWrites.length === 0, '可写设置 POST 返回 200 并保留只读调度配置，hostWrites 仍为 0')

  // 7. 定时巡检的 HMR 上下文逃逸：重载事务里 start() 建出的定时器，到点后必须能真正保存
  let hmrNow = bjt('2026-12-21T08:55:00') // 谷价
  let hmrSel = { provider: 'deepseek-account', model: 'deepseek-flash' }
  const hmrWrites = []
  const hmrScheduler = createDefaultModelScheduler({
    getConfig: () => defaultModelScheduleConfig(),
    getAgentDefaultModel: () => ({
      currentSelection: () => ({ ...hmrSel }),
      async saveSelection(next) {
        if (hmrExecuting.getStore()) throw new Error('HMR transactions cannot be nested')
        hmrWrites.push({ ...next }); hmrSel = { ...next }
      },
    }),
    checkModelAvailable: async () => true,
    now: () => hmrNow,
    pollIntervalMs: 20,
    runOutsideHmrTransaction: (fn) => hmrExecuting.exit(fn),
  })
  hmrExecuting.run(true, () => hmrScheduler.start())
  await new Promise((r) => setTimeout(r, 60))
  check(hmrWrites.length === 0 && hmrScheduler.getStatus().lastOutcome === 'noop', 'HMR 上下文测试：谷价启动幂等零写入')
  hmrNow = bjt('2026-12-21T09:05:00') // 跨入峰价，等下一次定时巡检
  for (let i = 0; i < 50 && hmrWrites.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
  hmrScheduler.stop()
  check(hmrWrites.length === 1 && sameModelSelection(hmrSel, defaultModelScheduleConfig().peakModel) && hmrScheduler.getStatus().lastAppliedReason === 'boundary', 'HMR 重载上下文里创建的巡检定时器能跳出事务并完成峰价切换')

  // 8. 客户端保存设置载荷：剔除只读 defaultModelSchedule，不修改原对象，保留其它可写字段
  const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const clientSandbox = {
    window: {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console, Date, Math, URL, URLSearchParams, setTimeout, clearTimeout, setInterval, clearInterval,
  }
  clientSandbox.window = clientSandbox
  clientSandbox.window.__ModuleLoader__ = { load() {} }
  vm.runInNewContext(clientSrc, clientSandbox, { filename: 'client.js' })
  const client = clientSandbox.__AgentQuotaInternals
  const localSettings = client.clientDefaultSettings()
  localSettings.refreshSec = 600
  const beforeSchedule = JSON.stringify(localSettings.defaultModelSchedule)
  const savePayload = client.settingsWritePayload(localSettings)
  check(!Object.prototype.hasOwnProperty.call(savePayload, 'defaultModelSchedule') && savePayload.refreshSec === 600 && savePayload.enabled?.codex === true && savePayload.order?.length === localSettings.order.length && !!savePayload.alerts && !!savePayload.extraEnabled, '客户端设置写载荷剔除只读 defaultModelSchedule 并保留其余可写字段')
  check(Object.prototype.hasOwnProperty.call(localSettings, 'defaultModelSchedule') && JSON.stringify(localSettings.defaultModelSchedule) === beforeSchedule, '生成写载荷不修改本地 next 设置对象')
  check(/const payload = settingsWritePayload\(next\)/.test(clientSrc) && /body: JSON\.stringify\(\{ settings: payload \}\)/.test(clientSrc), 'saveSettings 实际使用剔除只读字段后的 payload 发送 POST')

  // 清理定时器
  for (const d of disposers) { try { d() } catch {} }
  console.log(`ALL PASS ${passed} checks`)
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}

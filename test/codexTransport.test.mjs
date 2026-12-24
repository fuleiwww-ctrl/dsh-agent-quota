// 运行：node --test test/codexTransport.test.mjs
// 2026-12-22 龙娘额度“老是过期”回归：实时通道改走 curl 直读同源用量接口，app-server 仅补明细/兜底。
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeProxy, parseWhamUsage, probe } from '../lib/adapters/codex.js'

const now = Date.parse('2026-12-22T21:00:00+08:00')
const minute = 60000
const day = 86400000
const staleAfterMs = 15 * minute

const whamRaw = {
  plan_type: 'plus',
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: { used_percent: 23.5, limit_window_seconds: 18000, reset_after_seconds: 100, reset_at: 1797958366 },
    secondary_window: { used_percent: 38, limit_window_seconds: 604800, reset_after_seconds: 200, reset_at: 1798348654 },
  },
  rate_limit_reset_credits: { available_count: 1, applicable_available_count: 0 },
  credits: { has_credits: false, unlimited: false, overage_limit_reached: false, balance: '0' },
}

const rings = (used = 23) => [
  { id: 'primary', label: '5 小时额度', kind: 'short', usedPercent: used, remainingPercent: 100 - used, windowDurationMins: 300, resetsAt: 1797958366000 },
  { id: 'secondary', label: '周额度', kind: 'long', usedPercent: 38, remainingPercent: 62, windowDurationMins: 10080, resetsAt: 1798348654000 },
]
const httpData = (overrides = {}) => ({
  channel: 'codex', source: 'live', sampledAt: now - 1000, planType: 'plus', rings: rings(23),
  resetCredits: { availableCount: 1, credits: null, observedAt: now - 1000 }, ...overrides,
})
const dated = (observedAt = now - 2 * minute) => ({ availableCount: 1, credits: [{ status: 'available', expiresAt: now + 3 * 86400000 }], observedAt })
const prevLive = (overrides = {}) => ({ channel: 'codex', source: 'live', sampledAt: now - 5 * minute, rings: rings(22), ...overrides })
const noLocal = () => null

test('代理值归一化：裸地址、带尾斜杠、Windows 注册表串与空值', () => {
  assert.equal(normalizeProxy('127.0.0.1:7892'), 'http://127.0.0.1:7892')
  assert.equal(normalizeProxy(' http://127.0.0.1:7892/ '), 'http://127.0.0.1:7892')
  assert.equal(normalizeProxy('http=127.0.0.1:7892;https=127.0.0.1:7892'), 'http://127.0.0.1:7892')
  assert.equal(normalizeProxy('socks=127.0.0.1:7892'), null)
  assert.equal(normalizeProxy(''), null)
  assert.equal(normalizeProxy(null), null)
})

test('官方用量接口 snake_case 转标准快照：窗口、重置时间（毫秒）与重置卡数量', () => {
  const snap = parseWhamUsage(whamRaw, now)
  assert.ok(snap)
  assert.equal(snap.source, 'live')
  assert.equal(snap.planType, 'plus')
  assert.equal(snap.ordinaryUsageAllowed, true)
  assert.equal(snap.sampledAt, now)
  assert.equal(snap.fetchedAt, now)
  assert.deepEqual(snap.rings.map((r) => [r.id, r.kind, r.usedPercent, r.remainingPercent, r.windowDurationMins, r.resetsAt]), [
    ['primary', 'short', 23.5, 76.5, 300, 1797958366000],
    ['secondary', 'long', 38, 62, 10080, 1798348654000],
  ])
  assert.deepEqual(snap.resetCredits, { availableCount: 1, credits: null, observedAt: now })
  assert.equal(snap.credits.hasCredits, false)
  assert.equal(parseWhamUsage({ rate_limit: {} }, now), null)
  assert.equal(parseWhamUsage(null, now), null)
})

test('HTTP 直读成功：直接产出实时读数，不依赖 app-server', async () => {
  let httpCalls = 0
  let rpcCalls = 0
  const out = await probe({ prev: undefined, now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => { httpCalls++; return { ok: true, data: httpData({ resetCredits: dated(now) }) } },
    liveLimits: async () => { rpcCalls++; return { ok: false, reason: '不应调用' } },
  })
  assert.equal(httpCalls, 1)
  assert.equal(rpcCalls, 0)
  assert.equal(out.ok, true)
  assert.equal(out.data.source, 'live')
  assert.equal(out.data.degradedReason, undefined)
  assert.equal(out.data.rings[0].usedPercent, 23)
  assert.equal(out.data.fetchedAt, now)
})

test('重置卡明细 HTTP 直读成功：更新到期时间，不再等待会超时的 app-server', async () => {
  let detailCalls = 0
  let rpcCalls = 0
  const fresh = { availableCount: 1, credits: [{ status: 'available', expiresAt: now + 4 * day }], observedAt: now }
  const out = await probe({ prev: prevLive({ resetCredits: dated(now - 10 * minute) }), now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData({ resetCredits: { availableCount: 1, credits: null, observedAt: now - 1000 } }) }),
    resetCreditDetails: async () => { detailCalls++; return { ok: true, data: fresh } },
    liveLimits: async () => { rpcCalls++; return { ok: false, reason: '已有最新明细，不应调用' } },
  })
  assert.equal(detailCalls, 1)
  assert.equal(rpcCalls, 0)
  assert.deepEqual(out.data.resetCredits, fresh, '新明细的到期时间与观测时间来自明细接口')
  assert.equal(out.data.rings[0].usedPercent, 23, '窗口额度仍采用最新 HTTP 用量响应')
})

test('重置卡明细 HTTP 失败：回退 app-server 补明细，窗口读数保持正常', async () => {
  let detailCalls = 0
  let rpcCalls = 0
  const rpcDetail = { availableCount: 1, credits: [{ status: 'available', expiresAt: now + 2 * day }], observedAt: now }
  const out = await probe({ prev: prevLive(), now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData() }),
    resetCreditDetails: async () => { detailCalls++; return { ok: false, reason: 'HTTP 503' } },
    liveLimits: async () => {
      rpcCalls++
      return { ok: true, data: { channel: 'codex', source: 'live', sampledAt: now, rings: rings(24), resetCredits: rpcDetail } }
    },
  })
  assert.equal(detailCalls, 1)
  assert.equal(rpcCalls, 1)
  assert.deepEqual(out.data.resetCredits, rpcDetail)
  assert.equal(out.ok, true)
  assert.equal(out.data.degradedReason, undefined)
})

test('重置卡明细 HTTP 直读确认数量变为 0：立即清空旧明细，不沿用旧卡', async () => {
  let rpcCalls = 0
  const prev = prevLive({ resetCredits: dated(now - 10 * minute) })
  const zero = { availableCount: 0, credits: null, observedAt: now }
  const out = await probe({ prev, now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData({ resetCredits: { availableCount: 1, credits: null, observedAt: now - 1000 } }) }),
    resetCreditDetails: async () => ({ ok: true, data: zero }),
    liveLimits: async () => { rpcCalls++; return { ok: false, reason: '不应调用' } },
  })
  assert.equal(rpcCalls, 0)
  assert.deepEqual(out.data.resetCredits, zero)
  assert.equal(out.data.rings[0].usedPercent, 23)
})

test('HTTP 只带重置卡数量时：新鲜旧明细同数量则沿用；没有明细才问 app-server', async () => {
  const prev = prevLive({ resetCredits: dated() })
  let rpcCalls = 0
  const carried = await probe({ prev, now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData() }),
    liveLimits: async () => { rpcCalls++; return { ok: false, reason: '不应调用' } },
  })
  assert.equal(rpcCalls, 0)
  assert.deepEqual(carried.data.resetCredits, prev.resetCredits)
  assert.equal(carried.data.rings[0].usedPercent, 23, '窗口读数用最新 HTTP 数据')

  let rpcCalls2 = 0
  const detailRings = rings(24)
  const withDetail = await probe({ prev: prevLive(), now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData() }),
    liveLimits: async () => { rpcCalls2++; return { ok: true, data: { channel: 'codex', source: 'live', sampledAt: now, rings: detailRings, resetCredits: dated(now) } } },
  })
  assert.equal(rpcCalls2, 1)
  assert.equal(withDetail.ok, true)
  assert.deepEqual(withDetail.data.resetCredits, dated(now))
  assert.equal(withDetail.data.rings[0].usedPercent, 24)

  const rpcFailed = await probe({ prev: prevLive(), now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData() }),
    liveLimits: async () => ({ ok: false, reason: 'app-server 偶发失败' }),
  })
  assert.equal(rpcFailed.ok, true, '补明细失败不能拖垮已成功的实时窗口读数')
  assert.equal(rpcFailed.data.rings[0].usedPercent, 23)
  assert.equal(rpcFailed.data.resetCredits.availableCount, 1)
  assert.equal(rpcFailed.data.degradedReason, undefined)

  const zeroCards = await probe({ prev, now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData({ resetCredits: { availableCount: 0, credits: null, observedAt: now } }) }),
    liveLimits: async () => { rpcCalls++; return { ok: false, reason: '不应调用' } },
  })
  assert.equal(zeroCards.data.resetCredits.availableCount, 0)
})

test('HTTP 失败回退 app-server；两者都失败时保留仍新鲜的实时样本真实采样时间并标明降级', async () => {
  const viaRpc = await probe({ prev: prevLive(), now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: false, reason: 'HTTP 502' }),
    liveLimits: async () => ({ ok: true, data: { channel: 'codex', source: 'live', sampledAt: now, rings: rings(25), resetCredits: dated(now) } }),
  })
  assert.equal(viaRpc.ok, true)
  assert.equal(viaRpc.data.rings[0].usedPercent, 25)

  const prev = prevLive()
  const carried = await probe({ prev, now, staleAfterMs }, {
    // 本地快照比实时样本旧 → 不走“本地更新直接用”的短路，才会进入实时查询与失败保留逻辑。
    readLocal: () => ({ channel: 'codex', source: 'task-event', sampledAt: now - 10 * minute, rings: rings(99) }),
    viaHttp: async () => ({ ok: false, reason: 'connect ETIMEDOUT' }),
    liveLimits: async () => ({ ok: false, reason: 'failed to fetch' }),
  })
  assert.equal(carried.ok, true)
  assert.equal(carried.data.sampledAt, prev.sampledAt, '不把旧实时样本的采样时间刷新成现在')
  assert.equal(carried.data.sampledAt, now - 5 * minute)
  assert.equal(carried.data.fetchedAt, now)
  assert.equal(carried.data.rings[0].usedPercent, 22)
  // 旧样本不能冒充实时成功：必须带降级原因（引擎据此判 stale），但采样时间仍是旧的真实时刻。
  assert.match(carried.data.degradedReason, /实时查询失败/)
  assert.match(carried.data.degradedReason, /显示最近一次实时样本/)
  assert.match(carried.data.degradedReason, /HTTP 直读：connect ETIMEDOUT/)
  assert.match(carried.data.degradedReason, /app-server：failed to fetch/)
})

test('实时全失败且实时样本已过期：才降级任务快照并注明原因；连快照都没有则报错', async () => {
  const local = { channel: 'codex', source: 'task-event', sampledAt: now - 2 * minute, rings: rings(30) }
  const degraded = await probe({ prev: prevLive({ sampledAt: now - staleAfterMs - 1 }), now, staleAfterMs, maxAgeMs: 15000 }, {
    readLocal: () => local,
    viaHttp: async () => ({ ok: false, reason: 'HTTP 502' }),
    liveLimits: async () => ({ ok: false, reason: 'failed to fetch' }),
  })
  assert.equal(degraded.ok, true)
  assert.equal(degraded.data.source, 'task-event')
  assert.equal(degraded.data.sampledAt, local.sampledAt)
  assert.match(degraded.data.degradedReason, /实时查询失败/)
  assert.match(degraded.data.degradedReason, /HTTP 直读：HTTP 502/)
  assert.match(degraded.data.degradedReason, /app-server：failed to fetch/)

  const degradedPrev = await probe({ prev: prevLive({ degradedReason: '上一次也是降级来的' }), now, staleAfterMs, maxAgeMs: 15000 }, {
    readLocal: () => local,
    viaHttp: async () => ({ ok: false, reason: 'HTTP 502' }),
    liveLimits: async () => ({ ok: false, reason: 'failed to fetch' }),
  })
  assert.equal(degradedPrev.data.source, 'task-event', '已降级的样本不能当成干净的实时样本续命')

  const failed = await probe({ prev: undefined, now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: false, reason: 'HTTP 502' }),
    liveLimits: async () => ({ ok: false, reason: 'failed to fetch' }),
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.state, 'error')
  assert.equal(failed.reason, 'failed to fetch')
})

test('forceLive 不允许旧的本地任务事件冒充实时', async () => {
  const local = { channel: 'codex', source: 'task-event', sampledAt: now - 1000, rings: rings(40) }
  let rpcCalls = 0
  const out = await probe({ prev: prevLive(), now, staleAfterMs, forceLive: true, maxAgeMs: 15000 }, {
    readLocal: () => local,
    viaHttp: async () => ({ ok: false, reason: 'HTTP 502' }),
    liveLimits: async () => { rpcCalls++; return { ok: true, data: { channel: 'codex', source: 'live', sampledAt: now, rings: rings(26) } } },
  })
  assert.equal(rpcCalls, 1)
  assert.equal(out.data.source, 'live')
  assert.equal(out.data.rings[0].usedPercent, 26)
})

test('更新的本地任务快照仍在时限内：直接用，零实时调用、不标降级', async () => {
  const local = { channel: 'codex', source: 'task-event', sampledAt: now - 1000, rings: rings(40) }
  let calls = 0
  const out = await probe({ prev: prevLive(), now, staleAfterMs, maxAgeMs: 15000 }, {
    readLocal: () => local,
    viaHttp: async () => { calls++; return { ok: true, data: httpData() } },
    liveLimits: async () => { calls++; return { ok: false, reason: '不应调用' } },
  })
  assert.equal(calls, 0)
  assert.equal(out.ok, true)
  assert.equal(out.data.source, 'task-event')
  assert.equal(out.data.rings[0].usedPercent, 40)
  assert.equal(out.data.degradedReason, undefined)
  assert.equal(out.data.fetchedAt, now)
})

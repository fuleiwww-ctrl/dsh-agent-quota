// 运行：node --test test/queryAdapterResilience.test.mjs
// 离线回归（不联网、不真起子进程）：
//   1) Codex 实时失败回退旧实时样本时必须带 degradedReason，且 sampledAt 保持旧值；
//   2) 派单传入有限 maxAgeMs 时，HTTP 用量成功后不再为重置卡明细等待 HTTP 明细或 app-server；
//   3) Antigravity 的 login --status 超时/进程失败归为可重试 error，只有明确未登录/无凭据才归 unauthenticated。
import test from 'node:test'
import assert from 'node:assert/strict'
import { probe as codexProbe } from '../lib/adapters/codex.js'
import { probe as antigravityProbe } from '../lib/adapters/antigravity.js'

const now = Date.parse('2026-12-23T14:00:00+08:00')
const minute = 60000
const day = 86400000
const staleAfterMs = 15 * minute

const rings = (used = 23) => [
  { id: 'primary', label: '5 小时额度', kind: 'short', usedPercent: used, remainingPercent: 100 - used, windowDurationMins: 300, resetsAt: 1797958366000 },
  { id: 'secondary', label: '周额度', kind: 'long', usedPercent: 38, remainingPercent: 62, windowDurationMins: 10080, resetsAt: 1798348654000 },
]
const httpData = (overrides = {}) => ({
  channel: 'codex', source: 'live', sampledAt: now - 1000, planType: 'plus', rings: rings(23),
  resetCredits: { availableCount: 1, credits: null, observedAt: now - 1000 }, ...overrides,
})
const dated = (observedAt = now - 2 * minute) => ({ availableCount: 1, credits: [{ status: 'available', expiresAt: now + 3 * day }], observedAt })
const prevLive = (overrides = {}) => ({ channel: 'codex', source: 'live', sampledAt: now - 5 * minute, rings: rings(22), ...overrides })
const noLocal = () => null

// ---------- Codex：实时失败回退旧实时样本 ----------

test('codex：HTTP 与 app-server 都失败且 prev 仍新鲜 → ok:true 带 degradedReason，sampledAt 保持旧值', async () => {
  const prev = prevLive()
  const calls = { http: 0, live: 0, detail: 0 }
  const out = await codexProbe({ prev, now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => { calls.http++; return { ok: false, reason: 'connect ETIMEDOUT' } },
    liveLimits: async () => { calls.live++; return { ok: false, reason: 'failed to fetch' } },
    resetCreditDetails: async () => { calls.detail++; return { ok: false, reason: '不应调用' } },
  })
  assert.deepEqual(calls, { http: 1, live: 1, detail: 0 })
  assert.equal(out.ok, true)
  assert.equal(out.data.source, 'live')
  assert.equal(out.data.sampledAt, prev.sampledAt, '旧实时样本的采样时间不得被改成 now')
  assert.equal(out.data.sampledAt, now - 5 * minute)
  assert.equal(out.data.fetchedAt, now)
  assert.equal(out.data.rings[0].usedPercent, 22, '回退的是上一份实时样本')
  assert.equal(typeof out.data.degradedReason, 'string')
  assert.match(out.data.degradedReason, /实时查询失败/)
  assert.match(out.data.degradedReason, /显示最近一次实时样本/)
  assert.match(out.data.degradedReason, /HTTP 直读：connect ETIMEDOUT/)
  assert.match(out.data.degradedReason, /app-server：failed to fetch/)
  assert.ok(!('degradedReason' in prev), '不得就地改写传入的 prev')
})

test('codex：实时失败且没有可用 prev/local → ok:false state:error 携带 app-server 原因', async () => {
  const out = await codexProbe({ now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: false, reason: 'HTTP 502' }),
    liveLimits: async () => ({ ok: false, reason: 'failed to fetch' }),
  })
  assert.equal(out.ok, false)
  assert.equal(out.state, 'error')
  assert.equal(out.reason, 'failed to fetch')
})

// ---------- Codex：实时成功路径不带降级标记 ----------

test('codex：HTTP 失败但 app-server 实时成功 → 新鲜实时结果，无 degradedReason', async () => {
  const out = await codexProbe({ prev: prevLive(), now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: false, reason: 'HTTP 502' }),
    liveLimits: async () => ({ ok: true, data: { channel: 'codex', source: 'live', sampledAt: now, rings: rings(25), resetCredits: dated(now) } }),
  })
  assert.equal(out.ok, true)
  assert.equal(out.data.degradedReason, undefined)
  assert.equal(out.data.source, 'live')
  assert.equal(out.data.sampledAt, now)
  assert.equal(out.data.rings[0].usedPercent, 25)
  assert.deepEqual(out.data.resetCredits, dated(now))
})

test('codex：HTTP 实时成功（未传 maxAgeMs）→ 正常新鲜结果，无 degradedReason', async () => {
  const out = await codexProbe({ prev: prevLive(), now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData({ resetCredits: dated(now) }) }),
    liveLimits: async () => ({ ok: false, reason: '不应调用' }),
  })
  assert.equal(out.ok, true)
  assert.equal(out.data.degradedReason, undefined)
  assert.equal(out.data.sampledAt, now - 1000)
  assert.equal(out.data.fetchedAt, now)
  assert.equal(out.data.rings[0].usedPercent, 23)
})

// ---------- Codex：有限 maxAgeMs（派单强刷新）不为明细阻塞 ----------

test('codex：有限 maxAgeMs + HTTP 成功且缺明细 → resetCreditDetails 与 liveLimits 均 0 次，沿用 prev 新鲜明细', async () => {
  const prev = prevLive({ resetCredits: dated(now - 2 * minute) })
  const calls = { detail: 0, live: 0 }
  const out = await codexProbe({ prev, now, staleAfterMs, maxAgeMs: 15000 }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData({ resetCredits: { availableCount: 1, credits: null, observedAt: now - 1000 } }) }),
    resetCreditDetails: async () => { calls.detail++; return { ok: true, data: dated(now) } },
    liveLimits: async () => { calls.live++; return { ok: false, reason: '不应调用' } },
  })
  assert.deepEqual(calls, { detail: 0, live: 0 }, '派单强刷新不得为重置卡明细再串行等待')
  assert.equal(out.ok, true)
  assert.equal(out.data.degradedReason, undefined)
  assert.equal(out.data.sampledAt, now - 1000, '窗口读数来自本次实时 HTTP 响应')
  assert.equal(out.data.fetchedAt, now)
  assert.equal(out.data.rings[0].usedPercent, 23)
  assert.deepEqual(out.data.resetCredits, prev.resetCredits, '沿用旧明细时保留其原始 observedAt')
  assert.equal(out.data.resetCredits.observedAt, now - 2 * minute)
})

test('codex：有限 maxAgeMs + HTTP 成功、无 prev 也无明细 → 仍立即返回窗口读数，不调用明细接口与 app-server', async () => {
  const calls = { detail: 0, live: 0 }
  const out = await codexProbe({ prev: undefined, now, staleAfterMs, maxAgeMs: 15000 }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData() }),
    resetCreditDetails: async () => { calls.detail++; return { ok: true, data: dated(now) } },
    liveLimits: async () => { calls.live++; return { ok: true, data: { channel: 'codex', source: 'live', sampledAt: now, rings: rings(24), resetCredits: dated(now) } } },
  })
  assert.deepEqual(calls, { detail: 0, live: 0 })
  assert.equal(out.ok, true)
  assert.equal(out.data.degradedReason, undefined)
  assert.equal(out.data.sampledAt, now - 1000)
  assert.equal(out.data.rings[0].usedPercent, 23)
  assert.equal(out.data.resetCredits.availableCount, 1)
  assert.equal(out.data.resetCredits.credits, null)
})

test('codex：未传 maxAgeMs 时保持旧行为 → 先尝试明细 HTTP，再按需调用 app-server', async () => {
  const calls = { detail: 0, live: 0 }
  const fresh = { availableCount: 1, credits: [{ status: 'available', expiresAt: now + 4 * day }], observedAt: now }
  const withDetail = await codexProbe({ prev: prevLive(), now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData() }),
    resetCreditDetails: async () => { calls.detail++; return { ok: true, data: fresh } },
    liveLimits: async () => { calls.live++; return { ok: false, reason: '不应调用' } },
  })
  assert.deepEqual(calls, { detail: 1, live: 0 })
  assert.equal(withDetail.ok, true)
  assert.deepEqual(withDetail.data.resetCredits, fresh)

  const calls2 = { detail: 0, live: 0 }
  const rpcDetail = { availableCount: 1, credits: [{ status: 'available', expiresAt: now + 2 * day }], observedAt: now }
  const viaRpc = await codexProbe({ prev: prevLive(), now, staleAfterMs }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: true, data: httpData() }),
    resetCreditDetails: async () => { calls2.detail++; return { ok: false, reason: 'HTTP 503' } },
    liveLimits: async () => {
      calls2.live++
      return { ok: true, data: { channel: 'codex', source: 'live', sampledAt: now, rings: rings(24), resetCredits: rpcDetail } }
    },
  })
  assert.deepEqual(calls2, { detail: 1, live: 1 })
  assert.equal(viaRpc.ok, true)
  assert.equal(viaRpc.data.degradedReason, undefined)
  assert.deepEqual(viaRpc.data.resetCredits, rpcDetail)
  assert.equal(viaRpc.data.rings[0].usedPercent, 24)
})

test('codex：有限 maxAgeMs 但 HTTP 用量失败 → app-server 兜底仍被调用', async () => {
  let liveCalls = 0
  let detailCalls = 0
  const out = await codexProbe({ prev: prevLive(), now, staleAfterMs, maxAgeMs: 15000 }, {
    readLocal: noLocal,
    viaHttp: async () => ({ ok: false, reason: 'HTTP 502' }),
    resetCreditDetails: async () => { detailCalls++; return { ok: true, data: dated(now) } },
    liveLimits: async () => {
      liveCalls++
      return { ok: true, data: { channel: 'codex', source: 'live', sampledAt: now - 200, rings: rings(26), resetCredits: dated(now) } }
    },
  })
  assert.equal(liveCalls, 1)
  assert.equal(detailCalls, 0)
  assert.equal(out.ok, true)
  assert.equal(out.data.degradedReason, undefined)
  assert.equal(out.data.sampledAt, now - 200, 'app-server 成功时沿用其返回的真实采样时间')
  assert.equal(out.data.rings[0].usedPercent, 26)
})

// ---------- Antigravity：登录态/进程失败分类（注入 fake runner，不真起子进程） ----------

const usageJson = JSON.stringify({
  status: 'SUCCESS',
  command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', description: 'Models within this group: Gemini Neon, Gemini Carbon', buckets: [
      { window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-26T10:00:00Z' },
      { window: '5h', remaining_fraction: 1, reset_time: '2026-12-23T18:00:00Z' },
    ] },
  ] } },
})

function fakeAgy(handlers) {
  const calls = []
  const run = async (binary, args) => {
    calls.push([...args])
    const key = args[0] === 'login' ? 'login' : 'usage'
    const handler = handlers[key]
    if (typeof handler === 'function') return handler(binary, args)
    return handler
  }
  return { run, calls }
}

test('antigravity：login --status 超时 → state error（可重试），不是 unauthenticated', async () => {
  const timeout = Object.assign(new Error('CLI 查询超时'), { name: 'TimeoutError' })
  const fake = fakeAgy({ login: { status: null, stdout: '', stderr: '', error: timeout } })
  const out = await antigravityProbe({ settings: {}, now }, { existsSync: () => true, run: fake.run })
  assert.equal(out.ok, false)
  assert.equal(out.state, 'error')
  assert.notEqual(out.state, 'unauthenticated')
  assert.equal(out.retryable, true)
  assert.match(out.reason, /超时/)
  assert.match(out.reason, /login --status/)
  assert.equal(fake.calls.length, 1)
  assert.deepEqual(fake.calls[0], ['login', '--status'])
})

test('antigravity：login --status 进程启动失败/非零退出 → state error（带原因、可重试）', async () => {
  const enoent = Object.assign(new Error('spawn agy.exe ENOENT'), { code: 'ENOENT' })
  const fakeSpawnFail = fakeAgy({ login: { status: null, stdout: '', stderr: '', error: enoent } })
  const spawnFail = await antigravityProbe({ settings: {}, now }, { existsSync: () => true, run: fakeSpawnFail.run })
  assert.equal(spawnFail.ok, false)
  assert.equal(spawnFail.state, 'error')
  assert.equal(spawnFail.retryable, true)
  assert.match(spawnFail.reason, /ENOENT/)
  assert.equal(fakeSpawnFail.calls.length, 1)

  const fakeExit = fakeAgy({ login: { status: 2, stdout: '', stderr: 'fatal: unexpected runtime crash', error: null } })
  const exitFail = await antigravityProbe({ settings: {}, now }, { existsSync: () => true, run: fakeExit.run })
  assert.equal(exitFail.ok, false)
  assert.equal(exitFail.state, 'error')
  assert.equal(exitFail.retryable, true)
  assert.match(exitFail.reason, /退出码 2/)
  assert.match(exitFail.reason, /unexpected runtime crash/)
  assert.equal(fakeExit.calls.length, 1)

  const fakeThrow = fakeAgy({ login: () => { throw new Error('runner exploded') } })
  const thrown = await antigravityProbe({ settings: {}, now }, { existsSync: () => true, run: fakeThrow.run })
  assert.equal(thrown.state, 'error')
  assert.equal(thrown.retryable, true)
  assert.match(thrown.reason, /runner exploded/)
})

test('antigravity：login --status 明确未登录返回值 → unauthenticated（不再调用 usage）', async () => {
  for (const login of [
    { status: 1, stdout: '', stderr: 'Not logged in. Run `agy login` to authenticate.', error: null },
    { status: 0, stdout: '{"loggedIn":false}', stderr: '', error: null },
    { status: 0, stdout: 'Not signed in', stderr: '', error: null },
    { status: 1, stdout: '', stderr: '错误：尚未登录，请先运行 agy login', error: null },
  ]) {
    const fake = fakeAgy({ login, usage: { status: 0, stdout: usageJson, stderr: '', error: null } })
    const out = await antigravityProbe({ settings: {}, now }, { existsSync: () => true, run: fake.run })
    assert.equal(out.ok, false)
    assert.equal(out.state, 'unauthenticated', JSON.stringify(login))
    assert.match(out.reason, /Antigravity 账号未登录/)
    assert.match(out.reason, /agy login/)
    assert.equal(fake.calls.length, 1, '明确未登录时不再调用 usage')
  }
})

test('antigravity：login 已登录但 usage 明确报未登录/未认证 → 仍归 unauthenticated', async () => {
  const fake = fakeAgy({
    login: { status: 0, stdout: 'Logged in as cat@example.com', stderr: '', error: null },
    usage: { status: 1, stdout: '', stderr: 'Error: not authenticated. Please run agy login.', error: null },
  })
  const out = await antigravityProbe({ settings: {}, now }, { existsSync: () => true, run: fake.run })
  assert.equal(out.ok, false)
  assert.equal(out.state, 'unauthenticated')
  assert.match(out.reason, /Antigravity 账号未登录/)
  assert.deepEqual(fake.calls, [['login', '--status'], ['usage', '--json']])

  const fakeStatus = fakeAgy({
    login: { status: 0, stdout: 'Logged in as cat@example.com', stderr: '', error: null },
    usage: { status: 0, stdout: JSON.stringify({ status: 'NOT_LOGGED_IN' }), stderr: '', error: null },
  })
  const byStatus = await antigravityProbe({ settings: {}, now }, { existsSync: () => true, run: fakeStatus.run })
  assert.equal(byStatus.ok, false)
  assert.equal(byStatus.state, 'unauthenticated')
  assert.match(byStatus.reason, /NOT_LOGGED_IN/)
})

test('antigravity：login 与 usage 正常 → 成功返回实时快照，不调用真实子进程', async () => {
  const fake = fakeAgy({
    login: { status: 0, stdout: 'Logged in as cat@example.com', stderr: '', error: null },
    usage: { status: 0, stdout: usageJson, stderr: '', error: null },
  })
  const out = await antigravityProbe({ settings: {}, now }, { existsSync: () => true, run: fake.run })
  assert.equal(out.ok, true)
  assert.equal(out.state, undefined)
  assert.equal(out.data.degradedReason, undefined)
  assert.equal(out.data.channel, 'antigravity')
  assert.equal(out.data.source, 'live')
  assert.equal(out.data.sampledAt, now)
  assert.equal(out.data.fetchedAt, now)
  assert.deepEqual(out.data.pools.map((p) => p.id), ['self'])
  assert.deepEqual(out.data.rings.map((r) => [r.id, r.remainingPercent, r.usedPercent]), [['self-5h', 100, 0], ['self-weekly', 50, 50]])
  assert.deepEqual(fake.calls, [['login', '--status'], ['usage', '--json']])
})

test('antigravity：找不到 agy.exe → missing_cli，且不执行任何子进程', async () => {
  let ran = 0
  const out = await antigravityProbe({ settings: {}, now }, { existsSync: () => false, run: async () => { ran++; return { status: 0, stdout: usageJson } } })
  assert.equal(out.ok, false)
  assert.equal(out.state, 'missing_cli')
  assert.equal(ran, 0)
})

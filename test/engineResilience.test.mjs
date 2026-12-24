// 引擎刷新韧性：单飞更强调用、路由重试参数、降级缓存保护、派单瞬时失败重试与 stop 后丢弃。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEngine } from '../lib/engine.js'

const BASE = Date.parse('2026-12-23T04:00:00+08:00')
const flush = () => new Promise((resolve) => setImmediate(resolve))
const ONLY_CODEX = { enabled: { codex: true, antigravity: false, glm: false } }
const ONLY_GLM = { enabled: { codex: false, antigravity: false, glm: true } }

function tempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-quota-${tag}-`))
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
}
function okData(now, { remaining = 80, sampledAt = now, routeAccess, degradedReason } = {}) {
  const ringId = routeAccess === 'coding' ? 'coding-5h' : routeAccess === 'package' ? 'package' : 'short'
  return {
    sampledAt,
    source: 'live',
    ...(routeAccess ? { routeAccess } : {}),
    ...(degradedReason ? { degradedReason } : {}),
    rings: [{ id: ringId, kind: 'short', remainingPercent: remaining, usedPercent: 100 - remaining, resetsAt: now + 3600e3 }],
  }
}
const okResult = (now, opts) => ({ ok: true, data: okData(now, opts) })
const readCache = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'cache.json'), 'utf8'))

test('a1) 弱后台探针在途时，refreshForDispatch 的更强调用等清理后真实重探，不复用旧结果也不死锁', { timeout: 5000 }, async () => {
  const dir = tempDir('stronger')
  const clock = { value: BASE }
  const seen = []
  let releaseWeak
  let enteredResolve
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  const adapters = {
    codex: { probe: async (ctx) => {
      seen.push({ maxAgeMs: ctx.maxAgeMs, forceLive: ctx.forceLive })
      if (seen.length === 1) {
        enteredResolve()
        await new Promise((resolve) => { releaseWeak = resolve })
        return okResult(clock.value, { sampledAt: clock.value - 60000, remaining: 10 })
      }
      return okResult(clock.value, { remaining: 90 })
    } },
  }
  const engine = createEngine({ dataDir: dir, adapters, now: () => clock.value, settings: ONLY_CODEX })
  try {
    const weak = engine.ensureRefresh('codex')
    await entered
    assert.equal(seen.length, 1)
    assert.equal(seen[0].maxAgeMs, undefined, '弱后台探针不带 maxAgeMs')
    let dispatchSettled = false
    const dispatch = engine.refreshForDispatch({ channels: ['codex'], maxAgeMs: 15000 }).then((snap) => {
      dispatchSettled = true
      return snap
    })
    await flush()
    assert.equal(dispatchSettled, false, '强调用必须等待弱探针让位后的新探针真正结束')
    assert.equal(seen.length, 1, '弱探针未结束前不得并行复用或抢先发出第二探针')
    releaseWeak()
    const [, snap] = await Promise.all([weak, dispatch])
    assert.equal(seen.length, 2, '弱探针结束并清理 inflight 后，更强调用必须真实再探一次')
    assert.equal(seen[1].maxAgeMs, 15000, '更强调用携带自身 maxAgeMs')
    const codex = snap.channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'ok')
    assert.equal(codex.quality, 'live')
    assert.equal(codex.rings[0].remainingPercent, 90, '得到的是新探针样本，不是弱探针的旧结果')
    assert.equal(codex.sampledAt, clock.value)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('a2) 弱调用与等强调用复用强在途探针，不额外 probe', { timeout: 5000 }, async () => {
  const dir = tempDir('reuse-strong')
  const clock = { value: BASE }
  const seen = []
  let releaseStrong
  let enteredResolve
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  const adapters = {
    codex: { probe: async (ctx) => {
      seen.push({ maxAgeMs: ctx.maxAgeMs, forceLive: ctx.forceLive })
      if (seen.length === 1) {
        enteredResolve()
        await new Promise((resolve) => { releaseStrong = resolve })
      }
      return okResult(clock.value, { remaining: 66 })
    } },
  }
  const engine = createEngine({ dataDir: dir, adapters, now: () => clock.value, settings: ONLY_CODEX })
  try {
    const strong = engine.ensureRefresh('codex', { force: true, maxAgeMs: 15000, manual: false })
    await entered
    const weak = engine.ensureRefresh('codex')
    const same = engine.ensureRefresh('codex', { force: true, maxAgeMs: 15000, manual: false })
    assert.equal(weak, strong, '弱调用复用同一在途 task')
    assert.equal(same, strong, '等强调用复用同一在途 task')
    await flush()
    assert.equal(seen.length, 1)
    releaseStrong()
    await Promise.all([strong, weak, same])
    assert.equal(seen.length, 1, '复用不得额外发起 probe')
    const codex = engine.getSnapshot().channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'ok')
    assert.equal(codex.rings[0].remainingPercent, 66)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

async function assertStrongerNotBlocked({ tag, strongerOptions, expect }) {
  const dir = tempDir(tag)
  const clock = { value: BASE }
  const seen = []
  let releaseWeak
  let enteredResolve
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  const adapters = {
    codex: { probe: async (ctx) => {
      seen.push({ maxAgeMs: ctx.maxAgeMs, forceLive: ctx.forceLive })
      if (seen.length === 1) {
        enteredResolve()
        await new Promise((resolve) => { releaseWeak = resolve })
        return okResult(clock.value, { remaining: 11 })
      }
      return okResult(clock.value, { remaining: 88 })
    } },
  }
  const engine = createEngine({ dataDir: dir, adapters, now: () => clock.value, settings: ONLY_CODEX })
  try {
    const weak = engine.ensureRefresh('codex')
    await entered
    const strong = engine.ensureRefresh('codex', strongerOptions)
    releaseWeak()
    await Promise.all([weak, strong])
    const snap = engine.getSnapshot()
    assert.equal(seen.length, 2, `${tag}: 更强调用必须在弱探针清理后真实再探，不能被缓存新鲜度/冷却挡住`)
    assert.equal(seen[1].maxAgeMs, expect.maxAgeMs, `${tag}: maxAgeMs 应传递`)
    assert.equal(seen[1].forceLive, expect.forceLive, `${tag}: forceLive 应传递`)
    const codex = snap.channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'ok')
    assert.equal(codex.rings[0].remainingPercent, 88)
  } finally {
    engine.stop()
    cleanup(dir)
  }
}

test('a3) 更强调用（更小 maxAgeMs / forceLive / manual force）不会被弱探针刚写入的缓存与 manual 冷却误挡', { timeout: 8000 }, async () => {
  await assertStrongerNotBlocked({ tag: 'stronger-maxage', strongerOptions: { maxAgeMs: 5000 }, expect: { maxAgeMs: 5000, forceLive: undefined } })
  await assertStrongerNotBlocked({ tag: 'stronger-forcelive', strongerOptions: { forceLive: true }, expect: { maxAgeMs: undefined, forceLive: true } })
  await assertStrongerNotBlocked({
    tag: 'stronger-manual',
    strongerOptions: { force: true, manual: true, cooldownMs: 1500, maxAgeMs: 15000 },
    expect: { maxAgeMs: 15000, forceLive: undefined },
  })
})

test('b/g) retryAfterRouteChange 保留原始 maxAgeMs/forceLive，并用新接入 preferredAccess 重探', { timeout: 5000 }, async () => {
  const dir = tempDir('route-retry')
  const clock = { value: BASE }
  const route = { value: 'package' }
  const seed = createEngine({
    dataDir: dir, now: () => clock.value, settings: ONLY_GLM,
    adapters: { glm: { probe: async () => okResult(clock.value, { remaining: 70, routeAccess: 'package' }) } },
  })
  await seed.ensureRefresh('glm', { force: true, manual: false })
  seed.stop()

  const seen = []
  let releaseFirst
  let firstEnteredResolve
  const firstEntered = new Promise((resolve) => { firstEnteredResolve = resolve })
  const adapters = {
    glm: { probe: async (ctx) => {
      seen.push({ maxAgeMs: ctx.maxAgeMs, forceLive: ctx.forceLive, preferredAccess: ctx.preferredAccess })
      if (seen.length === 1) {
        firstEnteredResolve()
        await new Promise((resolve) => { releaseFirst = resolve })
        return okResult(clock.value, { remaining: 12, routeAccess: 'package' })
      }
      const access = ctx.preferredAccess === 'coding' ? 'coding' : 'package'
      return okResult(clock.value, { remaining: access === 'coding' ? 45 : 70, routeAccess: access })
    } },
  }
  const engine = createEngine({
    dataDir: dir, now: () => clock.value, settings: ONLY_GLM, adapters,
    getRouteHint: (channel) => channel === 'glm' && route.value
      ? { providerId: route.value === 'package' ? 'bigmodel' : 'bigmodel-coding', access: route.value, source: 'test' }
      : null,
    discoverProviders: async () => ({}),
    routePollMs: 60000,
  })
  try {
    engine.start()
    await flush()
    assert.equal(seen.length, 0, '已有新鲜缓存时 start 不应额外探针')
    const first = engine.ensureRefresh('glm', { force: true, manual: false, maxAgeMs: 4321, forceLive: true })
    await firstEntered
    assert.deepEqual(seen[0], { maxAgeMs: 4321, forceLive: true, preferredAccess: 'package' })

    route.value = 'coding'
    assert.deepEqual(engine.syncRouteHints(), ['glm'])
    assert.equal(seen.length, 1, '切换瞬间不得绕过在途探针并行重复 probe')

    releaseFirst()
    await first
    // first 的旧接入结果被 generation 校验丢弃；cleanup 触发的重试探针必须保留原始 maxAgeMs/forceLive。
    await engine.ensureRefresh('glm', { force: true, manual: false, maxAgeMs: 4321, forceLive: true })
    assert.equal(seen.length, 2)
    assert.deepEqual(seen[1], { maxAgeMs: 4321, forceLive: true, preferredAccess: 'coding' })
    const glm = engine.getSnapshot().channels.find((c) => c.id === 'glm')
    assert.equal(glm.state, 'ok')
    assert.equal(glm.routeAccess, 'coding')
    assert.equal(glm.rings[0].remainingPercent, 45)
    assert.equal(readCache(dir).channels.glm.data.routeAccess, 'coding')
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('c1) 首次有效的 route hint 只建立基线：不清已有缓存、不触发强刷 probe', { timeout: 5000 }, async () => {
  const dir = tempDir('first-hint-cache')
  const clock = { value: BASE }
  const seed = createEngine({
    dataDir: dir, now: () => clock.value, settings: ONLY_GLM,
    adapters: { glm: { probe: async () => okResult(clock.value, { remaining: 73, routeAccess: 'package' }) } },
  })
  await seed.ensureRefresh('glm', { force: true, manual: false })
  seed.stop()

  const seen = []
  const adapters = {
    glm: { probe: async (ctx) => {
      seen.push(ctx.preferredAccess)
      return okResult(clock.value, { remaining: 31, routeAccess: ctx.preferredAccess === 'coding' ? 'coding' : 'package' })
    } },
  }
  const engine = createEngine({
    dataDir: dir, now: () => clock.value, settings: ONLY_GLM, adapters,
    getRouteHint: (channel) => channel === 'glm' ? { providerId: 'bigmodel-coding', access: 'coding', source: 'test' } : null,
    discoverProviders: async () => ({}),
    routePollMs: 60000,
  })
  try {
    engine.start()
    await flush()
    assert.equal(seen.length, 0, '首次 hint 不应触发强刷 probe')
    assert.deepEqual(engine.syncRouteHints(), [], '同一接入重复同步不算切换')
    assert.equal(seen.length, 0)
    const glm = engine.getSnapshot().channels.find((c) => c.id === 'glm')
    // 即使首次 hint 与缓存标注的接入不同，也不得借此清掉已有缓存或假装未加载。
    assert.equal(glm.rings.length, 1, '首次 hint 不得清缓存')
    assert.equal(glm.rings[0].remainingPercent, 73)
    assert.equal(glm.routeAccess, 'package')
    const disk = readCache(dir)
    assert.equal(disk.channels.glm.data.rings[0].remainingPercent, 73)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('c2) 首次有效 hint 晚到不会 bump generation 作废在途探针', { timeout: 5000 }, async () => {
  const dir = tempDir('first-hint-inflight')
  const clock = { value: BASE }
  const route = { value: null }
  const seen = []
  let releaseProbe
  let enteredResolve
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  const adapters = {
    glm: { probe: async (ctx) => {
      seen.push({ preferredAccess: ctx.preferredAccess })
      if (seen.length === 1) {
        enteredResolve()
        await new Promise((resolve) => { releaseProbe = resolve })
      }
      return okResult(clock.value, { remaining: 64, routeAccess: 'package' })
    } },
  }
  const engine = createEngine({
    dataDir: dir, now: () => clock.value, settings: ONLY_GLM, adapters,
    getRouteHint: (channel) => channel === 'glm' && route.value
      ? { providerId: route.value === 'package' ? 'bigmodel' : 'bigmodel-coding', access: route.value, source: 'test' }
      : null,
    discoverProviders: async () => ({}),
  })
  try {
    const probe = engine.ensureRefresh('glm', { force: true, manual: false })
    await entered
    assert.equal(seen[0].preferredAccess, undefined)
    route.value = 'coding'
    assert.deepEqual(engine.syncRouteHints(), [], '首次 hint 不是切换')
    releaseProbe()
    await probe
    assert.equal(seen.length, 1, '首次 hint 不得触发额外 probe')
    const glm = engine.getSnapshot().channels.find((c) => c.id === 'glm')
    assert.equal(glm.rings.length, 1, '在途探针结果不得因首次 hint 被 generation 校验丢弃')
    assert.equal(glm.rings[0].remainingPercent, 64)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('d1) 派单刷新瞬时失败后按注入延时重试一次并成功', { timeout: 5000 }, async () => {
  const dir = tempDir('dispatch-retry-ok')
  const clock = { value: BASE }
  const seen = []
  const adapters = {
    codex: { probe: async (ctx) => {
      seen.push({ maxAgeMs: ctx.maxAgeMs })
      if (seen.length === 1) return { ok: false, state: 'error', reason: '阿里云百炼接口请求超时' }
      return okResult(clock.value, { remaining: 77 })
    } },
  }
  const engine = createEngine({ dataDir: dir, now: () => clock.value, settings: ONLY_CODEX, adapters, retryDelayMs: 20 })
  try {
    const startedAt = Date.now()
    const snap = await engine.refreshForDispatch({ channels: ['codex'], maxAgeMs: 15000 })
    assert.equal(seen.length, 2, '瞬时失败后恰好重试一次')
    assert.ok(Date.now() - startedAt >= 10, '应等待 retryDelayMs 后再重试')
    assert.equal(seen[1].maxAgeMs, 15000, '重试保留 maxAgeMs')
    const codex = snap.channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'ok')
    assert.equal(codex.quality, 'live')
    assert.equal(codex.rings[0].remainingPercent, 77)
    assert.equal(codex.sampledAt, clock.value)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('d2) state=stale 且含瞬时 reason（HTTP 429）也重试一次；refreshForDispatch.retryDelayMs 可覆盖', { timeout: 5000 }, async () => {
  const dir = tempDir('dispatch-retry-stale')
  const clock = { value: BASE }
  const seen = []
  const adapters = {
    codex: { probe: async () => {
      seen.push(1)
      if (seen.length === 1) return { ok: false, state: 'stale', reason: 'HTTP 429 Too Many Requests' }
      return okResult(clock.value, { remaining: 72 })
    } },
  }
  const engine = createEngine({ dataDir: dir, now: () => clock.value, settings: ONLY_CODEX, adapters })
  try {
    const snap = await engine.refreshForDispatch({ channels: ['codex'], maxAgeMs: 15000, retryDelayMs: 5 })
    assert.equal(seen.length, 2)
    const codex = snap.channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'ok')
    assert.equal(codex.rings[0].remainingPercent, 72)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('d3) 两次都瞬时失败：总 attempt 最多两次，视图保持诚实 stale', { timeout: 5000 }, async () => {
  const dir = tempDir('dispatch-retry-fail-stale')
  const clock = { value: BASE }
  const seen = []
  let fail = false
  const adapters = {
    codex: { probe: async () => {
      seen.push(1)
      if (!fail) return okResult(clock.value, { remaining: 81 })
      return { ok: false, state: 'error', reason: '智谱 Coding Plan 接口返回 HTTP 502' }
    } },
  }
  const engine = createEngine({ dataDir: dir, now: () => clock.value, settings: ONLY_CODEX, adapters, retryDelayMs: 5 })
  try {
    const first = await engine.refreshForDispatch({ channels: ['codex'], maxAgeMs: 15000 })
    assert.equal(seen.length, 1)
    assert.equal(first.channels.find((c) => c.id === 'codex').state, 'ok')
    clock.value += 20000
    fail = true
    const snap = await engine.refreshForDispatch({ channels: ['codex'], maxAgeMs: 15000 })
    assert.equal(seen.length, 3, '本轮瞬时失败只允许首探 + 一次重试，共两次')
    const codex = snap.channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'stale')
    assert.equal(codex.quality, 'stale')
    assert.equal(codex.rings[0].remainingPercent, 81, '旧缓存保留但不冒充新鲜')
    assert.match(codex.reason, /HTTP 502/)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('d3b) 无历史缓存且两次瞬时失败：state/quality=error，不伪造数据', { timeout: 5000 }, async () => {
  const dir = tempDir('dispatch-retry-fail-error')
  const clock = { value: BASE }
  const seen = []
  const adapters = {
    codex: { probe: async () => {
      seen.push(1)
      return { ok: false, state: 'error', reason: '接口网络异常：ECONNRESET' }
    } },
  }
  const engine = createEngine({ dataDir: dir, now: () => clock.value, settings: ONLY_CODEX, adapters, retryDelayMs: 5 })
  try {
    const snap = await engine.refreshForDispatch({ channels: ['codex'], maxAgeMs: 15000 })
    assert.equal(seen.length, 2, '总 attempt 最多两次')
    const codex = snap.channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'error')
    assert.equal(codex.quality, 'error')
    assert.equal(codex.rings.length, 0)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('d4) 非瞬时失败（unauthenticated/unsupported/missing_cli/unconfigured/数据格式非法）只 probe 一次', { timeout: 8000 }, async () => {
  const cases = [
    { name: 'unauthenticated', result: { ok: false, state: 'unauthenticated', reason: '凭据未授权' }, expectState: 'unauthenticated' },
    { name: 'unsupported', result: { ok: false, state: 'unsupported', reason: '响应结构不完整' }, expectState: 'unsupported' },
    { name: 'missing_cli', result: { ok: false, state: 'missing_cli', reason: '找不到 agy.exe' }, expectState: 'missing_cli' },
    { name: 'unconfigured', result: { ok: false, state: 'unconfigured', reason: '未配置凭据' }, expectState: 'unconfigured' },
    { name: 'bad-json', result: { ok: false, state: 'error', reason: '接口返回的不是合法 JSON' }, expectState: 'error' },
    { name: 'empty-rings', result: { ok: true, data: { sampledAt: BASE, rings: [] } }, expectState: 'error' },
  ]
  for (const c of cases) {
    const dir = tempDir('dispatch-no-retry')
    const clock = { value: BASE }
    let probes = 0
    const adapters = { codex: { probe: async () => { probes++; return c.result } } }
    const engine = createEngine({ dataDir: dir, now: () => clock.value, settings: ONLY_CODEX, adapters, retryDelayMs: 1 })
    try {
      const snap = await engine.refreshForDispatch({ channels: ['codex'], maxAgeMs: 15000 })
      assert.equal(probes, 1, `${c.name} 不应重试`)
      const codex = snap.channels.find((ch) => ch.id === 'codex')
      assert.equal(codex.state, c.expectState, c.name)
      assert.equal(codex.rings.length, 0, c.name)
    } finally {
      engine.stop()
      cleanup(dir)
    }
  }
})

test('e1) 降级结果不覆盖同样新/更新的干净缓存；视图不假装 ok，更新鲜的降级结果才替换', { timeout: 5000 }, async () => {
  const dir = tempDir('degraded-keep-clean')
  const clock = { value: BASE }
  let mode = 'clean'
  const adapters = {
    codex: { probe: async () => {
      if (mode === 'clean') return okResult(clock.value, { sampledAt: BASE, remaining: 80 })
      if (mode === 'degraded-old') return okResult(clock.value, { sampledAt: BASE - 1000, remaining: 5, degradedReason: '实时查询失败（HTTP 502），显示最近一次实时样本' })
      if (mode === 'degraded-equal') return okResult(clock.value, { sampledAt: BASE, remaining: 6, degradedReason: '实时查询失败（超时），显示最近一次实时样本' })
      if (mode === 'degraded-new') return okResult(clock.value, { sampledAt: BASE + 5000, remaining: 55, degradedReason: '实时查询失败（网络异常），显示最近一次实时样本' })
      return okResult(clock.value, { sampledAt: BASE + 6000, remaining: 66 })
    } },
  }
  const engine = createEngine({ dataDir: dir, now: () => clock.value, settings: ONLY_CODEX, adapters })
  try {
    await engine.ensureRefresh('codex', { force: true, manual: false })
    let codex = engine.getSnapshot().channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'ok')
    assert.equal(codex.rings[0].remainingPercent, 80)

    for (const [nextMode, label] of [['degraded-old', '更旧'], ['degraded-equal', '同样新']]) {
      mode = nextMode
      await engine.ensureRefresh('codex', { force: true, manual: false })
      codex = engine.getSnapshot().channels.find((c) => c.id === 'codex')
      assert.equal(codex.state, 'stale', `${label}的降级结果必须让视图反映失败`)
      assert.equal(codex.quality, 'stale', label)
      assert.equal(codex.rings[0].remainingPercent, 80, `${label}的降级结果不得覆盖干净缓存`)
      assert.match(codex.reason, /实时查询失败/)
      const disk = readCache(dir)
      assert.equal(disk.channels.codex.data.rings[0].remainingPercent, 80, `${label}时磁盘干净缓存也不得被改写`)
      assert.equal(disk.channels.codex.data.degradedReason, undefined)
    }

    mode = 'degraded-new'
    clock.value = BASE + 5000
    await engine.ensureRefresh('codex', { force: true, manual: false })
    codex = engine.getSnapshot().channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'stale')
    assert.equal(codex.quality, 'stale')
    assert.equal(codex.rings[0].remainingPercent, 55, '比干净缓存更新的降级样本可写入但仍为 stale')
    assert.equal(readCache(dir).channels.codex.data.rings[0].remainingPercent, 55)
    assert.match(String(readCache(dir).channels.codex.data.degradedReason), /实时查询失败/)

    mode = 'clean-new'
    clock.value = BASE + 6000
    await engine.ensureRefresh('codex', { force: true, manual: false })
    codex = engine.getSnapshot().channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'ok', '成功且非降级后才恢复 ok')
    assert.equal(codex.quality, 'live')
    assert.equal(codex.rings[0].remainingPercent, 66)
    assert.equal(readCache(dir).channels.codex.data.degradedReason, undefined)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('e2) 无干净缓存时写入降级结果，但 viewChannel state/quality=stale；成功后恢复 ok', { timeout: 5000 }, async () => {
  const dir = tempDir('degraded-no-clean')
  const clock = { value: BASE }
  let mode = 'degraded'
  const adapters = {
    codex: { probe: async () => mode === 'degraded'
      ? okResult(clock.value, { remaining: 33, degradedReason: '实时查询失败（网络异常），显示最近一次任务快照' })
      : okResult(clock.value, { remaining: 66 }) },
  }
  const engine = createEngine({ dataDir: dir, now: () => clock.value, settings: ONLY_CODEX, adapters })
  try {
    await engine.ensureRefresh('codex', { force: true, manual: false })
    let codex = engine.getSnapshot().channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'stale')
    assert.equal(codex.quality, 'stale')
    assert.equal(codex.rings.length, 1)
    assert.equal(codex.rings[0].remainingPercent, 33)
    assert.match(codex.reason, /实时查询失败/)
    const disk = readCache(dir)
    assert.equal(disk.channels.codex.data.rings[0].remainingPercent, 33)
    assert.match(String(disk.channels.codex.data.degradedReason), /实时查询失败/)

    mode = 'clean'
    clock.value += 1000
    await engine.ensureRefresh('codex', { force: true, manual: false })
    codex = engine.getSnapshot().channels.find((c) => c.id === 'codex')
    assert.equal(codex.state, 'ok')
    assert.equal(codex.quality, 'live')
    assert.equal(codex.rings[0].remainingPercent, 66)
    assert.equal(readCache(dir).channels.codex.data.degradedReason, undefined)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('f1) stop 后晚到的成功结果不得写缓存或生成 cache.json', { timeout: 5000 }, async () => {
  const dir = tempDir('stopped-no-cache')
  const clock = { value: BASE }
  let releaseProbe
  let enteredResolve
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  const adapters = {
    codex: { probe: async () => {
      enteredResolve()
      await new Promise((resolve) => { releaseProbe = resolve })
      return okResult(clock.value, { remaining: 99 })
    } },
  }
  const engine = createEngine({ dataDir: dir, now: () => clock.value, settings: ONLY_CODEX, adapters })
  try {
    const probe = engine.ensureRefresh('codex', { force: true, manual: false })
    await entered
    engine.stop()
    releaseProbe()
    await probe
    assert.equal(fs.existsSync(path.join(dir, 'cache.json')), false, 'stop 后晚到结果不得 saveCache')
    assert.equal(engine.getSnapshot().channels.find((c) => c.id === 'codex').rings.length, 0)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

test('f2) stop 后晚到成功不改写已有 cache.json（内容与 mtime 不变）', { timeout: 5000 }, async () => {
  const dir = tempDir('stopped-keep-file')
  const clock = { value: BASE }
  const cachePath = path.join(dir, 'cache.json')
  const seed = createEngine({
    dataDir: dir, now: () => clock.value, settings: ONLY_CODEX,
    adapters: { codex: { probe: async () => okResult(clock.value, { remaining: 41 }) } },
  })
  await seed.ensureRefresh('codex', { force: true, manual: false })
  seed.stop()
  const beforeText = fs.readFileSync(cachePath, 'utf8')
  const beforeMtime = fs.statSync(cachePath).mtimeMs

  let releaseProbe
  let enteredResolve
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  const adapters = {
    codex: { probe: async () => {
      enteredResolve()
      await new Promise((resolve) => { releaseProbe = resolve })
      return okResult(clock.value + 30000, { remaining: 99 })
    } },
  }
  const engine = createEngine({ dataDir: dir, now: () => clock.value, settings: ONLY_CODEX, adapters })
  try {
    const probe = engine.ensureRefresh('codex', { force: true, manual: false })
    await entered
    engine.stop()
    releaseProbe()
    await probe
    assert.equal(fs.readFileSync(cachePath, 'utf8'), beforeText, 'stop 后不得改写已有缓存内容')
    assert.equal(fs.statSync(cachePath).mtimeMs, beforeMtime, 'stop 后不得触发写盘')
    assert.equal(readCache(dir).channels.codex.data.rings[0].remainingPercent, 41)
  } finally {
    engine.stop()
    cleanup(dir)
  }
})

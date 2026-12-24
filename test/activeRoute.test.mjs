// 当前接入感知：切换同一厂商的不同计费接入时，立即换用对应凭据、接口与缓存。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createActiveRouteTracker, resolveProviderAccess } from '../lib/activeRoute.js'
import { createEngine } from '../lib/engine.js'
import { probe as probeGlm } from '../lib/adapters/glm.js'
import { probe as probeKimi } from '../lib/adapters/kimi.js'
import { probe as probeDeepseek } from '../lib/adapters/deepseek.js'

const NOW = 1797870000000
const clock = (frame = 'start') => ({ agent: { session: { id: 'sid', requestHeader: () => ({ config: { provider: 'bigmodel-coding', model: 'glm-5.3' } }) } }, frame: { type: frame } })

test('接入分类：按真实 provider id / 配置识别产品，不按模型名猜测；聚合商不归到直连厂商', () => {
  assert.equal(resolveProviderAccess('bigmodel'), 'package')
  assert.equal(resolveProviderAccess('bigmodel-coding'), 'coding')
  assert.equal(resolveProviderAccess('zai-coding-plan'), 'coding')
  assert.equal(resolveProviderAccess('zai', { baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4' }), 'coding')
  assert.equal(resolveProviderAccess('kimi-coding'), 'coding')
  assert.equal(resolveProviderAccess('moonshot'), 'moonshot')
  assert.equal(resolveProviderAccess('deepseek-account'), 'account')
  assert.equal(resolveProviderAccess('deepseek-official'), 'official')
  assert.equal(resolveProviderAccess('openrouter'), null)
  assert.equal(resolveProviderAccess('openai-codex'), null)
})

test('活动路由：真实调用立即生效；默认选择变化也跟随；非起始帧与无关厂商不误切换', () => {
  const tracker = createActiveRouteTracker({ now: () => NOW })
  tracker.noteDefault({ provider: 'bigmodel', model: 'glm-5.3' })
  assert.equal(tracker.resolve('glm').access, 'package')
  tracker.noteDefault({ provider: 'bigmodel', model: 'glm-5.4' })
  assert.equal(tracker.resolve('glm').access, 'package', '只换模型、不换 provider 不应改写接入')
  assert.equal(tracker.onAssistantStream(clock('delta')), null)
  const actual = tracker.onAssistantStream(clock())
  assert.equal(actual.access, 'coding')
  assert.equal(tracker.resolve('glm').source, 'actual-call')
  tracker.noteDefault({ provider: 'deepseek-account', model: 'deepseek-chat' })
  assert.equal(tracker.resolve('glm').access, 'coding', '主模型切到别家不会清掉 GLM 上次真实接入')
  assert.equal(tracker.resolve('deepseek').access, 'account')
  tracker.noteDefault({ provider: 'bigmodel', model: 'glm-5.3' })
  assert.equal(tracker.resolve('glm').access, 'package', '默认模型随后明确改回资源包 provider 时应跟随')
  assert.equal(tracker.resolve('glm').source, 'default-selection')
})

test('活动路由：启动基线不覆盖先到的真实会话路由', () => {
  const tracker = createActiveRouteTracker({ now: () => NOW })
  tracker.onAssistantStream(clock())
  // 子会话经编程套餐调用；全局默认模型则是资源包。第一次读到默认值只建立基线。
  tracker.noteDefault({ provider: 'bigmodel', model: 'glm-5.3' })
  tracker.noteDefault({ provider: 'bigmodel', model: 'glm-5.3' })
  assert.equal(tracker.resolve('glm').access, 'coding')
  assert.equal(tracker.resolve('glm').source, 'actual-call')
  // 之后默认侧真的换了同一 provider 下的模型，也要按新的默认选择切回资源包。
  tracker.noteDefault({ provider: 'bigmodel', model: 'glm-5.4' })
  assert.equal(tracker.resolve('glm').access, 'package')
  assert.equal(tracker.resolve('glm').source, 'default-selection')
})

test('活动路由：启动默认是聚合商时，之后可识别的默认变化仍立即生效', () => {
  const tracker = createActiveRouteTracker({ now: () => NOW })
  assert.equal(tracker.noteDefault({ provider: 'openrouter', model: 'vendor/model' }), null)
  tracker.onAssistantStream(clock())
  tracker.noteDefault({ provider: 'bigmodel', model: 'glm-5.3' })
  assert.equal(tracker.resolve('glm').access, 'package')
  assert.equal(tracker.resolve('glm').source, 'default-selection')
})

test('活动路由：同厂商默认模型切到聚合商再切回，不被上次供应商缓存挡住', () => {
  const tracker = createActiveRouteTracker({ now: () => NOW })
  tracker.noteDefault({ provider: 'bigmodel', model: 'glm-5.3' })
  tracker.noteDefault({ provider: 'openrouter', model: 'vendor/model' })
  assert.equal(tracker.resolve('glm').access, 'package')
  tracker.noteDefault({ provider: 'bigmodel-coding', model: 'glm-5.4' })
  assert.equal(tracker.resolve('glm').access, 'coding')
  tracker.onAssistantStream(clock())
  tracker.noteDefault({ provider: 'bigmodel', model: 'glm-5.3' })
  assert.equal(tracker.resolve('glm').access, 'package')
  assert.equal(tracker.resolve('glm').source, 'default-selection')
})

const codingSnapshot = (now) => ({ ok: true, data: { channel: 'glm', sampledAt: now, fetchedAt: now, source: 'live', planType: 'glm-coding', productKind: 'subscription', apiKind: 'coding-plan-quota', routeAccess: 'coding', rings: [{ id: 'coding-5h', kind: 'short', remainingPercent: 44, usedPercent: 56 }] } })
const packageSnapshot = (now) => ({ ok: true, data: { channel: 'glm', sampledAt: now, fetchedAt: now, source: 'live', planType: 'token-package', productKind: 'resource-package', apiKind: 'token-accounts', routeAccess: 'package', rings: [{ id: 'package', kind: 'package', remainingPercent: 76, usedPercent: 24 }] } })

function fixtureEngine({ route, adapters, dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-route-')), discoverProviders = async () => ({}) }) {
  const engine = createEngine({
    dataDir, now: () => NOW, adapters, discoverProviders, routePollMs: 60000,
    settings: { enabled: { codex: false, antigravity: false, glm: true } },
    getRouteHint: (channel) => channel === 'glm' && route.value ? { providerId: route.value === 'package' ? 'bigmodel' : 'bigmodel-coding', access: route.value, source: 'test' } : null,
  })
  return { engine, dataDir }
}

test('引擎：资源包切订阅，旧值立即消失并按新接入采集；不等待 300 秒缓存周期', async () => {
  const route = { value: 'package' }
  const calls = []
  const adapters = { glm: { probe: async (ctx) => { calls.push({ access: ctx.preferredAccess, provider: ctx.preferredProviderId, implementation: ctx.preferredAccess, owner: 'real-adapter' }); return ctx.preferredAccess === 'package' ? packageSnapshot(NOW) : codingSnapshot(NOW) } } }
  const { engine, dataDir } = fixtureEngine({ route, adapters })
  try {
    engine.start()
    await engine.ensureRefresh('glm', { force: true })
    let glm = engine.getSnapshot().channels.find((c) => c.id === 'glm')
    assert.equal(glm.routeAccess, 'package')
    assert.equal(glm.rings[0].id, 'package')
    route.value = 'coding'
    assert.deepEqual(engine.syncRouteHints(), ['glm'])
    glm = engine.getSnapshot().channels.find((c) => c.id === 'glm')
    assert.equal(glm.rings.length, 0, '切换瞬间不得把资源包余量继续显示成订阅额度')
    assert.equal(glm.state, 'loading')
    await engine.ensureRefresh('glm', { force: true })
    glm = engine.getSnapshot().channels.find((c) => c.id === 'glm')
    assert.equal(glm.routeAccess, 'coding')
    assert.equal(glm.rings[0].id, 'coding-5h')
    assert.equal(glm.rings[0].remainingPercent, 44)
    // tick 的后台弱探针先跑；显式 force 调用更强，按新单飞契约等弱探针结束后会真实再探一次。
    assert.deepEqual(calls.map((c) => c.access), ['package', 'package', 'coding'])
    assert.equal(calls[2].provider, 'bigmodel-coding')
    assert.equal(fs.existsSync(path.join(dataDir, 'cache.json')), true)
  } finally { engine.stop(); fs.rmSync(dataDir, { recursive: true, force: true }) }
})

test('引擎：切到新接入后采集失败只报新接入的错误，不用旧接入数值兜底', async () => {
  const route = { value: 'package' }
  const adapters = { glm: { probe: async (ctx) => ctx.preferredAccess === 'package' ? packageSnapshot(NOW) : { ok: false, state: 'unauthenticated', reason: '订阅凭据无效' } } }
  const { engine, dataDir } = fixtureEngine({ route, adapters })
  try {
    engine.start()
    await engine.ensureRefresh('glm', { force: true })
    route.value = 'coding'
    engine.syncRouteHints()
    await engine.ensureRefresh('glm', { force: true })
    const glm = engine.getSnapshot().channels.find((c) => c.id === 'glm')
    assert.equal(glm.state, 'unauthenticated')
    assert.match(glm.reason, /订阅凭据无效/)
    assert.equal(glm.rings.length, 0)
    assert.equal(glm.routeAccess, undefined)
  } finally { engine.stop(); fs.rmSync(dataDir, { recursive: true, force: true }) }
})

test('引擎：切换时没有缓存也立刻采集新接入，不等定时轮询', async () => {
  const route = { value: 'package' }
  const calls = []
  const adapters = { glm: { probe: async (ctx) => {
    calls.push(ctx.preferredAccess)
    if (ctx.preferredAccess === 'package') return { ok: false, state: 'unauthenticated', reason: '资源包凭据失效' }
    return codingSnapshot(NOW)
  } } }
  const { engine, dataDir } = fixtureEngine({ route, adapters })
  try {
    engine.start()
    await engine.ensureRefresh('glm', { force: true })
    assert.equal(engine.getSnapshot().channels.find((c) => c.id === 'glm').state, 'unauthenticated')
    route.value = 'coding'
    assert.deepEqual(engine.syncRouteHints(), ['glm'])
    await engine.ensureRefresh('glm')
    const glm = engine.getSnapshot().channels.find((c) => c.id === 'glm')
    assert.equal(glm.state, 'ok')
    assert.equal(glm.routeAccess, 'coding')
    assert.equal(glm.rings[0].id, 'coding-5h')
    // 初始包样本由后台弱探针与显式更强 force 各采一次，切换后再采新接入。
    assert.deepEqual(calls, ['package', 'package', 'coding'])
  } finally { engine.stop(); fs.rmSync(dataDir, { recursive: true, force: true }) }
})

test('引擎：切到无路由信号后清掉旧接入，不继续展示或回退旧接入缓存', async () => {
  const route = { value: 'package' }
  const calls = []
  const adapters = { glm: { probe: async (ctx) => { calls.push(ctx.preferredAccess); return packageSnapshot(NOW) } } }
  const { engine, dataDir } = fixtureEngine({ route, adapters })
  try {
    engine.start()
    await engine.ensureRefresh('glm', { force: true })
    route.value = null
    assert.deepEqual(engine.syncRouteHints(), ['glm'])
    const glm = engine.getSnapshot().channels.find((c) => c.id === 'glm')
    assert.equal(glm.rings.length, 0)
    assert.equal(glm.routeAccess, undefined)
  } finally { engine.stop(); fs.rmSync(dataDir, { recursive: true, force: true }) }
})

test('引擎：切换时在途的旧接入请求作废，即使之后又切回去也重新采集正确接入', async () => {
  const route = { value: 'package' }
  const calls = []
  let releaseCoding
  const adapters = { glm: { probe: async (ctx) => {
    calls.push(ctx.preferredAccess)
    if (ctx.preferredAccess === 'coding') return await new Promise((resolve) => { releaseCoding = () => resolve(codingSnapshot(NOW)) })
    return packageSnapshot(NOW)
  } } }
  const { engine, dataDir } = fixtureEngine({ route, adapters })
  try {
    engine.start()
    await engine.ensureRefresh('glm', { force: true })
    route.value = 'coding'
    engine.syncRouteHints()
    const stale = engine.ensureRefresh('glm', { force: true })
    assert.equal(engine.getSnapshot().channels.find((c) => c.id === 'glm').rings.length, 0)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(typeof releaseCoding, 'function')
    route.value = 'package'
    engine.syncRouteHints()
    releaseCoding()
    await stale
    await new Promise((resolve) => setImmediate(resolve))
    await engine.ensureRefresh('glm', { force: true })
    const glm = engine.getSnapshot().channels.find((c) => c.id === 'glm')
    assert.equal(glm.routeAccess, 'package')
    assert.equal(glm.rings[0].id, 'package')
    // 初始仍是后台弱探针 + 显式 force 两次；随后订阅探针在途作废，切回后只允许资源包探针落盘。
    assert.deepEqual(calls.slice(0, 4), ['package', 'package', 'coding', 'package'])
    assert.ok(calls.slice(3).every((access) => access === 'package'), '在途的订阅响应不得写入资源包缓存，须重新查资源包')
  } finally { engine.stop(); fs.rmSync(dataDir, { recursive: true, force: true }) }
})

test('GLM 严格按当前接入：订阅有余额也不拿它顶替当前资源包；零额度/报错时订阅不偷偷回退资源包', async () => {
  const keys = { BIGMODEL_CODING_API_KEY: 'fixture-coding', BIGMODEL_API_KEY: 'fixture-legacy' }
  const packageBody = { rows: [{ status: 'EFFECTIVE', suitableModel: 'glm-5.3', consumeType: 'TOKENS', tokensMagnitude: 1000000, availableBalance: 760000 }] }
  const codingBody = { code: 200, data: { level: 'lite', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 2000, currentValue: 1000, remaining: 1000 }] } }
  const makeFetch = (mode, calls) => async (url, init) => {
    calls.push({ path: new URL(String(url)).pathname, auth: init.headers.Authorization })
    if (mode === 'fail' && String(url).includes('/quota/limit')) return { status: 500, ok: false, json: async () => ({}) }
    return { status: 200, ok: true, json: async () => String(url).includes('/quota/limit') ? codingBody : packageBody }
  }
  let calls = []
  let res = await probeGlm({ now: NOW, readCredential: (n) => keys[n] || null, fetchImpl: makeFetch('ok', calls), preferredAccess: 'package' })
  assert.deepEqual(calls.map((c) => c.path), ['/api/biz/tokenAccounts/list/my'])
  assert.equal(calls[0].auth, 'Bearer fixture-legacy')
  assert.equal(res.ok, true)
  assert.equal(res.data.routeAccess, 'package')
  assert.equal(res.data.planType, 'token-package')
  assert.equal(res.data.rings[0].remainingPercent, 76)

  calls = []
  res = await probeGlm({ now: NOW, readCredential: (n) => keys[n] || null, fetchImpl: makeFetch('ok', calls), preferredAccess: 'coding' })
  assert.deepEqual(calls.map((c) => c.path), ['/api/monitor/usage/quota/limit'])
  assert.equal(res.ok, true)
  assert.equal(res.data.routeAccess, 'coding')
  assert.equal(res.data.planType, 'glm-coding')

  calls = []
  res = await probeGlm({ now: NOW, readCredential: (n) => keys[n] || null, fetchImpl: makeFetch('fail', calls), preferredAccess: 'coding' })
  assert.deepEqual(calls.map((c) => c.path), ['/api/monitor/usage/quota/limit'])
  assert.equal(res.ok, false, '订阅请求失败时保留订阅错误，不改用仍可用但当前未选的资源包')
  assert.equal(res.state, 'error')

  calls = []
  res = await probeGlm({ now: NOW, readCredential: () => null, fetchImpl: makeFetch('ok', calls), preferredAccess: 'coding' })
  assert.equal(res.ok, false)
  assert.equal(res.state, 'unauthenticated')
  assert.equal(calls.length, 0)
})

test('GLM 按宿主真实配置的 provider 取对应凭据，密钥只在服务端传给适配器', async () => {
  const calls = []
  const identity = { routes: [
    { providerId: 'bigmodel', apiKeyEnv: 'BIGMODEL_API_KEY', apiKey: 'fixture-host-package' },
    { providerId: 'bigmodel-coding', apiKeyEnv: 'BIGMODEL_CODING_API_KEY', apiKey: 'fixture-host-coding' },
  ] }
  const legacyBody = { rows: [{ status: 'EFFECTIVE', suitableModel: 'glm-5.3', consumeType: 'TOKENS', tokensMagnitude: 1000000, availableBalance: 500000 }] }
  const res = await probeGlm({ now: NOW, identity, preferredAccess: 'package', preferredProviderId: 'bigmodel', readCredential: () => null, fetchImpl: async (url, init) => { calls.push({ url: String(url), auth: init.headers.Authorization }); return { status: 200, ok: true, json: async () => legacyBody } } })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://open.bigmodel.cn/api/biz/tokenAccounts/list/my')
  assert.equal(calls[0].auth, 'Bearer fixture-host-package')
  assert.equal(res.ok, true)
  assert.equal(JSON.stringify(res.data).includes('fixture-host'), false)
})

const okJson = (body) => ({ status: 200, ok: true, json: async () => body })
test('Kimi 严格按当前接入：编程订阅只查额度，Moonshot 只查余额，不混算、不互相兜底', async () => {
  const identity = { coding: { apiKey: 'fixture-kimi-code' }, moonshot: { apiKey: 'fixture-moonshot' } }
  const codingBody = { usages: { limit_5h: { used_ratio: 0.25, reset_time: '2026-12-22T00:00:00Z' } } }
  const moonshotBody = { data: { available_balance: 12.5, currency: 'CNY' } }
  let calls = []
  let res = await probeKimi({ now: NOW, identity, preferredAccess: 'coding', fetchImpl: async (url) => { calls.push(String(url)); return okJson(codingBody) } })
  assert.equal(calls.length, 1)
  assert.match(calls[0], /api\.kimi\.com\/coding\/v1\/usages/)
  assert.equal(res.ok, true)
  assert.equal(res.data.routeAccess, 'coding')
  assert.equal(res.data.balance, undefined)
  assert.equal(res.data.rings.some((r) => r.id === 'balance'), false)

  calls = []
  res = await probeKimi({ now: NOW, identity, preferredAccess: 'moonshot', fetchImpl: async (url) => { calls.push(String(url)); return okJson(moonshotBody) } })
  assert.equal(calls.length, 1)
  assert.match(calls[0], /api\.moonshot\.cn\/v1\/users\/me\/balance/)
  assert.equal(res.ok, true)
  assert.equal(res.data.routeAccess, 'moonshot')
  assert.equal(res.data.rings.length, 1)
  assert.equal(res.data.rings[0].id, 'balance')

  calls = []
  res = await probeKimi({ now: NOW, identity, preferredAccess: 'coding', fetchImpl: async (url) => { calls.push(String(url)); return { status: 401, ok: false, json: async () => ({}) } } })
  assert.equal(res.ok, false)
  assert.equal(res.state, 'unauthenticated')
  assert.deepEqual(calls, ['https://api.kimi.com/coding/v1/usages'])
})

test('DeepSeek 按当前接入只查账号或官方 API，不交叉兜底', async () => {
  const calls = []
  const balanceService = { getOfficialBalance: async (opts) => {
    calls.push(opts)
    const account = opts?.preferredProvider === 'deepseek-account'
    return { available: true, source: account ? 'host-account' : 'official-api', currency: 'CNY', totalBalance: account ? 88 : 20, isAvailable: true, updatedAt: NOW }
  } }
  let res = await probeDeepseek({ now: NOW, identity: { detected: true }, balanceService, preferredAccess: 'account' })
  assert.deepEqual(calls[0], { preferredProvider: 'deepseek-account', onlyPreferred: true })
  assert.equal(res.ok, true)
  assert.equal(res.data.routeAccess, 'account')
  assert.equal(res.data.planType, 'deepseek-account')
  assert.equal(res.data.rings[0].balanceAmount, 88)
  res = await probeDeepseek({ now: NOW, identity: { detected: true }, balanceService, preferredAccess: 'official' })
  assert.deepEqual(calls[1], { preferredProvider: 'deepseek-official', onlyPreferred: true })
  assert.equal(res.data.routeAccess, 'official')
  assert.equal(res.data.planType, 'deepseek-official')
  assert.equal(res.data.rings[0].balanceAmount, 20)
})

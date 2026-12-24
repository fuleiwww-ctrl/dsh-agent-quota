// OpenCode Go 订阅制 / Zen API 按量计费：适配器、发现、引擎与界面路由的离线回归测试。
// 运行：node --test test/opencode.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

import * as opencode from '../lib/adapters/opencode.js'
import { discoverProviderIdentities } from '../lib/providerDiscovery.js'
import { createEngine } from '../lib/engine.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NOW = 1798000000000
const USAGE = {
  usage: {
    rolling: { status: 'ok', percent: 45, resetsAt: '2026-12-23T05:00:00Z' },
    weekly: { status: 'ok', percent: 20, resetsAt: '2026-12-29T00:00:00Z' },
    monthly: { status: 'ok', percent: 10, resetsAt: '2027-01-01T00:00:00Z' },
  },
}
const GO_ID = { detected: true, detectedVia: ['opencode.json'], go: { apiKey: 'sk-go-test', baseURL: 'https://opencode.ai/inference/go/openai/v1' }, api: { apiKey: 'sk-zen-test', baseURL: 'https://opencode.ai/zen/v1' } }
const API_ID = { detected: true, detectedVia: ['OPENCODE_ZEN_API_KEY'], go: null, api: { apiKey: 'sk-zen-test', baseURL: 'https://opencode.ai/zen/v1' } }

function mockResp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => (typeof body === 'function' ? body() : body),
    text: async () => JSON.stringify(body),
  }
}

function loadClientRuntime() {
  let mod = null
  const sandbox = {
    window: {
      __ModuleLoader__: { load(m) { mod = m } },
      addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800,
    },
    console, Date, Math, URL, URLSearchParams,
    localStorage: { getItem() { return null }, setItem() {} },
  }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
  const internals = sandbox.window.__AgentQuotaInternals
  const fakeReact = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true) }
    },
    useRef(v) { return { current: v } },
    useState(v) { return [v, () => {}] },
    useEffect() {},
  }
  mod.factory((id) => (id === 'react' ? fakeReact : null))
  return internals
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return }
  visit(node)
  if (node.children) walk(node.children, visit)
}

function findAll(node, pred) {
  const out = []
  walk(node, (n) => { if (n && typeof n === 'object' && n.type && pred(n)) out.push(n) })
  return out
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children)
  return ''
}

const hasClass = (name) => (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes(name)
const settings = (api) => api.normalizeClientSettings(api.clientDefaultSettings())

const SNAP_GO = {
  id: 'opencode', name: 'OpenCode', quality: 'ok', state: 'ok', enabled: true, detected: true, extra: true,
  dataMode: 'quota', billingMode: 'subscription', billingLabel: '订阅制 · Go', planLabel: 'OpenCode Go', planType: 'opencode-go',
  sourceLabel: 'OpenCode Go 官方用量接口实时读取', sampledAt: NOW, source: 'live',
  rings: [
    { id: 'opencode-5h', label: '5 小时窗口', kind: 'short', windowMinutes: 300, usedPercent: 45, remainingPercent: 55, percentBasis: 'official', resetsAt: Date.parse('2026-12-23T05:00:00Z'), expiresAt: null, status: 'ok' },
    { id: 'opencode-weekly', label: '周窗口', kind: 'long', windowMinutes: 10080, usedPercent: 20, remainingPercent: 80, percentBasis: 'official', resetsAt: Date.parse('2026-12-29T00:00:00Z'), expiresAt: null, status: 'ok' },
    { id: 'opencode-monthly', label: '月窗口', kind: 'long', windowMinutes: 43200, usedPercent: 10, remainingPercent: 90, percentBasis: 'official', resetsAt: Date.parse('2027-01-01T00:00:00Z'), expiresAt: null, status: 'ok' },
  ],
}
const SNAP_API = {
  id: 'opencode', name: 'OpenCode', quality: 'ok', state: 'ok', enabled: true, detected: true, extra: true,
  dataMode: 'api-billing', billingMode: 'api', billingLabel: 'API 按量', planLabel: 'OpenCode Zen', planType: 'opencode-zen',
  sourceLabel: 'OpenCode Zen · API 按量计费', sampledAt: NOW, source: 'live',
  rings: [{ id: 'opencode-api-billing', label: '计费方式', kind: 'api-billing', percentBasis: 'none', remainingPercent: null, usedPercent: null, resetsAt: null, expiresAt: null }],
}

test('OpenCode：用量地址从推理基址正确换算，不把鉴权带到别的站', () => {
  assert.equal(opencode.buildOpenCodeUsageUrl('https://opencode.ai/inference/go/openai/v1'), 'https://opencode.ai/inference/go/v1/usage')
  assert.equal(opencode.buildOpenCodeUsageUrl('https://opencode.ai/inference/go/openai/v1/'), 'https://opencode.ai/inference/go/v1/usage')
  assert.equal(opencode.buildOpenCodeUsageUrl('https://opencode.ai/zen/go/v1'), 'https://opencode.ai/zen/go/v1/usage')
  assert.equal(opencode.buildOpenCodeUsageUrl('https://opencode.ai/zen/go'), 'https://opencode.ai/zen/go/v1/usage')
  assert.equal(opencode.buildOpenCodeUsageUrl('https://opencode.ai/zen/go/v1?x=1#frag'), 'https://opencode.ai/zen/go/v1/usage')
})

test('OpenCode：官方 percent 是已用百分比，转换为剩余百分比并保留原始已用值', () => {
  const parsed = opencode.parseOpenCodeUsage(USAGE)
  assert.equal(parsed.rings.length, 3)
  assert.deepEqual(parsed.rings.map((r) => r.id), ['opencode-5h', 'opencode-weekly', 'opencode-monthly'])
  assert.deepEqual(parsed.rings.map((r) => r.kind), ['short', 'long', 'long'])
  assert.deepEqual(parsed.rings.map((r) => r.windowMinutes), [300, 10080, 43200])
  assert.deepEqual(parsed.rings.map((r) => r.usedPercent), [45, 20, 10])
  assert.deepEqual(parsed.rings.map((r) => r.remainingPercent), [55, 80, 90])
  assert.equal(parsed.rings[0].percentBasis, 'official')
  assert.equal(parsed.rings[0].resetsAt, Date.parse('2026-12-23T05:00:00Z'))
  assert.equal(parsed.rings[0].expiresAt, null)
  assert.equal(parsed.rings[0].limited, undefined)

  const edge = opencode.parseOpenCodeUsage({ usage: { rolling: { status: 'rate-limited', percent: 100, resetsAt: 1798003600 }, weekly: { percent: 0, reset_at: 1798000000000 }, monthly: null } })
  assert.equal(edge.rings.length, 2, '缺失的窗口不补 0')
  assert.equal(edge.rings[0].limited, true)
  assert.equal(edge.rings[0].remainingPercent, 0)
  assert.equal(edge.rings[0].resetsAt, 1798003600000)
  assert.equal(edge.rings[1].remainingPercent, 100)
  assert.equal(edge.rings[1].usedPercent, 0)
  assert.equal(edge.rings[1].resetsAt, 1798000000000)
  assert.equal(opencode.parseOpenCodeUsage({ usage: {} }), null)
  assert.equal(opencode.parseOpenCodeUsage(null), null)
})

test('OpenCode Go 订阅制：只读官方 usage，带 Bearer 鉴权，输出三窗口与订阅标记', async () => {
  const calls = []
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return mockResp(200, USAGE) }
  const r = await opencode.probe({ identity: GO_ID, fetchImpl, now: NOW })
  assert.equal(r.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://opencode.ai/inference/go/v1/usage')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-go-test')
  assert.equal(r.data.billingMode, 'subscription')
  assert.equal(r.data.dataMode, 'quota')
  assert.equal(r.data.planType, 'opencode-go')
  assert.equal(r.data.routeAccess, 'go')
  assert.equal(r.data.source, 'live')
  assert.equal(r.data.sampledAt, NOW)
  assert.equal(r.data.rings.length, 3)
  assert.equal(r.data.rings[0].usedPercent, 45)
  assert.equal(r.data.rings[0].remainingPercent, 55)
  assert.ok(!JSON.stringify(r.data).includes('sk-go-test'), '快照不携带密钥')
})

test('OpenCode Zen API 按量：不发网络请求、不伪造百分比；按路由选择计费口径', async () => {
  let called = 0
  const fetchImpl = async () => { called++; return mockResp(200, USAGE) }
  const onlyApi = await opencode.probe({ identity: API_ID, fetchImpl, now: NOW })
  assert.equal(onlyApi.ok, true)
  assert.equal(called, 0)
  assert.equal(onlyApi.data.billingMode, 'api')
  assert.equal(onlyApi.data.dataMode, 'api-billing')
  assert.equal(onlyApi.data.planType, 'opencode-zen')
  assert.equal(onlyApi.data.rings[0].kind, 'api-billing')
  assert.equal(onlyApi.data.rings[0].remainingPercent, null)
  assert.equal(onlyApi.data.rings[0].usedPercent, null)

  const pickApi = await opencode.probe({ identity: GO_ID, fetchImpl, preferredAccess: 'api', now: NOW })
  assert.equal(pickApi.ok, true)
  assert.equal(pickApi.data.billingMode, 'api')
  assert.equal(called, 0)

  const pickGo = await opencode.probe({ identity: GO_ID, fetchImpl, preferredAccess: 'go', now: NOW })
  assert.equal(pickGo.data.billingMode, 'subscription')
  assert.equal(called, 1)

  const onlyGo = await opencode.probe({ identity: { ...GO_ID, api: null }, fetchImpl, preferredAccess: 'api', now: NOW })
  assert.equal(onlyGo.ok, false)
  assert.equal(onlyGo.state, 'unconfigured')

  const none = await opencode.probe({ identity: { detected: false }, fetchImpl, now: NOW })
  assert.equal(none.ok, false)
  assert.equal(none.state, 'unconfigured')
  assert.equal(called, 1)
})

test('OpenCode Zen Console 余额：解析 microCents、固定官方 host、只带 Console 会话不泄露', async () => {
  assert.deepEqual(opencode.parseOpenCodeConsoleBalance({ balanceMicroCents: '123450000', availableMicroCents: '999000000', currency: 'USD' }), { microCents: '123450000', amount: 1.2345, currency: 'USD' })
  assert.deepEqual(opencode.parseOpenCodeConsoleBalance({ data: { balanceMicroCents: '100000000' } }), { microCents: '100000000', amount: 1, currency: 'USD' })
  assert.equal(opencode.parseOpenCodeConsoleBalance({ balanceMicroCents: '-25000000' }).amount, -0.25)
  assert.equal(opencode.parseOpenCodeConsoleBalance({ balanceMicroCents: '12.5' }), null)
  assert.equal(opencode.parseOpenCodeConsoleBalance({ balanceMicroCents: '999999999999999999999' }), null)
  assert.equal(opencode.parseOpenCodeConsoleBalance({ availableMicroCents: '100000000' }), null, 'availableMicroCents 不是钱包余额，不能顶替')
  assert.equal(opencode.parseOpenCodeConsoleBalance(null), null)

  const consoleCred = { session: 'console-session-secret', orgId: 'org-workspace-1' }
  const calls = []
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return mockResp(200, { balanceMicroCents: '123450000', availableMicroCents: '999000000', currency: 'USD' }) }
  const r = await opencode.probe({ identity: { ...API_ID, console: consoleCred }, fetchImpl, preferredAccess: 'api', now: NOW })
  assert.equal(r.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://opencode.ai/console/api/billing/status')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.Cookie, '__Host-console_session=console-session-secret')
  assert.equal(calls[0].init.headers['x-org-id'], 'org-workspace-1')
  assert.equal(calls[0].init.headers.Authorization, undefined, 'Console 会话不能误当推理 API Key')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(r.data.dataMode, 'balance')
  assert.equal(r.data.billingMode, 'api')
  assert.equal(r.data.routeAccess, 'api')
  assert.equal(r.data.planType, 'opencode-zen')
  assert.equal(r.data.balance.amount, 1.2345)
  assert.equal(r.data.balance.currency, 'USD')
  assert.equal(r.data.balance.percentBasis, 'amount-only')
  assert.equal(r.data.rings.length, 1)
  assert.equal(r.data.rings[0].kind, 'balance')
  assert.equal(r.data.rings[0].balanceAmount, 1.2345)
  assert.equal(r.data.rings[0].remainingPercent, null)
  assert.equal(r.data.rings[0].usedPercent, null)
  assert.ok(!JSON.stringify(r).includes('console-session-secret'), '快照不携带会话')
  assert.ok(!JSON.stringify(r).includes('org-workspace-1'), '快照不携带工作区 ID')

  const prefixed = await opencode.probe({ identity: { ...API_ID, console: { session: '__Host-console_session=already-prefixed', orgId: 'org-2' } }, fetchImpl, now: NOW })
  assert.equal(prefixed.ok, true)
  assert.equal(calls[1].init.headers.Cookie, '__Host-console_session=already-prefixed')

  const fallback = await opencode.probe({ identity: { ...API_ID, console: consoleCred }, fetchImpl: async () => mockResp(401, {}), now: NOW })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.data.dataMode, 'api-billing')
  assert.match(fallback.data.note, /Console 余额读取失败/)
  assert.match(fallback.data.note, /HTTP 401/)
  assert.ok(!JSON.stringify(fallback).includes('console-session-secret'))

  // Go 订阅路由优先时绝不把 Console 会话拿去读余额；即使同时配置 Zen Key 也一样。
  let consoleCalled = false
  const goFirst = await opencode.probe({ identity: { ...GO_ID, console: consoleCred }, fetchImpl: async (url) => { if (String(url).includes('/console/')) consoleCalled = true; return mockResp(200, USAGE) }, now: NOW })
  assert.equal(goFirst.data.routeAccess, 'go')
  assert.equal(consoleCalled, false)
})

test('OpenCode Go 异常路径：未授权、限流、缺字段、网络错误均如实降级且不泄露密钥', async () => {
  const unauth = await opencode.probe({ identity: GO_ID, fetchImpl: async () => mockResp(401, {}), now: NOW })
  assert.equal(unauth.ok, false)
  assert.equal(unauth.state, 'unauthenticated')
  assert.ok(!unauth.reason.includes('sk-go-test'))
  const limited = await opencode.probe({ identity: GO_ID, fetchImpl: async () => mockResp(429, {}), now: NOW })
  assert.equal(limited.state, 'error')
  assert.match(limited.reason, /429/)
  const bad = await opencode.probe({ identity: GO_ID, fetchImpl: async () => mockResp(200, { usage: {} }), now: NOW })
  assert.equal(bad.ok, false)
  assert.equal(bad.state, 'unsupported')
  const net = await opencode.probe({ identity: GO_ID, fetchImpl: async () => { throw new Error('ECONNRESET sk-go-test') }, now: NOW })
  assert.equal(net.ok, false)
  assert.equal(net.state, 'error')
  assert.ok(!net.reason.includes('sk-go-test'))
  const http = await opencode.probe({ identity: { detected: true, go: { apiKey: 'sk-go-test', baseURL: 'http://opencode.ai/inference/go' } }, fetchImpl: async () => mockResp(200, USAGE), now: NOW })
  assert.equal(http.ok, false, '非测试模式拒绝明文 HTTP 基址')
})

test('自动发现：宿主 opencode-go 路由归订阅制，独立 Zen 路由归 API 按量，未配置时不误报', async () => {
  const providers = []
  const config = {}
  const creds = {}
  const fakeCtx = {
    get(name) {
      if (name === 'llm') return { listConfigurableProviders: () => providers }
      if (name === 'settings') return { describe: () => [{ ns: 'llm', value: config }] }
      if (name === 'credentials') return { resolve: async (ref) => (creds[typeof ref === 'string' ? ref : ref?.name] ? { value: creds[typeof ref === 'string' ? ref : ref?.name] } : null) }
      return null
    },
  }
  providers.push({ provider: 'opencode-go', settingsNs: 'llm', settingsPath: ['opencodeGo'] }, { provider: 'opencode', settingsNs: 'llm', settingsPath: ['opencodeZen'] })
  config.opencodeGo = { apiKeyEnv: 'REF_GO', baseURL: 'https://opencode.ai/inference/go/openai/v1' }
  config.opencodeZen = { apiKeyEnv: 'REF_ZEN', baseURL: 'https://opencode.ai/zen/v1' }
  creds.REF_GO = 'sk-go-host'
  creds.REF_ZEN = 'sk-zen-host'
  const both = await discoverProviderIdentities(fakeCtx, { readCredentialFn: () => null, getDeepSeekAccountService: () => null, env: {} })
  assert.equal(both.opencode.detected, true)
  assert.equal(both.opencode.go.apiKey, 'sk-go-host')
  assert.equal(both.opencode.go.baseURL, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(both.opencode.go.sourceRef, 'REF_GO')
  assert.equal(both.opencode.api.apiKey, 'sk-zen-host')
  assert.equal(both.opencode.api.baseURL, 'https://opencode.ai/zen/v1')
  assert.ok(both.opencode.detectedVia.length >= 2)

  delete creds.REF_GO
  const zenOnly = await discoverProviderIdentities(fakeCtx, { readCredentialFn: () => null, getDeepSeekAccountService: () => null, env: {} })
  assert.equal(zenOnly.opencode.detected, true)
  assert.equal(zenOnly.opencode.go, null)
  assert.equal(zenOnly.opencode.api.apiKey, 'sk-zen-host')

  delete creds.REF_ZEN
  const none = await discoverProviderIdentities(fakeCtx, { readCredentialFn: () => null, getDeepSeekAccountService: () => null, env: {} })
  assert.equal(none.opencode.detected, false)
  assert.deepEqual(none.opencode.detectedVia, [])
})

test('自动发现：可选 Console 会话 + 工作区 ID 能单独用于读取 Zen 余额，缺工作区 ID 不启用', async () => {
  const found = await discoverProviderIdentities({}, {
    readCredentialFn: () => null,
    getDeepSeekAccountService: () => null,
    env: { OPENCODE_CONSOLE_COOKIE: 'console-session-discovery', OPENCODE_CONSOLE_ORG_ID: 'org-discovery' },
  })
  assert.equal(found.opencode.go, null)
  assert.equal(found.opencode.api, null)
  assert.equal(found.opencode.detected, true)
  assert.equal(found.opencode.console.session, 'console-session-discovery')
  assert.equal(found.opencode.console.orgId, 'org-discovery')
  assert.ok(found.opencode.detectedVia.includes('OPENCODE_CONSOLE_COOKIE'))

  const noOrg = await discoverProviderIdentities({}, {
    readCredentialFn: () => null,
    getDeepSeekAccountService: () => null,
    env: { OPENCODE_CONSOLE_COOKIE: 'console-session-without-org' },
  })
  assert.equal(noOrg.opencode.detected, false)
  assert.equal(noOrg.opencode.console, null)
})

test('引擎集成：OpenCode Go 进入统一额度快照，替换模型提供方位置即可选择', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-aq-opencode-'))
  let seen = null
  const engine = createEngine({
    dataDir: dir,
    discoverProviders: async () => ({
      kimi: { detected: false, detectedVia: [], coding: null, moonshot: null },
      grok: { detected: false, detectedVia: [], management: null, api: null },
      qwen: { detected: false, detectedVia: [], dashscope: null },
      deepseek: { detected: false, detectedVia: [], hasOfficialKey: false, hasHostAccount: false },
      opencode: GO_ID,
    }),
    fetchImpl: async (url, init) => { if (String(url).includes('opencode.ai')) seen = { url, init }; return mockResp(200, USAGE) },
  })
  try {
    const snap = await engine.refreshNow()
    const oc = snap.extras.find((c) => c.id === 'opencode')
    assert.ok(oc, '快照含 opencode')
    assert.equal(oc.detected, true)
    assert.equal(oc.state, 'ok')
    assert.equal(oc.dataMode, 'quota')
    assert.equal(oc.billingMode, 'subscription')
    assert.equal(oc.billingLabel, '订阅制 · Go')
    assert.equal(oc.planLabel, 'OpenCode Go')
    assert.equal(oc.rings.length, 3)
    assert.equal(oc.rings[0].id, 'opencode-5h')
    assert.equal(oc.rings[0].windowMinutes, 300)
    assert.equal(oc.rings[0].usedPercent, 45)
    assert.equal(oc.rings[0].remainingPercent, 55)
    assert.equal(seen.url, 'https://opencode.ai/inference/go/v1/usage')
    assert.ok(snap.detectedProviders.includes('opencode'))
    assert.ok(Array.isArray(snap.settings.order))

    const api = loadClientRuntime()
    const targets = api.buildSwitchTargets(snap.channels.concat(snap.extras), snap.settings)
    const target = targets.find((t) => t.key === 'opencode')
    assert.ok(target, 'OpenCode 出现在可替换的模型提供方菜单')
    assert.match(target.sub, /订阅制/)
    assert.match(target.sub, /45%/)
    const bindings = ['codex', 'antigravity:self', 'glm', 'kimi']
    const replaced = api.assignSlotTarget(bindings, 0, 'opencode')
    assert.deepEqual([...replaced], ['opencode', 'antigravity:self', 'glm', 'kimi'], '可占据任意槽位')
    const swapped = api.assignSlotTarget(['codex', 'opencode', 'glm', 'kimi'], 0, 'opencode')
    assert.deepEqual([...swapped], ['opencode', 'codex', 'glm', 'kimi'], '已在别处的目标改为交换位置')
  } finally {
    engine.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('引擎集成：只有 Zen Key 时快照为 API 按量占位且不联网、不出现虚假百分比', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-aq-opencode-api-'))
  let fetched = 0
  const engine = createEngine({
    dataDir: dir,
    discoverProviders: async () => ({
      kimi: { detected: false, detectedVia: [], coding: null, moonshot: null },
      grok: { detected: false, detectedVia: [], management: null, api: null },
      qwen: { detected: false, detectedVia: [], dashscope: null },
      deepseek: { detected: false, detectedVia: [], hasOfficialKey: false, hasHostAccount: false },
      opencode: API_ID,
    }),
    fetchImpl: async (url) => { if (String(url).includes('opencode.ai')) fetched++; return mockResp(200, USAGE) },
  })
  try {
    const snap = await engine.refreshNow()
    const oc = snap.extras.find((c) => c.id === 'opencode')
    assert.equal(oc.state, 'ok')
    assert.equal(oc.dataMode, 'api-billing')
    assert.equal(oc.billingMode, 'api')
    assert.equal(oc.billingLabel, 'API 按量')
    assert.equal(oc.planLabel, 'OpenCode Zen')
    assert.equal(oc.rings.length, 1)
    assert.equal(oc.rings[0].kind, 'api-billing')
    assert.equal(oc.rings[0].remainingPercent, null)
    assert.equal(fetched, 0)
    const api = loadClientRuntime()
    const target = api.buildSwitchTargets(snap.channels.concat(snap.extras), snap.settings).find((t) => t.key === 'opencode')
    assert.ok(target)
    assert.match(target.sub, /API 按量/)
  } finally {
    engine.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('引擎集成：Console 会话读到 Zen 余额后进入统一余额快照，正余额保留真实金额与可用状态', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-aq-opencode-balance-'))
  let seen = null
  const identity = { detected: true, detectedVia: ['OPENCODE_CONSOLE_COOKIE'], go: null, api: null, console: { session: 'engine-console-secret', orgId: 'org-engine' } }
  const engine = createEngine({
    dataDir: dir,
    discoverProviders: async () => ({
      kimi: { detected: false, detectedVia: [], coding: null, moonshot: null },
      grok: { detected: false, detectedVia: [], management: null, api: null },
      qwen: { detected: false, detectedVia: [], dashscope: null },
      deepseek: { detected: false, detectedVia: [], hasOfficialKey: false, hasHostAccount: false },
      opencode: identity,
    }),
    fetchImpl: async (url, init) => {
      if (String(url).includes('/console/api/billing/status')) {
        seen = { url, init }
        return mockResp(200, { balanceMicroCents: '87650000', currency: 'USD' })
      }
      return mockResp(503, {})
    },
  })
  try {
    const snap = await engine.refreshNow()
    const oc = snap.extras.find((c) => c.id === 'opencode')
    assert.ok(oc)
    assert.ok(seen, '只通过 Console 会话也能取余额')
    assert.equal(seen.url, 'https://opencode.ai/console/api/billing/status')
    assert.equal(seen.init.headers['x-org-id'], 'org-engine')
    assert.equal(oc.state, 'ok')
    assert.equal(oc.dataMode, 'balance')
    assert.equal(oc.billingMode, 'api')
    assert.equal(oc.billingLabel, 'API 按量')
    assert.equal(oc.planLabel, 'OpenCode Zen')
    assert.equal(oc.balance.amount, 0.8765)
    assert.equal(oc.balance.currency, 'USD')
    assert.equal(oc.rings.length, 1)
    assert.equal(oc.rings[0].kind, 'balance')
    assert.equal(oc.rings[0].balanceAmount, 0.8765)
    assert.equal(oc.rings[0].percentBasis, 'amount-only')
    assert.equal(oc.rings[0].remainingPercent, null)
    assert.ok(!JSON.stringify(oc).includes('engine-console-secret'))

    const client = loadClientRuntime()
    const gauge = client.Gauge({ ch: oc, settings: snap.settings, now: Date.now(), route: { provider: 'opencode', model: 'glm-5', sessionId: 's1' } })
    const status = findAll(gauge, hasClass('aq-statustext'))
    assert.equal(status.length, 1)
    assert.equal(textOf(status[0]), '$0.88')
    const track = findAll(gauge, (n) => n.type === 'circle' && Number(n.props.r) === 50)[0]
    assert.notEqual(track.props.stroke, '#4d607c')
    assert.equal(track.props.strokeDasharray, undefined)
  } finally {
    engine.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('客户端：OpenCode 指向 DeepSeek 家族美术，计费标签区分订阅制与 API 按量', () => {
  const api = loadClientRuntime()
  assert.equal(api.resolveProviderCharacter('opencode'), 'opencode')
  assert.equal(api.resolveProviderCharacter('opencode-go'), 'opencode')
  assert.equal(api.resolveProviderCharacter('opencode-zen'), 'opencode')
  assert.equal(api.providerAvatar('opencode', 'healthy'), api.providerAvatar('deepseek', 'healthy'))
  assert.equal(api.chibiAvatar('opencode', 'strained'), api.providerAvatar('deepseek', 'strained'))
  assert.equal(api.footerHealthyAvatar('opencode'), api.footerHealthyAvatar('deepseek'))
  assert.equal(api.resolveFooterAvatarVendor('opencode-go', null, 'deepseek-v4.1-flash'), 'deepseek')
  assert.equal(api.feeProviderInfo('opencode-go').label, 'OpenCode Go')
  assert.equal(api.feeProviderInfo('opencode-go').badge, '订阅制')
  assert.equal(api.feeProviderInfo('opencode').badge, 'API 按量')
  assert.equal(api.feeProviderInfo('opencode-zen').badge, 'API 按量')
  assert.equal(api.isOfficialFeeProvider('opencode-go'), false)
  assert.equal(api.CHANNEL_STYLE.opencode.icon, 'opencode')
})

test('客户端仪表：Go 只画 5 小时与周两个圆环且不写副标题；API 按量正余额用正常颜色显示金额', () => {
  const api = loadClientRuntime()
  const s = settings(api)
  const now = NOW
  const go = api.Gauge({ ch: SNAP_GO, settings: s, now, route: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 's1' } })
  const arcs = findAll(go, hasClass('aq-arc'))
  assert.equal(arcs.length, 2, '月额度不参与圆环；常规只画 5 小时与周')
  assert.deepEqual(arcs.map((a) => Number(a.props.r)), [50, 42.5])
  assert.deepEqual(arcs.map((a) => String(a.props.strokeDasharray).split(' ')[0]), ['55', '80'])
  assert.equal(findAll(go, hasClass('aq-statustext')).length, 0, '订阅制只保留圆环，不写 Go 订阅 · 模型')
  assert.ok(!textOf(go).includes('Go 订阅'))
  assert.ok(!textOf(go).includes('deepseek-v4.1-flash'))

  const goKimi = api.Gauge({ ch: SNAP_GO, settings: s, now, route: { provider: 'opencode-go', model: 'kimi-k2.6', sessionId: 's1' } })
  assert.equal(findAll(goKimi, hasClass('aq-statustext')).length, 0)
  assert.ok(!textOf(goKimi).includes('kimi-k2.6'))

  const apiG = api.Gauge({ ch: SNAP_API, settings: s, now, route: { provider: 'opencode', model: 'glm-5', sessionId: 's2' } })
  assert.equal(findAll(apiG, hasClass('aq-arc')).length, 0, 'API 按量没有官方订阅窗口，不画百分比弧')
  const apiStatus = findAll(apiG, hasClass('aq-statustext'))
  assert.equal(apiStatus.length, 1)
  assert.equal(textOf(apiStatus[0]), 'API 按量', '未配置余额读取时只标明计费方式，不写模型副标题')
  const flags = findAll(apiG, hasClass('aq-flag'))
  assert.ok(flags.every((f) => textOf(f) !== '未知'), 'API 按量显示为明确计费方式，不标未知额度')
  const apiTrack = findAll(apiG, (n) => n.type === 'circle' && Number(n.props.r) === 50)[0]
  assert.ok(apiTrack)
  assert.notEqual(apiTrack.props.stroke, '#4d607c', '确认在用的 API 按量不用灰色示意')
  assert.equal(apiTrack.props.strokeDasharray, undefined)
  assert.equal(apiTrack.props.opacity, 1)

  const SNAP_BAL = {
    ...SNAP_API, dataMode: 'balance', quality: 'ok', state: 'ok',
    balance: { currency: 'USD', amount: 12.34, percentBasis: 'amount-only' },
    rings: [{ id: 'opencode-zen-balance', label: 'OpenCode Zen 余额', kind: 'balance', currency: 'USD', balanceAmount: 12.34, percentBasis: 'amount-only', remainingPercent: null, usedPercent: null, resetsAt: null, expiresAt: null }],
  }
  const balG = api.Gauge({ ch: SNAP_BAL, settings: s, now, route: { provider: 'opencode', model: 'glm-5', sessionId: 's2' } })
  const balStatus = findAll(balG, hasClass('aq-statustext'))
  assert.equal(balStatus.length, 1)
  assert.equal(textOf(balStatus[0]), '$12.34', '按量余额像官方渠道一样显示金额，不写模型副标题')
  assert.ok(!textOf(balStatus[0]).includes('glm-5'))
  const balTrack = findAll(balG, (n) => n.type === 'circle' && Number(n.props.r) === 50)[0]
  assert.ok(balTrack)
  assert.notEqual(balTrack.props.stroke, '#4d607c', '正常可用的余额不能画成灰环')
  assert.notEqual(balTrack.props.stroke, '#303e54')
  assert.equal(balTrack.props.strokeDasharray, undefined)
  assert.equal(balTrack.props.strokeWidth, 5.5)
  assert.equal(balTrack.props.opacity, 1)
  assert.notEqual(balG.props.style['--hue'], 'transparent')
  assert.equal(balG.props['data-mood'], 'calm')
  assert.match(balG.props['aria-label'], /\$12\.34/)
  assert.ok(!/未知|状态未知/.test(balG.props['aria-label']))
  assert.equal(findAll(balG, hasClass('aq-flag')).length, 0)

  const zeroG = api.Gauge({ ch: { ...SNAP_BAL, rings: [{ ...SNAP_BAL.rings[0], balanceAmount: 0 }], balance: { ...SNAP_BAL.balance, amount: 0 } }, settings: s, now, route: { provider: 'opencode', model: 'glm-5', sessionId: 's2' } })
  const zeroTrack = findAll(zeroG, (n) => n.type === 'circle' && Number(n.props.r) === 50)[0]
  assert.equal(zeroTrack.props.stroke, '#4d607c', '余额确为零才回到低余额灰色')
  assert.equal(zeroTrack.props.strokeDasharray, '3 6')
  assert.equal(zeroTrack.props.opacity, 0.48)
})

test('客户端底栏：Go 订阅把「本会话费用」换成 5 小时窗口已用百分比；Zen API 按量仍按会话费用估算', () => {
  const api = loadClientRuntime()
  const s = settings(api)
  const routeGo = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 's1' }
  const feeGo = { feeKind: 'usage-cost', provider: 'opencode-go', sessionId: 's1', sessionTokens: 12345, requests: 7 }
  const bar = api.FeeBar({ fee: feeGo, peak: null, avatar: '', menuOpen: false, compactDual: false, route: routeGo, orInfo: null, allChannels: [SNAP_GO], settings: s })
  assert.equal(bar.type, 'footer')
  assert.equal(bar.props['data-fee-kind'], 'subscription-window')
  assert.equal(bar.props['data-fee-provider'], 'opencode-go')
  assert.equal(bar.props['data-opencode-mode'], 'go')
  assert.equal(bar.props['data-billing-mode'], 'subscription')
  assert.equal(bar.props['data-fee-unavailable'], undefined)
  const agent = findAll(bar, hasClass('aq-agent'))[0]
  assert.ok(agent)
  const aria = agent.props['aria-label']
  assert.match(aria, /OpenCode Go/)
  assert.match(aria, /订阅制/)
  assert.match(aria, /deepseek-v4\.1-flash/)
  assert.match(aria, /已用 45%/)
  assert.match(aria, /剩余 55%/)
  const meta = findAll(bar, hasClass('aq-agent-meta'))[0]
  assert.match(textOf(meta), /OpenCode Go/)
  assert.match(textOf(meta), /订阅制/)
  assert.match(textOf(meta), /deepseek-v4\.1-flash/)
  assert.equal(findAll(meta, hasClass('aq-oc-model'))[0].props.title, '当前模型：deepseek-v4.1-flash')
  const stats = findAll(bar, hasClass('aq-stat'))
  assert.equal(stats.length, 3)
  assert.deepEqual(stats.map((st) => textOf(st.children[0])), ['5小时已用', '本会话用量', '请求次数'])
  assert.equal(textOf(stats[0].children[1]), '45%')
  assert.match(textOf(stats[1]), /1\.2 万/)
  assert.equal(textOf(stats[2].children[1]), '7')
  const footerText = textOf(bar)
  assert.ok(!footerText.includes('本会话费用'), '订阅制不再显示本会话费用')
  assert.ok(!footerText.includes('¥') && !footerText.includes('$'), '订阅制不混入金额')
  const avatar = findAll(bar, hasClass('aq-fee-avatar'))[0]
  assert.equal(avatar.type, 'img')
  assert.equal(avatar.props['data-avatar-vendor'], 'deepseek')
  assert.equal(avatar.props['data-avatar-model'], 'deepseek-v4.1-flash')

  // 尚无数据：如实显示 — 和 unavailable，不伪造 0%。
  const pendingBar = api.FeeBar({ fee: null, peak: null, avatar: '', menuOpen: false, compactDual: false, route: routeGo, orInfo: null, allChannels: [], settings: s })
  assert.equal(pendingBar.props['data-fee-unavailable'], '1')
  assert.equal(textOf(findAll(pendingBar, hasClass('aq-stat'))[0].children[1]), '—')
  assert.match(findAll(pendingBar, hasClass('aq-agent'))[0].props['aria-label'], /暂无数值/)

  // 过期旧值：保留上次百分比但明确标旧值。
  const staleBar = api.FeeBar({ fee: null, peak: null, avatar: '', menuOpen: false, compactDual: false, route: routeGo, orInfo: null, allChannels: [{ ...SNAP_GO, quality: 'stale' }], settings: s })
  assert.match(textOf(findAll(staleBar, hasClass('aq-agent-meta'))[0]), /订阅制 · 旧值/)
  assert.match(textOf(findAll(staleBar, hasClass('aq-stat'))[0].children[1]), /45%/)

  // Zen API 按量：仍走非官方会话费用路径，标记 API 按量，不冒充 5 小时窗口。
  const routeApi = { provider: 'opencode', model: 'glm-5', sessionId: 's2' }
  const feeApi = { feeKind: 'usage-cost', provider: 'opencode', sessionId: 's2', sessionCost: 0.12, costCurrency: 'USD', priced: 1, sessionTokens: 2000, requests: 3 }
  const apiBar = api.FeeBar({ fee: feeApi, peak: null, avatar: '', menuOpen: false, compactDual: false, route: routeApi, orInfo: null, allChannels: [SNAP_API], settings: s })
  assert.equal(apiBar.props['data-fee-kind'], 'usage-cost')
  assert.equal(apiBar.props['data-fee-provider'], 'opencode')
  assert.match(textOf(apiBar), /OpenCode Zen/)
  assert.match(textOf(apiBar), /API 按量/)
  assert.match(textOf(apiBar), /本会话费用/)
  assert.match(textOf(findAll(apiBar, hasClass('aq-stat'))[0].children[1]), /\$0\.12/)
  assert.ok(!textOf(apiBar).includes('5小时已用'))
})

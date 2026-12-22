// 输入区会话累计条与统计窗口辅助（隔离 vm，不启动浏览器）。
// 对话流逐次用量行已按用户要求撤下：保留的内部纯函数仍做单测，但客户端 apply 不再注册该席位或事件定义。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)

function loadClient(fetchImpl) {
  let definition = null
  const sandbox = {
    window: {}, console, Date, Math, Map, Set, Promise, URL, URLSearchParams, setTimeout, clearTimeout,
    setInterval: () => 1, clearInterval: () => {},
    fetch: fetchImpl || (async () => ({ ok: false, json: async () => null })),
    localStorage: { getItem() { return null }, setItem() {}, removeItem() {} },
  }
  sandbox.window = sandbox
  sandbox.window.__ModuleLoader__ = { load(def) { definition = def } }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
  const ReactStub = {
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
    useEffect() {},
  }
  const moduleExports = definition.factory((name) => {
    if (name === 'react') return ReactStub
    throw new Error('unexpected require ' + name)
  })
  return { internals: sandbox.__AgentQuotaInternals, moduleExports }
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children || [])
}

test('只注册输入区会话累计条；不再注册对话流单次用量渲染器与事件定义', () => {
  const { internals, moduleExports } = loadClient()
  const registered = []
  const registeredDefinitions = []
  const ctx = {
    get(name) {
      if (name === 'uiConversation') return { events: { register(def) { registeredDefinitions.push(def); return () => {} } } }
      return undefined
    },
    slots: {
      inject(name, callback) { return callback() },
      register(meta, component) { registered.push({ meta, component }); return () => {} },
    },
  }
  moduleExports.apply(ctx)
  const dock = registered.find((r) => r.meta.name === 'conversation.composer.dock')
  assert.equal(dock.meta.id, 'agent-quota-session-stats')
  assert.equal(typeof dock.meta.order, 'number')
  assert.equal(dock.component, internals.AgentQuotaSessionStatsBar)
  const chatNode = registered.find((r) => r.meta.name === 'conversation.chat.node')
  assert.equal(chatNode, undefined)
  assert.equal(registeredDefinitions.length, 0)
  const src = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  assert.doesNotMatch(src, /ctx\.slots\.inject\('conversation\.chat\.node'/)
  assert.doesNotMatch(src, /aqRegisterUsageDefinition\(ctx\)/)
  assert.match(src, /\[data-token-monitor-stats\],\[data-token-usage\]\{display:none!important/)
  assert.match(src, /data-action': 'stats'/)
})

test('保留的内部单次用量定义只吃模型 assistant/message 并保留原始 seq（未注册到运行席位）', () => {
  const { internals } = loadClient()
  const def = internals.agentQuotaUsageNodeDefinition
  assert.equal(def.target, 'chat')
  assert.equal(def.match({ type: 'step/start', seq: 1, data: {} }), null)
  const event = {
    type: 'assistant/message', seq: 470, time: 1797907029617,
    data: {
      turn: 1, step: 53,
      message: { source: { kind: 'model', provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214' } },
      usage: { inputTokens: 2535, outputTokens: 441, cacheReadTokens: 220160, cacheWriteTokens: 0, reasoningTokens: 0 },
    },
  }
  const match = def.match(event)
  assert.equal(match.id, '470')
  assert.equal(match.role, 'start')
  const state = def.start({}, { event })
  assert.equal(state.seq, 470)
  assert.equal(state.provider, 'openrouter')
  assert.equal(state.turn, 1)
  assert.equal(state.step, 53)
  assert.equal(state.cacheReadTokens, 220160)
  const context = { key: '17:agent-quota-usage470', id: '470', state, start: { event, location: { kind: 'turn' } }, matches: [] }
  const node = def.buildViewNode(context)
  assert.equal(node.kind, 'agent-quota-usage')
  assert.equal(node.anchorSeq, 470)
  assert.equal(node.visibility, 'visible')
  assert.equal(node.groupTree, 'turn')
  assert.equal(node.data.outputTokens, 441)
  assert.equal(def.update({ state }, { event }), state)
  assert.equal(def.match({ type: 'assistant/message', seq: 2, data: { usage: event.data.usage, message: { source: { kind: 'tool' } } } }), null)
})

test('保留的内部按次查价逻辑按 sourceEventSeq 查新账本；已计价、未计价、缺记录三种口径不混用', async () => {
  const fetched = []
  const usageRecords = [
    { sessionId: 'session-abc', sourceEventSeq: 470, turn: 1, step: 53, provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214', currency: 'CNY', billingStatus: 'priced', cost: 0.006573, costInput: 0.0017, costCache: 0.003691, costOutput: 0.001183, peak: false, billingRuleVersion: 'builtin:openrouter-fixed-v1' },
    { sessionId: 'session-abc', sourceEventSeq: 471, turn: 1, step: 54, provider: 'bigmodel', model: 'glm-5.3', billingStatus: 'unpriced', cost: 0, peak: false },
  ]
  const fetchImpl = async (url) => {
    fetched.push(String(url))
    return { ok: true, async json() { return { sessionId: 'session-abc', provider: null, records: usageRecords } } }
  }
  const { internals } = loadClient(fetchImpl)
  const map = await internals.aqLoadSessionUsage('session-abc', { force: true })
  assert.ok(fetched.some((u) => u.includes('/api/agent-quota/fee/usage?sessionId=session-abc')))
  assert.equal(map.size, 4) // 2 seq + 2 turn/step 兜底键
  assert.equal(internals.aqUsageRecordFromMap(map, { seq: 470 }).cost, 0.006573)
  assert.equal(internals.aqUsageRecordFromMap(map, { seq: 999, turn: 1, step: 53 }).cost, 0.006573)
  const baseData = { seq: 470, turn: 1, step: 53, provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214', inputTokens: 2535, outputTokens: 441, cacheReadTokens: 220160, cacheWriteTokens: 0 }
  const priced = internals.AgentQuotaUsageNodeView({ sessionId: 'session-abc', node: { data: baseData } })
  assert.equal(priced.type, 'div')
  assert.equal(priced.props['data-agent-quota-usage-row'], '1')
  assert.equal(priced.props['data-priced'], '1')
  const pricedText = textOf(priced)
  assert.match(pricedText, /↑ 2\.5k · 缓存 220\.2k/)
  assert.match(pricedText, /谷时/)
  assert.match(pricedText, /¥0\.00657/)
  const unpriced = internals.AgentQuotaUsageNodeView({ sessionId: 'session-abc', node: { data: { ...baseData, seq: 471, turn: 1, step: 54, provider: 'bigmodel', model: 'glm-5.3' } } })
  assert.equal(unpriced.props['data-priced'], '0')
  assert.match(textOf(unpriced), /未计价/)
  assert.doesNotMatch(textOf(unpriced), /¥/)
  const missing = internals.AgentQuotaUsageNodeView({ sessionId: 'session-abc', node: { data: { ...baseData, seq: 9999, turn: 9, step: 9 } } })
  assert.equal(missing.props['data-priced'], '')
  assert.match(textOf(missing), /费用未记录/)
  assert.doesNotMatch(textOf(missing), /¥/)
})

test('会话累计条读自有合并账本：金额/总量/调用数/上下行与混币口径', async () => {
  const fetchImpl = async () => ({
    ok: true,
    async json() {
      return { generatedAt: 1, sessions: [
        { id: 'abc', sessionId: 'abc', cost: 0.570012, currency: 'CNY', mixedCurrency: false, calls: 71, pricedCalls: 71, unpricedCalls: 0, totalTokens: 12970000, inputTokens: 237300, outputTokens: 74100, cacheWriteTokens: 0, cacheReadTokens: 12673600 },
        { id: 'mixed', cost: null, mixedCurrency: true, calls: 3, pricedCalls: 3, totalTokens: 100, inputTokens: 10, outputTokens: 5 },
        { id: 'unpriced', cost: null, currency: null, mixedCurrency: false, calls: 4, pricedCalls: 0, unpricedCalls: 4, totalTokens: 400, inputTokens: 100, outputTokens: 20 },
      ] }
    },
  })
  const { internals } = loadClient(fetchImpl)
  await internals.refreshSessionCosts(true)
  const bar = internals.AgentQuotaSessionStatsBar({ sessionId: 'session-abc' })
  assert.equal(bar.type, 'div')
  assert.equal(bar.props['data-agent-quota-stats'], '1')
  const text = textOf(bar)
  assert.match(text, /本次会话/)
  assert.match(text, /¥0\.5700/)
  assert.match(text, /12\.97M tokens/)
  assert.match(text, /71 次调用/)
  assert.match(text, /↑ 237\.3k/)
  assert.match(text, /↓ 74\.1k/)
  assert.match(textOf(internals.AgentQuotaSessionStatsBar({ sessionId: 'session-mixed' })), /多币种/)
  const unpriced = internals.AgentQuotaSessionStatsBar({ sessionId: 'session-unpriced' })
  assert.doesNotMatch(textOf(unpriced), /¥/)
  assert.equal(internals.AgentQuotaSessionStatsBar({ sessionId: 'missing' }), null)
})

test('统计辅助格式化：费用精度、token 缩写、URL 参数与北京时间', () => {
  const { internals } = loadClient()
  assert.equal(internals.aqFmtMoney(1790.767346, 'CNY'), '¥1,790.77')
  assert.equal(internals.aqFmtMoney(13.307796, 'CNY'), '¥13.3078')
  assert.equal(internals.aqFmtMoney(0.006573, 'CNY'), '¥0.00657')
  assert.equal(internals.aqFmtMoney(0, 'USD'), '$0')
  assert.equal(internals.aqFmtTok(24224214121), '24.22B')
  assert.equal(internals.aqFmtTok(5520000), '5.52M')
  assert.equal(internals.aqFmtTok(154800), '154.8k')
  assert.equal(internals.aqFmtTok(12), '12')
  assert.equal(internals.aqFmtRate(0.9838), '98.38%')
  assert.equal(internals.aqFmtBarCost(0.570012), '¥0.5700')
  assert.equal(internals.aqFmtBarCost(0.008), '¥0.00800')
  const url = internals.aqStatsUrl('statistics', { range: '7d', provider: null, model: '', sessionId: 'session-abc' })
  assert.equal(url, '/api/agent-quota/fee/statistics?range=7d&sessionId=session-abc')
  assert.equal(internals.aqFmtTime(1797907029617), '12-22 10:37:09')
  assert.equal(internals.aqSummaryMoney({ costByCurrency: { CNY: 12.345, USD: 2.5 } }), '¥12.345 · $2.5')
  assert.equal(internals.aqGroupLabel({ key: 'live', requestCount: 2 }, 'origin'), '新账本（实时）')
  assert.equal(internals.aqGroupLabel({ key: 'legacy', requestCount: 2 }, 'origin'), '历史账本（迁移）')
})

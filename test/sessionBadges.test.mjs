// 所有会话费用徽标：客户端席位注册、宿主投影优先与自有账本兜底（隔离 vm，不启动浏览器）。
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
    window: {},
    console,
    Date,
    Math,
    Map,
    Set,
    Promise,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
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
  return { sandbox, internals: sandbox.__AgentQuotaInternals, moduleExports }
}

test('客户端注册会话标题与会话行两个费用席位，并隐藏旧插件重复金额节点', () => {
  const { internals, moduleExports } = loadClient()
  const injected = []
  const registered = []
  const ctx = {
    slots: {
      inject(name, callback) { injected.push(name); return callback() },
      register(meta, component) { registered.push({ meta, component }); return () => {} },
    },
  }
  moduleExports.apply(ctx)
  const names = registered.map((r) => r.meta.name)
  assert.ok(names.includes('shell.overlay'))
  assert.ok(names.includes('conversation.session.header.actions'))
  assert.ok(names.includes('sidebar.session.row.trailing'))
  for (const slot of ['conversation.session.header.actions', 'sidebar.session.row.trailing']) {
    const hit = registered.find((r) => r.meta.name === slot)
    assert.equal(hit.meta.id, 'agent-quota-session-cost')
    assert.equal(hit.component, internals.AgentQuotaSessionCostBadge)
  }
  const src = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  assert.match(src, /\[data-dsh-token-monitor-session-cost\]\{display:none!important/)
  assert.match(src, /data-agent-quota-session-cost/)
})

test('金额格式：沿用旧插件口径，小额四位、普通两位、支持币种符号，零值不显示', () => {
  const { internals } = loadClient()
  const f = internals.formatSessionCostBadge
  assert.equal(f(0.008, 'CNY'), '¥0.0080')
  assert.equal(f(0.041983, 'CNY'), '¥0.04')
  assert.equal(f(38.6, 'CNY'), '¥38.60')
  assert.equal(f(3.5, 'USD'), '$3.50')
  assert.equal(f(0, 'CNY'), null)
  assert.equal(f(-1, 'CNY'), null)
  assert.equal(f(NaN, 'CNY'), null)
  assert.equal(internals.normalizeSessionCostId('session-abc-123'), 'abc-123')
  assert.equal(internals.normalizeSessionCostId('abc-123'), 'abc-123')
})

test('会话标题徽标优先采用宿主 useSessions 投影金额', () => {
  const { internals } = loadClient()
  let selectorCalled = false
  const useSessions = (selector) => {
    selectorCalled = true
    return selector({ byId: { 'session-abc': { projectionValues: { tokenCost: { cost: 1.234 } } } } })
  }
  const outer = internals.AgentQuotaSessionCostBadge({ sessionId: 'session-abc', useSessions })
  assert.equal(outer.type.name, 'HostProjectionSessionCostBadge')
  const viewVNode = outer.type(outer.props)
  assert.equal(viewVNode.type.name, 'SessionCostBadgeView')
  const rendered = viewVNode.type(viewVNode.props)
  assert.equal(selectorCalled, true)
  assert.equal(rendered.type, 'span')
  assert.equal(rendered.props['data-cost-source'], 'host-projection')
  assert.equal(rendered.children.join(''), '¥1.23')
})

test('宿主投影缺失时回退额度插件自有账本；账本也缺失或混币时不显示错误金额', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(String(url))
    return {
      ok: true,
      async json() {
        return { generatedAt: 1, sessions: [
          { id: 'abc', sessionId: 'abc', cost: 0.041983, currency: 'CNY', mixedCurrency: false },
          { id: 'mixed', cost: null, currency: null, mixedCurrency: true },
        ] }
      },
    }
  }
  const { internals } = loadClient(fetchImpl)
  await internals.refreshSessionCosts(true)
  assert.ok(calls.some((u) => u.includes('/api/agent-quota/fee/session-costs')))
  const fallbackVNode = internals.AgentQuotaSessionCostBadge({ sessionId: 'session-abc' })
  assert.equal(fallbackVNode.type.name, 'SessionCostBadgeView')
  const rendered = internals.SessionCostBadgeView({ sessionId: 'session-abc', projectionCost: undefined })
  assert.equal(rendered.type, 'span')
  assert.equal(rendered.props['data-cost-source'], 'agent-quota-ledger')
  assert.equal(rendered.children.join(''), '¥0.04')
  assert.equal(internals.SessionCostBadgeView({ sessionId: 'session-missing' }), null)
  assert.equal(internals.SessionCostBadgeView({ sessionId: 'session-mixed', projectionCost: 0 }), null)
})

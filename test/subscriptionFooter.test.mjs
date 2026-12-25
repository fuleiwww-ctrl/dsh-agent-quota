// 运行：node --test test/subscriptionFooter.test.mjs
// 2026-12-25：acp-codex（龙娘订阅）底部栏改版——不显示本会话费用，改显示渠道最小窗口额度；不显示“暂无数据”，只显示订阅方名称。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children)
  return ''
}

test('acpCodexSubscriptionInfo：订阅方名称按 planType 映射；最小窗口额度取各启用窗口剩余最小值', () => {
  const api = loadClientRuntime()
  const pro = api.acpCodexSubscriptionInfo('acp-codex', [{ id: 'codex', planType: 'prolite', rings: [{ remainingPercent: 100 }] }])
  assert.equal(pro.name, 'ChatGPT Pro')
  assert.equal(pro.planType, 'prolite')
  assert.equal(pro.minWindowPercent, 100)
  const plus = api.acpCodexSubscriptionInfo('acp-codex', [{ id: 'codex', planType: 'plus', rings: [{ remainingPercent: 95 }, { remainingPercent: 97, kind: 'long' }] }])
  assert.equal(plus.name, 'ChatGPT Plus')
  assert.equal(plus.minWindowPercent, 95)
  const stale = api.acpCodexSubscriptionInfo('acp-codex', [{ id: 'codex', planType: 'prolite', rings: [{ remainingPercent: 42, disabled: true }, { remainingPercent: 88 }, { remainingPercent: null }] }])
  assert.equal(stale.minWindowPercent, 88, '忽略禁用与无效窗口')
  const noRings = api.acpCodexSubscriptionInfo('acp-codex', [{ id: 'codex', planType: 'prolite', rings: [] }])
  assert.equal(noRings.name, 'ChatGPT Pro')
  assert.equal(noRings.minWindowPercent, null)
  assert.equal(api.acpCodexSubscriptionInfo('openrouter', [{ id: 'codex', rings: [{ remainingPercent: 50 }] }]), null)
})

test('FeeBar 订阅态渲染：显示 ChatGPT Pro 与「最小窗口额度 100%」，不再出现本会话费用/暂无数据', () => {
  const api = loadClientRuntime()
  const settings = api.normalizeClientSettings(api.clientDefaultSettings())
  const allChannels = [{ id: 'codex', name: '龙娘', planType: 'prolite', rings: [{ id: 'primary', kind: 'long', remainingPercent: 100, windowDurationMins: 10080 }] }]
  const route = { provider: 'acp-codex', model: 'gpt-6.3-astra', sessionId: 'session-x' }
  const fee = { feeKind: 'usage-cost', provider: 'acp-codex', sessionId: 'session-x', model: 'gpt-6.3-astra', unavailable: false, sessionCost: null, sessionTokens: 1986232, requests: 31, priced: 0, unpriced: 31 }
  const bar = api.FeeBar({ fee, peak: null, avatar: '', menuOpen: false, compactDual: false, route, orInfo: null, allChannels, settings })
  const text = textOf(bar)
  assert.match(text, /ChatGPT Pro/)
  assert.match(text, /最小窗口额度/)
  assert.match(text, /100%/)
  assert.match(text, /本会话用量/)
  assert.match(text, /请求次数/)
  assert.ok(!text.includes('本会话费用'), '订阅态不再显示本会话费用')
  assert.ok(!text.includes('暂无数据'), '订阅态不再显示暂无数据徽标')
  assert.ok(!text.includes('acp-codex'), '界面显示订阅方名称而不是内部 provider id')
  // 三个指标块的具体文案
  const stats = []
  walk(bar, (n) => { if (n && typeof n === 'object' && typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('aq-stat')) stats.push(textOf(n)) })
  assert.equal(stats.length, 3)
  assert.equal(stats[0].replace(/\s/g, ''), '最小窗口额度100%')
  assert.ok(stats[1].startsWith('本会话用量'), '保留本会话用量')
  assert.ok(stats[2].startsWith('请求次数'), '保留请求次数')
})

test('FeeBar 订阅态：Plus 双窗口取最小额度（95%）；无环时显示 — 且仍只显示订阅方名称', () => {
  const api = loadClientRuntime()
  const settings = api.normalizeClientSettings(api.clientDefaultSettings())
  const route = { provider: 'acp-codex', model: 'gpt-6.3-astra', sessionId: 'session-y' }
  const fee = { feeKind: 'usage-cost', provider: 'acp-codex', sessionId: 'session-y', unavailable: true, sessionCost: null, sessionTokens: null, requests: 0, priced: 0, unpriced: 0 }
  const plusBar = api.FeeBar({ fee, peak: null, avatar: '', menuOpen: false, compactDual: false, route, orInfo: null, allChannels: [{ id: 'codex', planType: 'plus', rings: [{ remainingPercent: 95 }, { remainingPercent: 97 }] }], settings })
  const plusText = textOf(plusBar)
  assert.match(plusText, /ChatGPT Plus/)
  assert.match(plusText, /95%/)
  assert.ok(!plusText.includes('97%'), '显示最小窗口 95%，不显示另一个更大的窗口')
  const emptyBar = api.FeeBar({ fee, peak: null, avatar: '', menuOpen: false, compactDual: false, route, orInfo: null, allChannels: [{ id: 'codex', planType: 'prolite', rings: [] }], settings })
  const emptyText = textOf(emptyBar)
  assert.match(emptyText, /ChatGPT Pro/)
  assert.match(emptyText, /最小窗口额度/)
  assert.ok(!emptyText.includes('暂无数据'))
  assert.ok(!emptyText.includes('本会话费用'))
})

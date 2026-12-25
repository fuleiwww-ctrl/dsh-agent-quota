// 龙娘 / Codex 显示名回归：Codex 额度在界面以自己的名字「龙娘」展示，不带「小」字和别名小字，内部渠道 id 仍为 codex。
// 运行：node --test test/codexDisplayName.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

import { CHANNEL_META } from '../lib/engine.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NOW = 1798000000000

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

const SNAP_CODEX = {
  id: 'codex', name: '龙娘', alias: '龙娘', quality: 'ok', state: 'ok', enabled: true, source: 'live', sampledAt: NOW,
  rings: [
    { id: 'codex-short', label: '5 小时额度', kind: 'short', windowMinutes: 300, usedPercent: 32, remainingPercent: 68, percentBasis: 'official', resetsAt: NOW + 3 * 3600000, expiresAt: null, status: 'ok' },
    { id: 'codex-long', label: '周额度', kind: 'long', windowMinutes: 10080, usedPercent: 27, remainingPercent: 73, percentBasis: 'official', resetsAt: NOW + 4 * 86400000, expiresAt: null, status: 'ok' },
  ],
}

test('龙娘显示名：前后端渠道元数据都把 Codex 额度命名为龙娘，不加「小」字，内部 id 保留', () => {
  assert.equal(CHANNEL_META.codex.name, '龙娘')
  assert.equal(CHANNEL_META.codex.alias, '龙娘')
  assert.equal(CHANNEL_META.codex.order, 10)
  const api = loadClientRuntime()
  assert.equal(api.CHANNEL_STYLE.codex.name, '龙娘')
  assert.equal(api.CHANNEL_STYLE.codex.alias, '龙娘')
  assert.equal(api.CHANNEL_STYLE.codex.icon, 'dragon')
  assert.equal(api.resolveProviderCharacter('codex'), 'codex')
  assert.equal(api.resolveProviderCharacter('openai-codex'), 'codex')
  const clientSrc = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  assert.ok(!clientSrc.includes('小龙娘'), '客户端源码不再出现带「小」字的称呼')
  assert.ok(!clientSrc.includes("'GPT'"), '渠道显示名不再使用 GPT 字样')
})

test('龙娘显示名：底栏费用渠道名跟随为龙娘，badge 仍按用量估算', () => {
  const api = loadClientRuntime()
  const codex = api.feeProviderInfo('codex')
  assert.equal(codex.label, '龙娘')
  assert.equal(codex.id, 'codex')
  assert.equal(codex.badge, '用量估算')
  const oauth = api.feeProviderInfo('openai-codex')
  assert.equal(oauth.label, '龙娘')
  assert.equal(oauth.id, 'openai-codex')
  assert.equal(api.isOfficialFeeProvider('codex'), false)
})

test('龙娘显示名：仪表标题与无障碍标签只有龙娘两个字，data-channel 仍为 codex，来源菜单不带小字', () => {
  const api = loadClientRuntime()
  const s = settings(api)
  const gauge = api.Gauge({ ch: SNAP_CODEX, settings: s, now: NOW, route: { provider: 'codex', model: 'gpt-5-codex', sessionId: 's1' } })
  assert.equal(gauge.props['data-channel'], 'codex')
  const names = findAll(gauge, hasClass('aq-name'))
  assert.equal(names.length, 1)
  assert.equal(textOf(names[0]), '龙娘')
  assert.match(gauge.props['aria-label'], /^龙娘 · /)
  assert.ok(!textOf(gauge).includes('Codex') && !textOf(gauge).includes('GPT'), '仪表正文不应再以 Codex 或 GPT 作为渠道名')
  assert.ok(!textOf(gauge).includes('小龙娘'), '仪表正文不应带「小」字')

  const targets = api.buildSwitchTargets([SNAP_CODEX], s)
  const target = targets.find((t) => t.key === 'codex')
  assert.ok(target, '来源菜单应包含龙娘槽位')
  assert.equal(target.channelId, 'codex')
  assert.equal(target.label, '龙娘')
  assert.ok(!target.sub, '来源菜单不附副标题小字')
})

test('龙娘显示名：Codex 路由的底栏费用摘要渲染为龙娘，不带别名小字，费用归属仍按 codex 渠道', () => {
  const api = loadClientRuntime()
  const s = settings(api)
  const route = { provider: 'codex', model: 'gpt-5.2-codex', sessionId: 's1' }
  const fee = { feeKind: 'usage-cost', provider: 'codex', sessionId: 's1', sessionCost: 1.23, sessionTokens: 5000, requests: 3, currency: 'CNY' }
  const bar = api.FeeBar({ fee, peak: null, avatar: '', menuOpen: false, compactDual: false, route, orInfo: null, allChannels: [SNAP_CODEX], settings: s })
  assert.equal(bar.props['data-fee-provider'], 'codex')
  const strong = findAll(bar, (n) => n.type === 'strong')
  assert.equal(strong.length, 1)
  assert.equal(textOf(strong[0]), '龙娘')
  const agent = findAll(bar, hasClass('aq-agent'))[0]
  assert.match(agent.props['aria-label'], /^龙娘 本会话费用估算/)
  assert.ok(!textOf(bar).includes('Codex') && !textOf(bar).includes('GPT'), '底栏不应再以 Codex 或 GPT 作为渠道名')
  assert.ok(!textOf(bar).includes('小龙娘'), '底栏不应带「小」字')
})

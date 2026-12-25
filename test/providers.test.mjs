// 运行：node --test test/providers.test.mjs
// 四家新供应商（Kimi / Grok / 千问 / DeepSeek）身份映射、自动发现、只读适配器边界、
// 诚实六档与金额水位判定、引擎与客户端切换菜单全套隔离测试（不发起真实外网请求）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

import {
  EXTRA_CHANNELS,
  TIER_TO_V3_STATE,
  UNIFIED_TIERS,
  V3_STATES,
  evaluateBalanceStatus,
  resolveProviderCharacter,
  v3StateFromTier,
} from '../lib/providerIdentity.js'
import { discoverProviderIdentities } from '../lib/providerDiscovery.js'
import * as kimiAdapter from '../lib/adapters/kimi.js'
import * as grokAdapter from '../lib/adapters/grok.js'
import * as qwenAdapter from '../lib/adapters/qwen.js'
import * as deepseekAdapter from '../lib/adapters/deepseek.js'
import { createEngine } from '../lib/engine.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function loadClientInternals() {
  const sandbox = { window: { __ModuleLoader__: { load() {} } }, console, Date, Math, URL, URLSearchParams }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
  return sandbox.window.__AgentQuotaInternals
}

function mockResp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => (typeof body === 'function' ? body() : body),
    text: async () => JSON.stringify(body),
  }
}

test('前后端 provider → character 严格映射一致，未知/聚合商绝不串角色', () => {
  const api = loadClientInternals()
  const cases = [
    ['kimi', 'kimi'],
    ['kimi-code', 'kimi'],
    ['kimi-coding', 'kimi'],
    ['moonshot', 'kimi'],
    ['moonshot-v1', 'kimi'],
    ['Moonshot_CN', 'kimi'],
    ['月之暗面', 'kimi'],
    ['grok', 'grok'],
    ['grok-3', 'grok'],
    ['xai', 'grok'],
    ['xai-official', 'grok'],
    ['x-ai', 'grok'],
    ['x.ai', 'grok'],
    ['qwen', 'qwen'],
    ['qwen-max', 'qwen'],
    ['dashscope', 'qwen'],
    ['dashscope-intl', 'qwen'],
    ['bailian', 'qwen'],
    ['通义', 'qwen'],
    ['通义千问', 'qwen'],
    ['千问', 'qwen'],
    ['deepseek', 'deepseek'],
    ['deepseek-official', 'deepseek'],
    ['deepseek-account', 'deepseek'],
    ['codex', 'codex'],
    ['antigravity', 'antigravity'],
    ['gemini-pro', 'antigravity'],
    ['claude', 'claude'],
    ['glm', 'glm'],
    ['bigmodel', 'glm'],
    ['zhipu', 'glm'],
    // 未知与第三方聚合商严格返回 null，绝不借用别家角色图
    ['openrouter', null],
    ['siliconflow', null],
    ['goaichat', null],
    ['deadlion', null],
    ['custom-proxy', null],
    ['', null],
    [null, null],
  ]
  for (const [input, expected] of cases) {
    assert.equal(resolveProviderCharacter(input), expected, `backend resolveProviderCharacter(${String(input)})`)
    assert.equal(api.resolveProviderCharacter(input), expected, `client resolveProviderCharacter(${String(input)})`)
  }
})

test('四家新角色六档映射一一对应、方向正确、24 枚独立 WebP 不串角色', () => {
  const api = loadClientInternals()
  assert.deepEqual([...api.EXTRA_CHANNELS], [...EXTRA_CHANNELS])
  assert.deepEqual([...api.PROVIDER_V3_STATES], [...V3_STATES])
  for (const tier of UNIFIED_TIERS) {
    assert.equal(api.providerArtState(tier), TIER_TO_V3_STATE[tier], `tier ${tier} 映射一致`)
    assert.equal(v3StateFromTier(tier), TIER_TO_V3_STATE[tier])
  }
  assert.equal(api.providerArtState('unknown'), 'normal', '未知档位回退 normal 供灰显，不当 0 或满额')

  const seen = new Set()
  // 前四家各有独立美术；OpenCode 是入口品牌，龙娘 API 复用龙娘（codex）角色图，不占独立一套素材。
  for (const ch of EXTRA_CHANNELS.filter((id) => id !== 'opencode' && id !== 'openai')) {
    const set = api.PROVIDER_CHIBI_ART[ch]
    assert.ok(set, `PROVIDER_CHIBI_ART 应含 ${ch}`)
    assert.deepEqual(Object.keys(set), [...V3_STATES])
    for (const s of V3_STATES) {
      assert.match(set[s], /^data:image\/webp;base64,UklGR/)
      assert.ok(!seen.has(set[s]), `${ch}/${s} 必须是唯一图片`)
      seen.add(set[s])
    }
    // 校验通过统一六档取图全部命中本家对应状态
    for (const tier of UNIFIED_TIERS) {
      const iconKey = ch === 'deepseek' ? 'deepseek-quota' : ch
      assert.equal(api.chibiAvatar(iconKey, tier), set[TIER_TO_V3_STATE[tier]], `${ch} 统一档 ${tier} 命中原生 ${TIER_TO_V3_STATE[tier]}`)
    }
    // 未知档位回退本家 normal，绝不回退成 depleted 或 full
    const iconKey = ch === 'deepseek' ? 'deepseek-quota' : ch
    assert.equal(api.chibiAvatar(iconKey, 'unknown'), set.normal)
    assert.notEqual(api.chibiAvatar(iconKey, 'unknown'), set.depleted)
    assert.notEqual(api.chibiAvatar(iconKey, 'unknown'), set.full)
  }
  assert.equal(seen.size, 24)
  // 未知角色调用 avatarForProviderCharacter 返回空串，绝不回退套用别家角色图
  assert.equal(api.avatarForProviderCharacter(null, 'healthy'), '')
  assert.equal(api.avatarForProviderCharacter('openrouter', 'healthy'), '')
  assert.equal(api.chibiAvatar('openrouter', 'healthy'), '')
})

test('余额诚实状态判定：绝不靠硬编码金额阈值猜百分比；支持耗尽与可选用户参考预算', () => {
  // 1) 未配置参考预算且余额 > 0：仅金额模式，remainingPercent 严格为 null
  const amountOnly = evaluateBalanceStatus({ balanceAmount: 128.5, budgetReference: null })
  assert.equal(amountOnly.remainingPercent, null)
  assert.equal(amountOnly.percentBasis, 'amount-only')
  assert.equal(amountOnly.tier, 'unknown')
  assert.equal(amountOnly.v3State, 'normal')

  // 2) 余额为 0 或负数：可证实已耗尽 → depleted
  for (const zeroBal of [0, -1.5]) {
    const dep = evaluateBalanceStatus({ balanceAmount: zeroBal, budgetReference: null })
    assert.equal(dep.remainingPercent, 0)
    assert.equal(dep.percentBasis, 'depleted')
    assert.equal(dep.tier, 'depleted')
    assert.equal(dep.v3State, 'depleted')
  }

  // 3) 配置用户参考预算（如 100）：按个人预算水位覆盖全部六档，并显式标 percentBasis='user-budget'
  for (const [bal, expectedTier, expectedV3] of [
    [120, 'healthy', 'full'],
    [70, 'healthy', 'full'],
    [55, 'calm', 'healthy'],
    [35, 'strained', 'normal'],
    [18, 'exhausted', 'strained'],
    [5, 'critical', 'critical'],
    [0, 'depleted', 'depleted'],
  ]) {
    const r = evaluateBalanceStatus({ balanceAmount: bal, budgetReference: 100 })
    assert.equal(r.tier, expectedTier, `balance=${bal} -> tier=${expectedTier}`)
    assert.equal(r.v3State, expectedV3, `balance=${bal} -> v3=${expectedV3}`)
    if (bal > 0) assert.equal(r.percentBasis, 'user-budget')
  }

  // 4) 非法金额：unknown，绝不当成 0
  for (const bad of [null, undefined, NaN, '', 'abc']) {
    const r = evaluateBalanceStatus({ balanceAmount: bad, budgetReference: 100 })
    assert.equal(r.remainingPercent, null)
    assert.equal(r.tier, 'unknown')
  }
})

test('Kimi 适配器：无凭据、Kimi Code 两代响应、Moonshot 余额/0额/预算、401 与字段缺失边界', async () => {
  // 无凭据
  const noCred = await kimiAdapter.probe({ identity: {} })
  assert.equal(noCred.ok, false)
  assert.equal(noCred.state, 'unconfigured')

  // Kimi Code 新版 usages.*.used_ratio 响应
  let capturedUa = ''
  const kcRatio = await kimiAdapter.probe({
    identity: { coding: { apiKey: 'sk-kimi-secret-123' } },
    fetchImpl: async (url, init) => {
      capturedUa = init.headers['User-Agent']
      assert.equal(url, 'https://api.kimi.com/coding/v1/usages')
      return mockResp(200, {
        usages: {
          limit_5h: { used_ratio: 0.25, reset_time: '2026-12-21T18:00:00Z' },
          limit_7d: { used_ratio: 0.62, reset_time: '2026-12-26T00:00:00Z' },
        },
      })
    },
  })
  assert.equal(capturedUa, 'KimiCLI/1.6')
  assert.equal(kcRatio.ok, true)
  assert.equal(kcRatio.data.dataMode, 'quota')
  assert.equal(kcRatio.data.rings.length, 2)
  assert.equal(kcRatio.data.rings[0].remainingPercent, 75)
  assert.equal(kcRatio.data.rings[1].remainingPercent, 38)

  // Kimi Code 经典 limits[] + usage 响应
  const kcClassic = await kimiAdapter.probe({
    identity: { coding: { apiKey: 'sk-kimi-classic' } },
    fetchImpl: async () => mockResp(200, {
      usage: { limit: 1000, used: 950, resetTime: '2026-12-28T00:00:00Z' },
      limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: 200, remaining: 40, resetTime: '2026-12-21T20:00:00Z' } }],
    }),
  })
  assert.equal(kcClassic.ok, true)
  assert.equal(kcClassic.data.rings[0].label, '5 小时额度')
  assert.equal(kcClassic.data.rings[0].remainingPercent, 20)
  assert.equal(kcClassic.data.rings[1].remainingPercent, 5)

  // Moonshot 余额：无参考预算 → amount-only（不猜百分比）；有参考预算 → user-budget；0 余额 → depleted
  const msNoBudget = await kimiAdapter.probe({
    identity: { moonshot: { apiKey: 'sk-moonshot-1' } },
    fetchImpl: async (url) => {
      assert.equal(url, 'https://api.moonshot.cn/v1/users/me/balance')
      return mockResp(200, { code: 0, data: { available_balance: 45.5, cash_balance: 40, voucher_balance: 5.5 } })
    },
  })
  assert.equal(msNoBudget.ok, true)
  assert.equal(msNoBudget.data.rings[0].remainingPercent, null)
  assert.equal(msNoBudget.data.rings[0].percentBasis, 'amount-only')
  assert.equal(msNoBudget.data.rings[0].currency, 'CNY')

  const msWithBudget = await kimiAdapter.probe({
    identity: { moonshot: { apiKey: 'sk-moonshot-1', baseURL: 'https://api.moonshot.ai' } },
    settings: { balanceBudgets: { kimi: 100 } },
    fetchImpl: async () => mockResp(200, { code: 0, data: { available_balance: 30 } }),
  })
  assert.equal(msWithBudget.ok, true)
  assert.equal(msWithBudget.data.rings[0].currency, 'USD')
  assert.equal(msWithBudget.data.rings[0].remainingPercent, 30)
  assert.equal(msWithBudget.data.rings[0].percentBasis, 'user-budget')

  const msZero = await kimiAdapter.probe({
    identity: { moonshot: { apiKey: 'sk-moonshot-1' } },
    fetchImpl: async () => mockResp(200, { code: 0, data: { available_balance: 0 } }),
  })
  assert.equal(msZero.ok, true)
  assert.equal(msZero.data.rings[0].remainingPercent, 0)
  assert.equal(msZero.data.rings[0].percentBasis, 'depleted')

  // 401 与字段缺失
  const unauth = await kimiAdapter.probe({
    identity: { moonshot: { apiKey: 'sk-bad-secret' } },
    fetchImpl: async () => mockResp(401, { error: 'unauthorized' }),
  })
  assert.equal(unauth.ok, false)
  assert.equal(unauth.state, 'unauthenticated')
  assert.ok(!unauth.reason.includes('sk-bad-secret'))

  const missingField = await kimiAdapter.probe({
    identity: { moonshot: { apiKey: 'sk-moonshot-1' } },
    fetchImpl: async () => mockResp(200, { code: 0, data: {} }),
  })
  assert.equal(missingField.ok, false)
  assert.equal(missingField.state, 'error')
})

test('Grok / xAI 适配器：无凭据、Management API、Credits 余额/0额/预算、403 降级连通性、401 与字段缺失', async () => {
  const noCred = await grokAdapter.probe({ identity: {} })
  assert.equal(noCred.ok, false)
  assert.equal(noCred.state, 'unconfigured')

  // Management API 预付余额 + 参考预算
  const mgmtOk = await grokAdapter.probe({
    identity: { management: { apiKey: 'xai-mgmt-1', teamId: 'team-abc' } },
    settings: { balanceBudgets: { grok: 50 } },
    fetchImpl: async (url) => {
      assert.equal(url, 'https://management-api.x.ai/v1/billing/teams/team-abc/prepaid/balance')
      return mockResp(200, { total: { val: -2500 } })
    },
  })
  assert.equal(mgmtOk.ok, true)
  assert.equal(mgmtOk.data.rings[0].balanceAmount, 25)
  assert.equal(mgmtOk.data.rings[0].currency, 'USD')
  assert.equal(mgmtOk.data.rings[0].remainingPercent, 50)
  assert.equal(mgmtOk.data.rings[0].percentBasis, 'user-budget')

  // 标准 Key：billing/credits 返回 0 → depleted
  const creditsZero = await grokAdapter.probe({
    identity: { api: { apiKey: 'xai-key-1' } },
    fetchImpl: async () => mockResp(200, { total: { val: 0 } }),
  })
  assert.equal(creditsZero.ok, true)
  assert.equal(creditsZero.data.rings[0].remainingPercent, 0)
  assert.equal(creditsZero.data.rings[0].percentBasis, 'depleted')

  // 标准 Key：billing/credits 403 无账单权限 → 降级 /v1/models 诚实连通性（不编余额或百分比）
  const fallbackConn = await grokAdapter.probe({
    identity: { api: { apiKey: 'xai-infer-only' } },
    fetchImpl: async (url) => {
      if (url.endsWith('/v1/billing/credits')) return mockResp(403, { error: 'forbidden' })
      if (url.endsWith('/v1/models')) return mockResp(200, { data: [{ id: 'grok-3' }, { id: 'grok-3-mini' }] })
      throw new Error('unexpected url ' + url)
    },
  })
  assert.equal(fallbackConn.ok, true)
  assert.equal(fallbackConn.data.dataMode, 'connectivity')
  assert.equal(fallbackConn.data.rings[0].remainingPercent, null)
  assert.equal(fallbackConn.data.rings[0].modelCount, 2)
  assert.match(fallbackConn.data.note, /无账单查询权限/)

  // 401 → unauthenticated
  const unauth = await grokAdapter.probe({
    identity: { api: { apiKey: 'xai-bad' } },
    fetchImpl: async () => mockResp(401, {}),
  })
  assert.equal(unauth.ok, false)
  assert.equal(unauth.state, 'unauthenticated')

  // 字段缺失 → error，不当成 0
  const missing = await grokAdapter.probe({
    identity: { api: { apiKey: 'xai-key-1' } },
    fetchImpl: async () => mockResp(200, { ok: true }),
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.state, 'error')
})

test('千问 / DashScope 适配器：无凭据、诚实连通性（不伪造百分比）、401 与响应异常', async () => {
  const noCred = await qwenAdapter.probe({ identity: {} })
  assert.equal(noCred.ok, false)
  assert.equal(noCred.state, 'unconfigured')

  const conn = await qwenAdapter.probe({
    identity: { dashscope: { apiKey: 'sk-dash-1' } },
    fetchImpl: async (url) => {
      assert.equal(url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/models')
      return mockResp(200, { data: [{ id: 'qwen-max' }, { id: 'qwen-plus' }, { id: 'qwen-coder-plus' }] })
    },
  })
  assert.equal(conn.ok, true)
  assert.equal(conn.data.dataMode, 'connectivity')
  assert.equal(conn.data.rings[0].kind, 'connectivity')
  assert.equal(conn.data.rings[0].remainingPercent, null)
  assert.equal(conn.data.rings[0].modelCount, 3)
  assert.deepEqual(conn.data.rings[0].families, ['Max', 'Plus', 'Coder'])
  assert.match(conn.data.note, /未提供余额或额度查询接口/)

  const unauth = await qwenAdapter.probe({
    identity: { dashscope: { apiKey: 'sk-dash-bad' } },
    fetchImpl: async () => mockResp(401, {}),
  })
  assert.equal(unauth.ok, false)
  assert.equal(unauth.state, 'unauthenticated')

  const badShape = await qwenAdapter.probe({
    identity: { dashscope: { apiKey: 'sk-dash-1' } },
    fetchImpl: async () => mockResp(200, { ok: true }),
  })
  assert.equal(badShape.ok, false)
  assert.equal(badShape.state, 'unsupported')
})

test('DeepSeek 扩展适配器：复用 balanceService，诚实处理无凭据、401、0 额与参考预算', async () => {
  const unconf = await deepseekAdapter.probe({
    identity: { detected: true },
    balanceService: { getOfficialBalance: async () => ({ available: false, reasonCode: 'no_credentials', reason: '未配置' }) },
  })
  assert.equal(unconf.ok, false)
  assert.equal(unconf.state, 'unconfigured')

  const unauth = await deepseekAdapter.probe({
    identity: { detected: true },
    balanceService: { getOfficialBalance: async () => ({ available: false, reasonCode: 'http_401', reason: '认证失败' }) },
  })
  assert.equal(unauth.ok, false)
  assert.equal(unauth.state, 'unauthenticated')

  const zeroBal = await deepseekAdapter.probe({
    identity: { detected: true },
    balanceService: { getOfficialBalance: async () => ({ available: true, source: 'official-api', currency: 'CNY', totalBalance: 0, isAvailable: false }) },
  })
  assert.equal(zeroBal.ok, true)
  assert.equal(zeroBal.data.rings[0].remainingPercent, 0)
  assert.equal(zeroBal.data.rings[0].percentBasis, 'depleted')

  const partialNoBudget = await deepseekAdapter.probe({
    identity: { detected: true },
    balanceService: { getOfficialBalance: async () => ({ available: true, source: 'host-account', currency: 'CNY', totalBalance: 25, grantedBalance: 5, toppedUpBalance: 20, isAvailable: true }) },
  })
  assert.equal(partialNoBudget.ok, true)
  assert.equal(partialNoBudget.data.rings[0].remainingPercent, null)
  assert.equal(partialNoBudget.data.rings[0].percentBasis, 'amount-only')

  const partialBudget = await deepseekAdapter.probe({
    identity: { detected: true },
    settings: { balanceBudgets: { deepseek: 100 } },
    balanceService: { getOfficialBalance: async () => ({ available: true, source: 'official-api', currency: 'CNY', totalBalance: 25, isAvailable: true }) },
  })
  assert.equal(partialBudget.ok, true)
  assert.equal(partialBudget.data.rings[0].remainingPercent, 25)
  assert.equal(partialBudget.data.rings[0].percentBasis, 'user-budget')
})

test('自动发现 discoverProviderIdentities：优先宿主 llm/settings/credentials 并隔离未配置供应商', async () => {
  const fakeCtx = {
    get(name) {
      if (name === 'llm') {
        return {
          listConfigurableProviders: () => [
            { provider: 'kimi-code', settingsNs: 'llm', settingsPath: ['kimiCode'] },
            { provider: 'dashscope', settingsNs: 'llm', settingsPath: ['dashscope'] },
          ],
        }
      }
      if (name === 'settings') {
        return {
          describe: () => [{
            ns: 'llm',
            value: {
              kimiCode: { apiKeyEnv: 'MY_KIMI_REF', baseURL: 'https://api.kimi.com/coding' },
              dashscope: { apiKeyEnv: 'MY_QWEN_REF', baseURL: 'https://dashscope-intl.aliyuncs.com' },
            },
          }],
        }
      }
      if (name === 'credentials') {
        return {
          resolve: async (ref) => {
            const key = typeof ref === 'string' ? ref : ref?.name
            if (key === 'MY_KIMI_REF') return { value: 'sk-kimi-host' }
            if (key === 'MY_QWEN_REF') return { value: 'sk-qwen-host' }
            return null
          },
        }
      }
      return null
    },
  }
  const disc = await discoverProviderIdentities(fakeCtx, {
    readCredentialFn: () => null,
    getDeepSeekAccountService: () => null,
    env: {},
  })
  assert.equal(disc.kimi.detected, true)
  assert.equal(disc.kimi.coding.apiKey, 'sk-kimi-host')
  assert.equal(disc.qwen.detected, true)
  assert.equal(disc.qwen.dashscope.baseURL, 'https://dashscope-intl.aliyuncs.com')
  assert.equal(disc.grok.detected, false)
  assert.equal(disc.deepseek.detected, false)
})

test('引擎与前端切换菜单集成：自动发现触发扩展通道、修改预算实时重算、未配置不发网络请求且不污染默认菜单', async () => {
  const tmpBase = os.tmpdir()
  const dir = fs.mkdtempSync(path.join(tmpBase, 'dsh-agent-quota-prov-'))
  try {
    let grokProbed = 0
    const engine = createEngine({
      dataDir: dir,
      discoverProviders: async () => ({
        kimi: { detected: true, detectedVia: ['KIMI_CODING_API_KEY'], coding: { apiKey: 'sk-k' }, moonshot: null },
        grok: { detected: false, detectedVia: [], management: null, api: null },
        qwen: { detected: false, detectedVia: [], dashscope: null },
        deepseek: { detected: true, detectedVia: ['DEEPSEEK_API_KEY'], hasOfficialKey: true, hasHostAccount: false },
      }),
      balanceService: {
        getOfficialBalance: async () => ({ available: true, source: 'official-api', currency: 'CNY', totalBalance: 35, isAvailable: true, updatedAt: Date.now() }),
      },
      adapters: {
        codex: { probe: async () => ({ ok: true, data: { sampledAt: Date.now(), source: 'live', rings: [{ id: 'primary', label: '5h', kind: 'short', remainingPercent: 80 }] } }) },
        antigravity: { probe: async () => ({ ok: true, data: { sampledAt: Date.now(), source: 'live', pools: [{ id: 'self', label: '自家', rings: ['self-5h'] }, { id: 'external', label: '外包', rings: ['external-5h'] }], rings: [{ id: 'self-5h', pool: 'self', label: '5h', kind: 'short', remainingPercent: 90 }, { id: 'external-5h', pool: 'external', label: '5h', kind: 'short', remainingPercent: 70 }] } }) },
        glm: { probe: async () => ({ ok: true, data: { sampledAt: Date.now(), source: 'live', rings: [{ id: 'package', label: 'GLM', kind: 'package', remainingPercent: 60 }] } }) },
        grok: { probe: async () => { grokProbed++; return { ok: false, state: 'unconfigured', reason: 'nope' } } },
      },
      fetchImpl: async (url) => {
        if (url.includes('api.kimi.com')) return mockResp(200, { usages: { limit_5h: { used_ratio: 0.1 } } })
        throw new Error('unexpected url ' + url)
      },
    })
    const snap = await engine.refreshNow()
    assert.equal(snap.channels.length, 3, '主 channels 仍保持 3 家零回归')
    assert.equal(snap.extras.length, 6, 'extras 列出全部 6 家扩展供应商（含 OpenCode、龙娘 API）')
    assert.deepEqual(snap.detectedProviders, ['kimi', 'deepseek'])
    assert.equal(grokProbed, 0, '未检测到凭据的 Grok 不应触发网络探测')
    const kimiSnap = snap.extras.find((c) => c.id === 'kimi')
    assert.equal(kimiSnap.state, 'ok')
    assert.equal(kimiSnap.rings[0].remainingPercent, 90)
    const dsSnap = snap.extras.find((c) => c.id === 'deepseek')
    assert.equal(dsSnap.state, 'ok')
    assert.equal(dsSnap.rings[0].remainingPercent, null, '未设预算时 DeepSeek 余额不猜百分比')
    assert.equal(dsSnap.rings[0].percentBasis, 'amount-only')

    // 用户设置参考预算 ¥100 → 无需重打网络，快照立即实时重算为 35%
    engine.updateSettings({ balanceBudgets: { deepseek: 100 } })
    const afterBudget = engine.getSnapshot().extras.find((c) => c.id === 'deepseek')
    assert.equal(afterBudget.rings[0].remainingPercent, 35)
    assert.equal(afterBudget.rings[0].percentBasis, 'user-budget')

    // 验证客户端 buildSwitchTargets：自动只把已接入的 kimi 和 deepseek 加入菜单，未配置的 grok/qwen 不混入
    const api = loadClientInternals()
    const targets = api.buildSwitchTargets(snap.channels.concat(snap.extras), snap.settings)
    assert.deepEqual([...targets.map((t) => t.key)], ['codex', 'antigravity:self', 'antigravity:external', 'glm', 'kimi', 'deepseek'])
    engine.stop()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

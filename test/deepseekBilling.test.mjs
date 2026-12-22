// 独立 DeepSeek 费用、余额、本地账本与三条新增宿主路由测试（全隔离夹具，不访问真实上游）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { apply } from '../index.js'
import {
  createDeepSeekBalanceService,
  createUsageLedger,
  parseHostAccountBalance,
  parseOfficialBalanceResponse,
  priceUsageRecord,
  summarizeUsageBySession,
} from '../lib/deepseekBilling.js'

const tmpBase = os.tmpdir()

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(tmpBase, prefix))
}

function callRoute(route, url, { method = 'GET', headers = {}, raw = '', peer } = {}) {
  return new Promise((resolve) => {
    const req = new PassThrough()
    req.method = method
    req.headers = headers
    req.url = url
    req.socket = {}
    let status = 0
    let out = ''
    const res = {
      headersSent: false,
      writeHead(s) { status = s },
      end(chunk) {
        if (chunk) out += String(chunk)
        this.headersSent = true
        resolve({ status, body: out ? JSON.parse(out) : null })
      },
    }
    route.handler(req, res, peer)
    req.end(raw)
  })
}

test('parseOfficialBalanceResponse 优先正余额与 CNY，并拒绝畸形数据', () => {
  const parsed = parseOfficialBalanceResponse({
    is_available: true,
    balance_infos: [
      { currency: 'USD', total_balance: '10.00', granted_balance: '2.00', topped_up_balance: '8.00' },
      { currency: 'CNY', total_balance: '88.50', granted_balance: '10.00', topped_up_balance: '78.50' },
    ],
  })
  assert.deepEqual(parsed, {
    currency: 'CNY',
    totalBalance: 88.5,
    grantedBalance: 10,
    toppedUpBalance: 78.5,
    isAvailable: true,
  })
  assert.equal(parseOfficialBalanceResponse({ balance_infos: [] }), null)
  assert.equal(parseOfficialBalanceResponse({ balance_infos: [{ currency: 'CNY', total_balance: 'NaN' }] }), null)
})

test('parseHostAccountBalance 合并充值与赠送钱包，CNY 优先且不混加币种', () => {
  const parsed = parseHostAccountBalance({
    status: 'ready',
    value: [{ currency: 'CNY', balance: '25.50' }, { currency: 'USD', balance: '100.00' }],
    bonusWallets: [{ currency: 'CNY', balance: '4.50' }],
  })
  assert.deepEqual(parsed, {
    currency: 'CNY',
    totalBalance: 30,
    grantedBalance: 4.5,
    toppedUpBalance: 25.5,
    isAvailable: true,
  })
  assert.equal(parseHostAccountBalance({ status: 'unauthenticated', value: [], bonusWallets: [] }), null)
})

test('priceUsageRecord 按北京时间峰谷、法定节假日及模型资格精确计价，不猜未知模型', () => {
  // 2026-10-12 10:00 北京时间（周一峰价）= UTC 02:00
  const peakTs = Date.UTC(2026, 9, 12, 2, 0, 0)
  const peak = priceUsageRecord({
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    timestamp: peakTs,
    inputTokens: 1_000_000,
    cacheReadTokens: 500_000,
    cacheWriteTokens: 0,
    outputTokens: 250_000,
  })
  assert.equal(peak.billingStatus, 'priced')
  assert.equal(peak.peak, true)
  // 峰价: input 2 + cacheHit 0.04*0.5 + output 8*0.25 = 2 + 0.02 + 2 = 4.02
  assert.equal(peak.cost, 4.02)

  // 2026-10-01 10:00 北京时间（国庆法定节假日，全天谷价）
  const holidayTs = Date.UTC(2026, 9, 1, 2, 0, 0)
  const holiday = priceUsageRecord({
    provider: 'deepseek-account',
    model: 'deepseek-flash-20260925',
    timestamp: holidayTs,
    inputTokens: 1_000_000,
    cacheReadTokens: 500_000,
    cacheWriteTokens: 0,
    outputTokens: 250_000,
  })
  assert.equal(holiday.billingStatus, 'priced')
  assert.equal(holiday.peak, false)
  // 谷价: input 1 + cacheHit 0.02*0.5 + output 4*0.25 = 1 + 0.01 + 1 = 2.01
  assert.equal(holiday.cost, 2.01)

  // 未知模型绝不猜价
  const unknown = priceUsageRecord({
    provider: 'deepseek-official',
    model: 'deepseek-unknown-future-model',
    timestamp: peakTs,
    inputTokens: 1000,
    outputTokens: 1000,
  })
  assert.equal(unknown.billingStatus, 'unpriced')
  assert.equal(unknown.cost, 0)

  // 非官方渠道默认不猜价，有自定义价表时按指定币种计价
  const unpricedThirdParty = priceUsageRecord({
    provider: 'openrouter',
    model: 'deepseek/deepseek-v4.1-flash',
    timestamp: peakTs,
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
  })
  assert.equal(unpricedThirdParty.billingStatus, 'unpriced')
  const customThirdParty = priceUsageRecord({
    provider: 'openrouter',
    model: 'deepseek/deepseek-v4.1-flash',
    timestamp: peakTs,
    inputTokens: 1_000_000,
    outputTokens: 500_000,
  }, {
    customPricing: {
      openrouter: { '*': { input: 0.5, output: 2, currency: 'USD' } },
    },
  })
  assert.equal(customThirdParty.billingStatus, 'priced')
  assert.equal(customThirdParty.currency, 'USD')
  assert.equal(customThirdParty.cost, 1.5)
})

test('createDeepSeekBalanceService 凭据隔离、缓存、旧值降级与双源探测', async () => {
  let clock = 1_790_000_000_000
  const secretKey = 'sk-test-super-secret-value-9999'
  let activeKey = secretKey
  let fetchCalls = 0
  let nextMode = 'ok'

  const svc = createDeepSeekBalanceService({
    now: () => clock,
    readOfficialIdentity: async () => (activeKey ? { apiKey: activeKey, baseURL: 'https://api.deepseek.com' } : null),
    getAccountService: () => null,
    cacheTtlMs: 15000,
    fetchImpl: async (url, init) => {
      fetchCalls++
      assert.equal(url, 'https://api.deepseek.com/user/balance')
      assert.equal(init.headers.Authorization, 'Bearer ' + activeKey)
      if (nextMode === 'ok') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            is_available: true,
            balance_infos: [{ currency: 'CNY', total_balance: '123.45', granted_balance: '3.45', topped_up_balance: '120.00' }],
          }),
        }
      }
      if (nextMode === '401') return { ok: false, status: 401, json: async () => ({ error: 'invalid ' + activeKey }) }
      throw new Error('connect failed with ' + activeKey)
    },
  })

  // 1) 首次查询成功 + 缓存复用 + 绝不泄露密钥
  const r1 = await svc.getBalance('deepseek-official')
  assert.equal(r1.available, true)
  assert.equal(r1.totalBalance, 123.45)
  assert.equal(r1.stale, false)
  assert.ok(!JSON.stringify(r1).includes(secretKey))
  const r2 = await svc.getBalance('deepseek-official')
  assert.equal(r2.totalBalance, 123.45)
  assert.equal(fetchCalls, 1)

  // 2) 缓存过期后上游失败：保留旧值并标 stale=true，错误脱敏
  clock += 20000
  nextMode = 'network'
  const r3 = await svc.getBalance('deepseek-official')
  assert.equal(r3.available, true)
  assert.equal(r3.stale, true)
  assert.equal(r3.totalBalance, 123.45)
  assert.equal(r3.errorCode, 'network_error')
  assert.ok(!JSON.stringify(r3).includes(secretKey))

  // 3) 凭据清空：立即作废旧缓存，返回明确 no_credentials，不伪造余额
  activeKey = ''
  const r4 = await svc.getBalance('deepseek-official')
  assert.equal(r4.available, false)
  assert.equal(r4.reasonCode, 'no_credentials')
  assert.equal(r4.totalBalance, undefined)

  // 4) 账号服务缺失时绝不回退到 API Key
  activeKey = secretKey
  nextMode = 'ok'
  const acc = await svc.getBalance('deepseek-account')
  assert.equal(acc.available, false)
  assert.equal(acc.reasonCode, 'account_service_unavailable')

  // 5) 聚合探测：首选 account 不可用时自动降级到 official API
  const autoRes = await svc.getOfficialBalance({ preferredProvider: 'deepseek-account' })
  assert.equal(autoRes.available, true)
  assert.equal(autoRes.provider, 'deepseek-official')
  assert.equal(autoRes.totalBalance, 123.45)

  // 6) 拒绝明文 HTTP URL
  const insecureSvc = createDeepSeekBalanceService({
    readOfficialIdentity: async () => ({ apiKey: secretKey, baseURL: 'http://evil.example' }),
    fetchImpl: async () => { throw new Error('must not be called') },
  })
  const badUrl = await insecureSvc.getBalance('deepseek-official')
  assert.equal(badUrl.available, false)
  assert.equal(badUrl.reasonCode, 'invalid_base_url')
  assert.ok(!JSON.stringify(badUrl).includes(secretKey))
})

test('createUsageLedger 实时采集、去重、跳过回放、落盘重载与同族今日汇总', () => {
  const dir = makeTempDir('dsh-aq-ledger-')
  try {
    // 2026-10-12 15:00 北京时间（峰价）
    const nowMs = Date.UTC(2026, 9, 12, 7, 0, 0)
    const ledger = createUsageLedger({ dataDir: dir, now: () => nowMs })

    // 历史回放（seq < firstLiveSeq）应被忽略
    const replayed = ledger.onSessionEvent(
      { id: 'sess-1', firstLiveSeq: 5 },
      {
        type: 'assistant/message',
        seq: 3,
        time: nowMs - 60000,
        data: {
          usage: { inputTokens: 1000, outputTokens: 500 },
          message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' }, content: 'TOP SECRET PROMPT' },
        },
      },
    )
    assert.equal(replayed, null)

    // 正常事件（deepseek-official 峰价）
    const rec1 = ledger.onSessionEvent(
      { id: 'sess-1', firstLiveSeq: 5 },
      {
        type: 'assistant/message',
        seq: 5,
        time: nowMs - 10000,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 500_000, cacheReadTokens: 500_000, cacheWriteTokens: 0, outputTokens: 100_000 },
          message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' }, content: 'PRIVATE TEXT' },
        },
      },
    )
    assert.ok(rec1)
    assert.equal(rec1.billingStatus, 'priced')
    assert.equal(rec1.peak, true)
    assert.ok(!JSON.stringify(rec1).includes('PRIVATE TEXT'))

    // 同 session + seq 重复投递必须去重
    const dup = ledger.onSessionEvent(
      { id: 'sess-1', firstLiveSeq: 5 },
      {
        type: 'assistant/message',
        seq: 5,
        time: nowMs - 10000,
        data: {
          usage: { inputTokens: 500_000, cacheReadTokens: 500_000, outputTokens: 100_000 },
          message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } },
        },
      },
    )
    assert.equal(dup, null)

    // 同日 deepseek-account 谷价调用（2026-10-12 13:00 CST = UTC 05:00）
    ledger.onSessionEvent(
      { id: 'sess-2' },
      {
        type: 'assistant/message',
        seq: 1,
        time: Date.UTC(2026, 9, 12, 5, 0, 0),
        data: {
          usage: { inputTokens: 200_000, cacheReadTokens: 800_000, outputTokens: 50_000 },
          message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
        },
      },
    )

    // 昨日调用（不应计入 today，但应计入 7d）
    ledger.onSessionEvent(
      { id: 'sess-old' },
      {
        type: 'assistant/message',
        seq: 1,
        time: Date.UTC(2026, 9, 11, 5, 0, 0),
        data: {
          usage: { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 10_000 },
          message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' } },
        },
      },
    )

    // 验证文件已落盘并能抵御损坏行重建
    const ledgerFile = path.join(dir, 'usage.jsonl')
    assert.ok(fs.existsSync(ledgerFile))
    assert.ok(!fs.readFileSync(ledgerFile, 'utf8').includes('PRIVATE TEXT'))
    fs.appendFileSync(ledgerFile, '{broken-json-line\n', 'utf8')

    const reloaded = createUsageLedger({ dataDir: dir, now: () => nowMs })
    assert.equal(reloaded.size, 3)

    const todaySum = reloaded.summarize({ range: 'today', provider: 'deepseek-official' })
    assert.equal(todaySum.requestCount, 2) // official + account 同族合并
    assert.equal(todaySum.totalTokens, 2_150_000)
    assert.ok(todaySum.spendCny > 0)
    assert.ok(todaySum.cacheHitRate > 0.6 && todaySum.cacheHitRate < 0.7)

    const weekSum = reloaded.summarize({ range: '7d', provider: 'deepseek-official' })
    assert.equal(weekSum.requestCount, 3)
    assert.equal(weekSum.activeDays, 2)

    const sess1Rows = reloaded.listBySession('sess-1')
    assert.equal(sess1Rows.length, 1)
    assert.equal(sess1Rows[0].sessionId, 'sess-1')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('宿主集成：无 dsh-damage-pulse/dsh-pet 时三条自有计费路由鉴权、校验与数据全闭环', async () => {
  const dir = makeTempDir('dsh-aq-fee-host-')
  const secretKey = 'sk-host-fixture-secret-42'
  try {
    const routes = new Map()
    const listeners = new Map()
    const nowMs = Date.UTC(2026, 9, 12, 7, 0, 0)
    const web = {
      webServer: { register(route) { routes.set(route.path, route); return () => {} } },
      effect(fn) { fn() },
    }
    const ctx = {
      effect(fn) { fn() },
      on(name, fn) { listeners.set(name, fn) },
      inject(names, fn) {
        if (Array.isArray(names) && names[0] === 'webServer') fn(web)
        if (Array.isArray(names) && names[0] === 'deepseekAccount') {
          fn({
            deepseekAccount: {
              getBalance: async () => ({
                status: 'ready',
                value: [{ currency: 'CNY', balance: '55.25' }],
                bonusWallets: [{ currency: 'CNY', balance: '4.75' }],
              }),
            },
            effect(e) { e() },
            on() {},
          })
        }
      },
    }

    apply(ctx, {
      dataDir: dir,
      now: () => nowMs,
      deepseekBalanceOptions: {
        readOfficialIdentity: async () => ({ apiKey: secretKey, baseURL: 'https://api.deepseek.com' }),
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            is_available: true,
            balance_infos: [{ currency: 'CNY', total_balance: '199.90', granted_balance: '0', topped_up_balance: '199.90' }],
          }),
        }),
      },
    })

    const peerOk = { signal: { aborted: false } }

    // 鉴权拦截
    assert.equal((await callRoute(routes.get('/api/agent-quota/fee/balance'), '/api/agent-quota/fee/balance')).status, 401)
    assert.equal((await callRoute(routes.get('/api/agent-quota/fee/usage-summary'), '/api/agent-quota/fee/usage-summary')).status, 401)
    assert.equal((await callRoute(routes.get('/api/agent-quota/fee/usage'), '/api/agent-quota/fee/usage?sessionId=s1')).status, 401)

    // 只读限制
    assert.equal((await callRoute(routes.get('/api/agent-quota/fee/balance'), '/api/agent-quota/fee/balance', { method: 'POST', peer: peerOk })).status, 405)

    // 参数校验
    assert.equal((await callRoute(routes.get('/api/agent-quota/fee/balance'), '/api/agent-quota/fee/balance?provider=__proto__', { peer: peerOk })).status, 400)
    assert.equal((await callRoute(routes.get('/api/agent-quota/fee/usage-summary'), '/api/agent-quota/fee/usage-summary?range=999d', { peer: peerOk })).status, 400)
    assert.equal((await callRoute(routes.get('/api/agent-quota/fee/usage'), '/api/agent-quota/fee/usage?sessionId=../etc/passwd', { peer: peerOk })).status, 400)

    // 余额查询：deepseek-official 与 deepseek-account 均可用且不泄密
    const balOfficial = await callRoute(routes.get('/api/agent-quota/fee/balance'), '/api/agent-quota/fee/balance?provider=deepseek-official', { peer: peerOk })
    assert.equal(balOfficial.status, 200)
    assert.equal(balOfficial.body.available, true)
    assert.equal(balOfficial.body.totalBalance, 199.9)
    assert.ok(!JSON.stringify(balOfficial.body).includes(secretKey))

    const balAccount = await callRoute(routes.get('/api/agent-quota/fee/balance'), '/api/agent-quota/fee/balance?provider=deepseek-account', { peer: peerOk })
    assert.equal(balAccount.status, 200)
    assert.equal(balAccount.body.available, true)
    assert.equal(balAccount.body.totalBalance, 60)

    // 投递两条实时事件（一条官方 DeepSeek、一条 OpenRouter）
    listeners.get('session/event')(
      { id: 'sess-alpha' },
      {
        type: 'assistant/message',
        seq: 1,
        time: nowMs,
        data: {
          usage: { inputTokens: 100_000, cacheReadTokens: 400_000, outputTokens: 20_000 },
          message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
        },
      },
    )
    listeners.get('session/event')(
      { id: 'sess-or' },
      {
        type: 'assistant/message',
        seq: 2,
        time: nowMs,
        data: {
          usage: { inputTokens: 50_000, cacheReadTokens: 10_000, outputTokens: 5_000 },
          message: { source: { kind: 'model', provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash' } },
        },
      },
    )

    const summaryRes = await callRoute(routes.get('/api/agent-quota/fee/usage-summary'), '/api/agent-quota/fee/usage-summary?range=today&provider=deepseek-official', { peer: peerOk })
    assert.equal(summaryRes.status, 200)
    assert.equal(summaryRes.body.requestCount, 1)
    assert.equal(summaryRes.body.totalTokens, 520_000)
    assert.ok(summaryRes.body.spendCny > 0)

    const orUsageRes = await callRoute(routes.get('/api/agent-quota/fee/usage'), '/api/agent-quota/fee/usage?sessionId=sess-or&provider=openrouter', { peer: peerOk })
    assert.equal(orUsageRes.status, 200)
    assert.equal(orUsageRes.body.records.length, 1)
    assert.equal(orUsageRes.body.records[0].billingStatus, 'unpriced')
    assert.equal(orUsageRes.body.records[0].inputTokens, 50_000)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('内置非官方价：迁移自旧插件的 OpenRouter 固定价精确复算老账本样例', () => {
  const r = priceUsageRecord({
    provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214', timestamp: 1797900000000,
    inputTokens: 61973, outputTokens: 160, cacheReadTokens: 0, cacheWriteTokens: 0,
  })
  assert.equal(r.billingStatus, 'priced')
  assert.equal(r.currency, 'CNY')
  assert.equal(r.cost, 0.041983)
  assert.equal(r.billingRuleVersion, 'builtin:openrouter-fixed-v1')
  const full = priceUsageRecord({
    provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214', timestamp: 1797900000000,
    inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0,
  })
  assert.equal(full.costInput, 0.67051)
  assert.equal(full.costCacheRead, 0.016763)
  assert.equal(full.costOutput, 2.68204)
})

test('内置规则只认已登记的渠道与精确模型 slug，相似名字和未知第三方仍为 unpriced', () => {
  for (const [provider, model] of [
    ['openrouter', 'deepseek/deepseek-v4.1-flash'],
    ['openrouter', 'deepseek/deepseek-v4.1-flash-1214:free'],
    ['openrouter', 'nvidia/nemotron-3.5-lightning:free'],
    ['bigmodel-coding', 'glm-5.4'],
  ]) {
    const r = priceUsageRecord({ provider, model, timestamp: 1797900000000, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 })
    assert.equal(r.billingStatus, 'unpriced', `${provider}/${model} 不应被套价`)
    assert.equal(r.cost, 0)
  }
})

test('显式自定义价优先于内置价，支持币种与缓存价覆盖', () => {
  const r = priceUsageRecord({
    provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214', timestamp: 1797900000000,
    inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0,
  }, { customPricing: { openrouter: { 'deepseek/deepseek-v4.1-flash-1214': { input: 1, cacheHit: 0.5, output: 2, currency: 'USD' } } } })
  assert.equal(r.billingStatus, 'priced')
  assert.equal(r.billingRuleVersion, 'custom')
  assert.equal(r.currency, 'USD')
  assert.equal(r.cost, 3.5)
})

test('其他渠道的自定义价不会屏蔽内置 OpenRouter 规则', () => {
  const r = priceUsageRecord({
    provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214', timestamp: 1797900000000,
    inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  }, { customPricing: { someother: { '*': { input: 9, output: 9 } } } })
  assert.equal(r.billingStatus, 'priced')
  assert.equal(r.cost, 0.67051)
  assert.equal(r.billingRuleVersion, 'builtin:openrouter-fixed-v1')
})

test('账本加载时自动重算旧的未计价记录：OpenRouter 变为已计价，未知渠道仍保留未计价', () => {
  const dir = makeTempDir('aq-reprice-')
  try {
    const oldRow = {
      sessionId: 'sess-reprice', timestamp: 1797900000000, provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214',
      inputTokens: 61973, outputTokens: 160, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      cost: 0, costInput: 0, costOutput: 0, costCache: 0, costCacheRead: 0, costCacheWrite: 0, peak: false, currency: 'CNY', billingStatus: 'unpriced',
    }
    const unknownRow = { ...oldRow, provider: 'bigmodel-coding', model: 'glm-5.4' }
    fs.writeFileSync(path.join(dir, 'usage.jsonl'), JSON.stringify(oldRow) + '\n' + JSON.stringify(unknownRow) + '\n', 'utf8')
    const ledger = createUsageLedger({ dataDir: dir })
    const rows = ledger.history()
    const or = rows.find((r) => r.provider === 'openrouter')
    const unknown = rows.find((r) => r.provider === 'bigmodel-coding')
    assert.equal(or.billingStatus, 'priced')
    assert.equal(or.cost, 0.041983)
    assert.equal(or.billingRuleVersion, 'builtin:openrouter-fixed-v1')
    assert.equal(unknown.billingStatus, 'unpriced')
    assert.equal(unknown.cost, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('按会话汇总：只加已计价金额、未计价不入账、多币种不混加、session 前缀归一', () => {
  const base = { timestamp: 1797900000000, inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0 }
  const rows = [
    { ...base, sessionId: 'session-aaa', provider: 'openrouter', model: 'm', cost: 0.1, currency: 'CNY', billingStatus: 'priced' },
    { ...base, sessionId: 'aaa', provider: 'deepseek-account', model: 'deepseek-flash', cost: 0.2, currency: 'CNY', billingStatus: 'priced', timestamp: 1797900005000 },
    { ...base, sessionId: 'session-aaa', provider: 'bigmodel', model: 'glm-5.3', cost: 0, billingStatus: 'unpriced' },
    { ...base, sessionId: 'bbb', provider: 'openrouter', model: 'x', cost: 1, currency: 'USD', billingStatus: 'priced' },
    { ...base, sessionId: 'bbb', provider: 'deepseek-account', model: 'deepseek-flash', cost: 2, currency: 'CNY', billingStatus: 'priced' },
  ]
  const list = summarizeUsageBySession(rows)
  const a = list.find((s) => s.id === 'aaa')
  const b = list.find((s) => s.id === 'bbb')
  assert.ok(a && b)
  assert.equal(a.cost, 0.3)
  assert.equal(a.currency, 'CNY')
  assert.equal(a.mixedCurrency, false)
  assert.equal(a.pricedCalls, 2)
  assert.equal(a.unpricedCalls, 1)
  assert.equal(a.calls, 3)
  assert.equal(a.totalTokens, 3 * 150)
  assert.equal(a.lastActivity, 1797900005000)
  assert.equal(b.mixedCurrency, true)
  assert.equal(b.cost, null)
  assert.equal(b.currency, null)
})

test('账本 sessionSummaries 返回自动重算后的会话金额与计价条数', () => {
  const dir = makeTempDir('aq-session-summary-')
  try {
    const row = {
      sessionId: 'session-abc', timestamp: 1797900000000, provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214',
      inputTokens: 61973, outputTokens: 160, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      cost: 0, peak: false, currency: 'CNY', billingStatus: 'unpriced',
    }
    fs.writeFileSync(path.join(dir, 'usage.jsonl'), JSON.stringify(row) + '\n', 'utf8')
    const list = createUsageLedger({ dataDir: dir }).sessionSummaries()
    assert.equal(list.length, 1)
    assert.equal(list[0].id, 'abc')
    assert.equal(list[0].cost, 0.041983)
    assert.equal(list[0].pricedCalls, 1)
    assert.equal(list[0].unpricedCalls, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

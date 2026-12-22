// 统一费用统计：新账本 + 已去重旧历史的区间汇总、分组、分页明细与未计价清单（隔离夹具）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUsageLedger } from '../lib/deepseekBilling.js'
import { createCostLedger, COST_BREAKDOWN_KEYS } from '../lib/costLedger.js'
import { createLegacyStore, legacyStorePush, saveLegacyStore } from '../lib/legacyStore.js'

const NOW = Date.parse('2026-12-22T02:30:00.000Z') // 北京时间 10:30
const ts = (iso) => Date.parse(iso)
const row = (sessionId, seq, time, provider, model, { input = 1000, output = 100, cacheRead = 500, cost = 0, currency = 'CNY', status = 'priced', peak = false } = {}) => ({
  sessionId, sourceEventSeq: seq, timestamp: time, provider, model, inputTokens: input, outputTokens: output,
  cacheReadTokens: cacheRead, cacheWriteTokens: 0, reasoningTokens: 0, cost, costInput: cost, costCache: 0, costOutput: 0,
  costCacheRead: 0, costCacheWrite: 0, peak, currency, billingStatus: status,
})

test('统一统计：区间汇总、渠道/模型/状态/来源/会话筛选、分组、明细分页', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-cost-stats-'))
  try {
    const live = createUsageLedger({ dataDir: dir })
    const liveToday = [
      row('sess-a', 1, ts('2026-12-22T01:00:00Z'), 'openrouter', 'deepseek/deepseek-v4.1-flash-1214', { cost: 1 }),
      row('sess-a', 2, ts('2026-12-22T01:05:00Z'), 'deepseek-account', 'deepseek-flash', { cost: 2, cacheRead: 1500, peak: true }),
      row('sess-b', 3, ts('2026-12-22T01:10:00Z'), 'openrouter', 'nvidia/nemotron:free', { status: 'unpriced' }),
    ]
    for (const r of liveToday) live.add(r)
    assert.equal(live.all().length, 3)

    // 历史存储：一条今天、一条 30 天外、一条未计价旧模型。
    const old = createLegacyStore()
    for (const r of [
      row('session-c', 11, ts('2026-12-22T01:20:00Z'), 'deepseek-account', 'deepseek-v4-pro', { cost: 4, currency: 'USD' }),
      row('sess-d', 12, ts('2026-11-01T01:00:00Z'), 'deepseek-account', 'deepseek-flash', { cost: 8 }),
      row('sess-d', 13, ts('2026-12-22T01:25:00Z'), 'bigmodel-coding', 'glm-5.4', { status: 'unpriced' }),
    ]) assert.equal(legacyStorePush(old, r), true)
    saveLegacyStore(dir, old)

    const ledger = createCostLedger({ live, dataDir: dir, now: () => NOW })
    const today = ledger.summarize({ range: 'today' })
    assert.equal(today.requestCount, 5)
    assert.equal(today.pricedCount, 3)
    assert.equal(today.unpricedCount, 2)
    assert.equal(today.liveCount, 3)
    assert.equal(today.legacyCount, 2)
    assert.equal(today.peakCount, 1)
    assert.equal(today.inputTokens, 5000)
    assert.equal(today.outputTokens, 500)
    assert.equal(today.cacheReadTokens, 2500 + 1000)
    assert.equal(today.cacheHitRate, (3500) / (5000 + 3500))
    assert.equal(today.costByCurrency.CNY, 3)
    assert.equal(today.costByCurrency.USD, 4)
    assert.equal(today.mixedCurrency, true)
    assert.equal(today.cost, null)
    assert.equal(today.spendCny, 3)
    assert.equal(today.costInput, 7)
    assert.equal(today.estimated, true)

    const m30 = ledger.summarize({ range: '30d' })
    assert.equal(m30.requestCount, 5, '11月1日那条在30天窗口之外')
    const all = ledger.summarize({ range: 'all' })
    assert.equal(all.requestCount, 6)
    assert.equal(all.costByCurrency.CNY, 11)
    assert.equal(all.costByCurrency.USD, 4)
    assert.equal(all.activeDays >= 2, true)

    const filtered = ledger.summarize({ range: 'all', provider: 'openrouter', status: 'priced', origin: 'live' })
    assert.equal(filtered.requestCount, 1)
    assert.equal(filtered.cost, 1)
    assert.equal(filtered.origin, undefined)
    assert.equal(ledger.summarize({ range: 'all', sessionId: 'session-c' }).requestCount, 1)
    assert.equal(ledger.summarize({ range: 'all', sessionId: 'session-c' }).legacyCount, 1)
    assert.equal(ledger.summarize({ range: 'all', origin: 'legacy' }).requestCount, 3)
    assert.equal(ledger.summarize({ range: 'all', model: 'deepseek-flash' }).requestCount, 2)

    for (const by of COST_BREAKDOWN_KEYS) {
      const b = ledger.breakdown({ range: 'all' }, by)
      assert.equal(b.by, by)
      assert.ok(b.groups.length > 0)
      assert.equal(b.total.requestCount, 6)
    }
    const byProvider = ledger.breakdown({ range: 'today' }, 'provider')
    assert.deepEqual(byProvider.groups.map((g) => g.key).sort(), ['bigmodel-coding', 'deepseek-account', 'openrouter'])
    const gpt = byProvider.groups.find((g) => g.key === 'deepseek-account')
    assert.equal(gpt.costByCurrency.CNY, 2)
    assert.equal(gpt.costByCurrency.USD, 4)
    assert.equal(gpt.unpricedCount, 0)
    const byDay = ledger.breakdown({ range: 'all' }, 'day')
    assert.equal(byDay.groups.some((g) => g.key === '2026-11-01'), true)

    const page1 = ledger.records({ range: 'all' }, { limit: 2, offset: 0, order: 'desc' })
    assert.equal(page1.total, 6)
    assert.equal(page1.records.length, 2)
    assert.equal(page1.records[0].timestamp, ts('2026-12-22T01:25:00Z'))
    assert.equal(page1.records[0].origin, 'legacy')
    assert.equal(page1.records[0].billingStatus, 'unpriced')
    assert.equal(page1.records[0].date, '2026-12-22')
    const page3 = ledger.records({ range: 'all' }, { limit: 2, offset: 4, order: 'desc' })
    assert.equal(page3.records.length, 2)
    const asc = ledger.records({ range: 'all' }, { limit: 10, order: 'asc' })
    assert.equal(asc.records[0].timestamp, ts('2026-11-01T01:00:00Z'))
    const sessionC = ledger.listBySession('session-c')
    assert.equal(sessionC.length, 1)
    assert.equal(sessionC[0].origin, 'legacy')

    const inv = ledger.unpricedInventory()
    assert.equal(inv.length, 2)
    assert.equal(inv.every((x) => x.requestCount === 1 && x.sessions === 1), true)
    const prov = ledger.provenance()
    assert.equal(prov.live.records, 3)
    assert.equal(prov.legacy.records, 3)
    assert.equal(prov.sessions, 4)
    assert.equal(prov.estimated, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 旧账本历史迁移、去重、增量、幂等，以及与新账本合并的隔离回归。
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUsageLedger } from '../lib/deepseekBilling.js'
import { migrateLegacyLedger, buildSessionIndex } from '../lib/legacyImport.js'
import { loadLegacyStore, legacyStorePath } from '../lib/legacyStore.js'
import { createLegacyHistoryReader, mergeSessionSummaries } from '../lib/legacyHistory.js'

const row = (sessionId, seq, timestamp, provider, model, cost, currency, status) => ({
  sessionId, turn: 1, step: seq, sourceEventSeq: seq, timestamp, provider, model,
  inputTokens: 1000, outputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 0, reasoningTokens: 0,
  cost, costInput: cost, costCache: 0, costOutput: 0, costCacheRead: 0, costCacheWrite: 0,
  peak: false, billingStatus: status, currency,
})

test('旧账迁移：与新账本重叠事件剔除不双算，留下记录正确汇总，源文件只读', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-legacy-history-'))
  try {
    const source = path.join(root, 'old-usage.jsonl')
    const dataDir = path.join(root, 'new-data')
    fs.mkdirSync(dataDir, { recursive: true })
    const oldRows = [
      row('session-a', 1, 1000, 'openrouter', 'm', 1.0, 'CNY', 'priced'),
      row('session-b', 2, 2000, 'openrouter', 'm', 2.0, 'USD', 'priced'),
      row('session-a', 3, 3000, 'bigmodel', 'glm', 0, 'CNY', 'unpriced'),
    ]
    fs.writeFileSync(source, oldRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    const beforeHash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex')

    const live = createUsageLedger({ dataDir })
    // 新账本已实时记录 session-a seq1；旧账本同事件必须被迁移剔除。
    live.add(row('session-a', 1, 1000, 'openrouter', 'm', 1.0, 'CNY', 'priced'))
    assert.equal(live.keys().has('session-a:1'), true)

    const res = await migrateLegacyLedger({ sourcePath: source, dataDir, liveKeys: live.keys() })
    assert.equal(res.ok, true)
    assert.equal(res.status, 'full')
    assert.equal(res.manifest.source.linesProcessed, 3)
    assert.equal(res.manifest.source.droppedDuplicates, 1)
    assert.equal(res.manifest.thisRun.newLines, 2)
    assert.equal(res.manifest.source.malformedLines, 0)

    const store = loadLegacyStore(dataDir)
    assert.equal(store.count, 2)
    const oldIndex = buildSessionIndex(store)
    assert.equal(oldIndex.length, 2)
    const oldB = oldIndex.find((s) => s.id === 'session-b')
    assert.equal(oldB.cost, 2)
    assert.equal(oldB.currency, 'USD')
    assert.equal(oldB.priced, 1)
    const oldA = oldIndex.find((s) => s.id === 'session-a')
    assert.equal(oldA.cost, 0)
    assert.equal(oldA.priced, 0)
    assert.equal(oldA.unpriced, 1)

    const merged = mergeSessionSummaries(live.sessionSummaries(), oldIndex)
    const a = merged.find((s) => s.id === 'a')
    const b = merged.find((s) => s.id === 'b')
    assert.equal(a.cost, 1)
    assert.equal(a.currency, 'CNY')
    assert.equal(a.pricedCalls, 1)
    assert.equal(a.unpricedCalls, 1)
    assert.equal(a.calls, 2)
    assert.equal(a.totalTokens, 2 * (1000 + 100 + 500))
    assert.equal(b.cost, 2)
    assert.equal(b.currency, 'USD')
    assert.equal(b.calls, 1)

    const afterHash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex')
    assert.equal(afterHash, beforeHash, '源旧账本只读，内容哈希不变')
    assert.ok(fs.existsSync(legacyStorePath(dataDir)))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('旧账迁移增量与幂等：追加旧记录后从断点更新；无变化再跑返回 up-to-date', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-legacy-inc-'))
  try {
    const source = path.join(root, 'old.jsonl')
    const dataDir = path.join(root, 'new-data')
    fs.mkdirSync(dataDir, { recursive: true })
    // 让首行超过迁移器的 64KB 头部采样；追加在采样区之后才属于增量，不改变头部指纹。
    fs.writeFileSync(source, JSON.stringify({ ...row('session-b', 2, 2000, 'openrouter', 'm', 2, 'USD', 'priced'), note: 'x'.repeat(70000) }) + '\n', 'utf8')
    assert.ok(fs.statSync(source).size > 65536)
    const r1 = await migrateLegacyLedger({ sourcePath: source, dataDir })
    assert.equal(r1.status, 'full')
    assert.equal(r1.manifest.store.count, 1)

    const reader = createLegacyHistoryReader(dataDir)
    assert.equal(reader.getSessions().find((s) => s.id === 'session-b').cost, 2)
    const status1 = reader.getStatus()
    assert.equal(status1.available, true)
    assert.equal(status1.records, 1)

    fs.appendFileSync(source, JSON.stringify(row('session-b', 4, 4000, 'openrouter', 'm', 3, 'USD', 'priced')) + '\n', 'utf8')
    const r2 = await migrateLegacyLedger({ sourcePath: source, dataDir })
    assert.equal(r2.status, 'incremental')
    assert.equal(r2.manifest.thisRun.newLines, 1)
    assert.equal(r2.manifest.store.count, 2)
    assert.equal(loadLegacyStore(dataDir).count, 2)
    const after = reader.getSessions().find((s) => s.id === 'session-b')
    assert.equal(after.cost, 5)
    assert.equal(after.calls, 2)
    assert.equal(reader.getStatus().records, 2)

    const r3 = await migrateLegacyLedger({ sourcePath: source, dataDir })
    assert.equal(r3.status, 'up-to-date')
    assert.equal(r3.manifest.store.count, 2)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('新旧同会话合并时多币种不混加；没有迁移历史时读取器安全返回空', () => {
  const merged = mergeSessionSummaries(
    [{ id: 's', cost: 0.5, currency: 'CNY', mixedCurrency: false, pricedCalls: 1, unpricedCalls: 0, calls: 1, totalTokens: 10, lastActivity: 5 }],
    [{ id: 's', cost: 2, currency: 'USD', mixedCurrency: false, costByCurrency: { USD: 2 }, priced: 1, unpriced: 0, calls: 1, totalTokens: 20, lastActivity: 6 }],
  )
  assert.equal(merged.length, 1)
  assert.equal(merged[0].mixedCurrency, true)
  assert.equal(merged[0].cost, null)
  assert.equal(merged[0].costByCurrency.CNY, 0.5)
  assert.equal(merged[0].costByCurrency.USD, 2)
  assert.equal(merged[0].calls, 2)
  assert.equal(merged[0].totalTokens, 30)
  assert.equal(merged[0].lastActivity, 6)

  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aq-legacy-empty-'))
  try {
    const reader = createLegacyHistoryReader(emptyDir)
    assert.deepEqual(reader.getSessions(), [])
    assert.equal(reader.getStatus().available, false)
  } finally { fs.rmSync(emptyDir, { recursive: true, force: true }) }
})

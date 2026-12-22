#!/usr/bin/env node
// 旧费用插件账本 → 新额度插件历史存储（只读旧源、去重、增量、可回退）。
// 用法：node tools/migrate-legacy-ledger.mjs [--source <旧 usage.jsonl>] [--data-dir <新插件数据目录>] [--apply]
// 不带 --apply 时只在临时目录演练，不写真实数据；带 --apply 才写 <data-dir>/legacy/。
// 回退：停用/重载后移除 <data-dir>/legacy/ 即可（本工具不自动删除任何数据）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { migrateLegacyLedger, buildSessionIndex } from '../lib/legacyImport.js'
import { createUsageLedger } from '../lib/deepseekBilling.js'
import { loadLegacyStore } from '../lib/legacyStore.js'

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
}
const home = process.env.USERPROFILE || os.homedir()
const source = arg('source', path.join(home, '.dsh', 'data', 'dsh-token-monitor', 'usage.jsonl'))
const dataDir = arg('data-dir', path.join(home, '.dsh', 'agent-quota'))
const apply = process.argv.includes('--apply')
if (!fs.existsSync(source)) { console.error('源账本不存在：' + source); process.exit(1) }
const target = apply ? dataDir : fs.mkdtempSync(path.join(os.tmpdir(), 'aq-legacy-dryrun-'))
const t0 = Date.now()
try {
  // 只读加载新账本，取它已经记录过的事件键，用于迁移时剔除历史中的重叠事件。
  const live = createUsageLedger({ dataDir })
  const liveKeys = live.keys()
  const res = await migrateLegacyLedger({ sourcePath: source, dataDir: target, liveKeys })
  if (!res.ok) { console.log(JSON.stringify({ ok: false, ...res }, null, 2)); process.exit(1) }
  const m = res.manifest
  const store = loadLegacyStore(target)
  const sessions = buildSessionIndex(store)
  let priced = 0, unpriced = 0, disabled = 0, cost = 0
  for (let i = 0; i < store.count; i++) {
    const f = store.cols.flags[i]
    if (f & 2) { priced += 1; cost += store.cols.cost[i] } else if (f & 4) disabled += 1
    else unpriced += 1
  }
  console.log(JSON.stringify({
    ok: true, applied: apply, mode: res.status, elapsedMs: res.elapsedMs, dataDir: target,
    source: {
      path: m.source.path, size: m.source.size, linesProcessed: m.source.linesProcessed, malformedLines: m.source.malformedLines,
      droppedOverlapWithLive: m.source.droppedDuplicates, firstTimestamp: m.source.firstTimestamp, lastTimestamp: m.source.lastTimestamp,
    },
    thisRun: m.thisRun,
    store: { count: store.count, bytes: m.store.bytes, priced, unpriced, disabled, cost: Math.round(cost * 1e6) / 1e6 },
    sessions: { count: sessions.length, withPositiveCost: sessions.filter((s) => s.priced > 0 && s.cost > 0).length },
    liveKeys: liveKeys.size, totalElapsedMs: Date.now() - t0,
  }, null, 2))
} finally {
  if (!apply) { try { fs.rmSync(target, { recursive: true, force: true }) } catch { /* ignore */ } }
}

// 运行：node --test test/codexUsage.test.mjs
// 2026-12-25：acp-codex（龙娘订阅）本会话 token 用量采集：DSH 事件无 usage，改从 Codex rollout 增量读取 token_count。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { extractAcpCodexThread, tokenDeltaFromTotals, readCodexRolloutUsage, listAcpCodexThreadsFromSession, readLatestDshSessionRoute, resetCodexUsageCaches } from '../lib/codexUsage.js'
import { createUsageLedger, summarizeUsageRecords } from '../lib/deepseekBilling.js'

const AGENT_ID = '01a2ab24-1d7c-74c1-a8ff-ca6a6b47f1ae'
const SID = 'session-11111111-2222-4333-8444-555555555555'
const acpSource = {
  kind: 'model', provider: 'acp-codex', model: 'gpt-6.3-astra',
  replayState: { response: { kind: 'dsh-acp', profileId: 'codex', agentSessionId: AGENT_ID } },
}

function tokenLine(ts, total, last) {
  return JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last || total } } })
}

test('extractAcpCodexThread 只认 acp-codex + dsh-acp/codex 的 replayState.response.agentSessionId', () => {
  assert.deepEqual(extractAcpCodexThread(acpSource), { agentSessionId: AGENT_ID, provider: 'acp-codex', model: 'gpt-6.3-astra' })
  assert.equal(extractAcpCodexThread({ ...acpSource, provider: 'openrouter' }), null)
  assert.equal(extractAcpCodexThread({ ...acpSource, replayState: null }), null)
  assert.equal(extractAcpCodexThread({ ...acpSource, replayState: { response: { kind: 'dsh-acp', profileId: 'codex', agentSessionId: '../evil' } } }), null)
})

test('tokenDeltaFromTotals：累计差值；负数回退用 last_token_usage', () => {
  const a = tokenDeltaFromTotals({ input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 5 })
  assert.equal(a.total.input, 1000)
  assert.equal(a.delta.input, 1000)
  assert.equal(a.delta.output, 50)
  const b = tokenDeltaFromTotals({ input_tokens: 2500, cached_input_tokens: 1900, output_tokens: 120, reasoning_output_tokens: 10 }, a.total)
  assert.equal(b.delta.input, 1500)
  assert.equal(b.delta.cached, 1500)
  assert.equal(b.delta.output, 70)
  const reset = tokenDeltaFromTotals({ input_tokens: 300, cached_input_tokens: 100, output_tokens: 20 }, b.total, { input_tokens: 300, cached_input_tokens: 100, output_tokens: 20, reasoning_output_tokens: 0 })
  assert.equal(reset.delta.input, 300)
  assert.equal(reset.delta.output, 20)
  assert.equal(reset.total.input, 300)
})

test('readCodexRolloutUsage 增量读取 token_count：换算未缓存输入、跳过重复、追加只读新行', () => {
  resetCodexUsageCaches()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-home-'))
  try {
    const dir = path.join(home, 'sessions', '2026', '12', '25')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `rollout-2026-12-25T11-00-00-${AGENT_ID}.jsonl`)
    const l1 = tokenLine('2026-12-25T03:00:00.000Z', { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 5 })
    const l2 = tokenLine('2026-12-25T03:00:05.000Z', { input_tokens: 2500, cached_input_tokens: 1900, cache_write_input_tokens: 0, output_tokens: 120, reasoning_output_tokens: 10 }, { input_tokens: 1500, cached_input_tokens: 1500, cache_write_input_tokens: 0, output_tokens: 70, reasoning_output_tokens: 5 })
    const dup = tokenLine('2026-12-25T03:00:06.000Z', { input_tokens: 2500, cached_input_tokens: 1900, cache_write_input_tokens: 0, output_tokens: 120, reasoning_output_tokens: 10 }, { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 })
    const other = JSON.stringify({ timestamp: '2026-12-25T03:00:07.000Z', type: 'response_item', payload: { type: 'message', text: 'token_count noise' } })
    fs.writeFileSync(file, [l1, other, l2, dup].join('\n') + '\n')
    const recs = []
    const added = readCodexRolloutUsage({ agentSessionId: AGENT_ID, codexHome: home, provider: 'acp-codex', model: 'gpt-6.3-astra', sessionId: SID, onRecord: (r) => recs.push(r) })
    assert.equal(added, 2)
    assert.deepEqual(recs.map((r) => [r.inputTokens, r.outputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.reasoningTokens]), [
      [600, 50, 400, 0, 5],
      [0, 70, 1500, 0, 5],
    ])
    assert.equal(recs[0].timestamp, Date.parse('2026-12-25T03:00:00.000Z'))
    assert.equal(readCodexRolloutUsage({ agentSessionId: AGENT_ID, codexHome: home, provider: 'acp-codex', model: 'gpt-6.3-astra', sessionId: SID, onRecord: () => { throw new Error('no new data should not emit') } }), 0)
    // 追加第三条 + 半行：只消费完整新行；之后补全半行再消费。
    const l3 = tokenLine('2026-12-25T03:00:10.000Z', { input_tokens: 3000, cached_input_tokens: 2100, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 12 }, { input_tokens: 500, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 80, reasoning_output_tokens: 2 })
    fs.appendFileSync(file, l3.slice(0, 60))
    assert.equal(readCodexRolloutUsage({ agentSessionId: AGENT_ID, codexHome: home, provider: 'acp-codex', model: 'gpt-6.3-astra', sessionId: SID, onRecord: () => {} }), 0)
    fs.appendFileSync(file, l3.slice(60) + '\n')
    const more = []
    assert.equal(readCodexRolloutUsage({ agentSessionId: AGENT_ID, codexHome: home, provider: 'acp-codex', model: 'gpt-6.3-astra', sessionId: SID, onRecord: (r) => more.push(r) }), 1)
    assert.deepEqual([more[0].inputTokens, more[0].outputTokens, more[0].cacheReadTokens], [300, 80, 200])
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('使用账本：acp-codex 无 usage 的事件自动按 rollout 入账，汇总 token 与请求次数（订阅制如实 unpriced）', () => {
  resetCodexUsageCaches()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-ledger-'))
  const home = path.join(tmp, 'codex-home')
  const dir = path.join(home, 'sessions', '2026', '12', '25')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `rollout-2026-12-25T11-00-00-${AGENT_ID}.jsonl`), [
    tokenLine('2026-12-25T03:00:00.000Z', { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 5 }),
    tokenLine('2026-12-25T03:00:05.000Z', { input_tokens: 2500, cached_input_tokens: 1900, cache_write_input_tokens: 0, output_tokens: 120, reasoning_output_tokens: 10 }),
  ].join('\n') + '\n')
  const fixedNow = Date.parse('2026-12-26T00:00:00.000Z')
  try {
    const ledger = createUsageLedger({ dataDir: path.join(tmp, 'data'), codexHome: home, now: () => fixedNow })
    const event = { type: 'assistant/message', seq: 23, time: fixedNow - 1000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [], source: acpSource } } }
    const got = ledger.onSessionEvent({ id: SID }, event)
    assert.ok(got && got.added === 2)
    const rows = ledger.listBySession(SID, { provider: 'acp-codex' })
    assert.equal(rows.length, 2)
    assert.equal(rows[0].provider, 'acp-codex')
    assert.equal(rows[0].model, 'gpt-6.3-astra')
    assert.equal(rows[0].billingStatus, 'unpriced')
    assert.equal(rows[0].inputTokens, 600)
    assert.equal(rows[0].cacheReadTokens, 400)
    const summary = summarizeUsageRecords(rows, { range: 'all', provider: 'acp-codex', now: fixedNow })
    assert.equal(summary.requestCount, 2)
    assert.equal(summary.totalTokens, 2620)
    assert.equal(summary.inputTokens, 600)
    assert.equal(summary.cacheHitTokens, 1900)
    assert.equal(summary.outputTokens, 120)
    assert.equal(summary.pricedCount, 0)
    assert.equal(summary.unpricedCount, 2)
    assert.equal(summary.spendCny, null, '订阅制没有逐 token 单价，金额保持空，不伪造 0 元')
    // 同一事件再次来：不重复入账
    assert.equal(ledger.onSessionEvent({ id: SID }, event), null)
    assert.equal(ledger.listBySession(SID, { provider: 'acp-codex' }).length, 2)
    // 普通带 usage 的事件路径不受影响
    const normal = ledger.onSessionEvent({ id: SID }, { type: 'assistant/message', seq: 99, time: fixedNow - 500, data: { usage: { inputTokens: 10, outputTokens: 2 }, message: { source: { kind: 'model', provider: 'acp-codex', model: 'gpt-6.3-astra' } } } })
    assert.ok(normal && normal.provider === 'acp-codex' && normal.billingStatus === 'unpriced')
    assert.equal(ledger.listBySession(SID, { provider: 'acp-codex' }).length, 3)
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})

test('syncAcpCodexSession 回填旧会话：从 DSH 会话日志找 agentSessionId 再入账；重复回填幂等', async () => {
  resetCodexUsageCaches()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-backfill-'))
  const sessionsDir = path.join(tmp, 'sessions')
  const home = path.join(tmp, 'codex-home')
  try {
    const sdir = path.join(sessionsDir, '--proj--', SID)
    fs.mkdirSync(sdir, { recursive: true })
    const dshLine = JSON.stringify({ seq: 23, type: 'assistant/message', data: { message: { role: 'assistant', content: [], source: acpSource } } })
    const otherLine = JSON.stringify({ seq: 24, type: 'user/message', data: { content: 'hi' } })
    fs.writeFileSync(path.join(sdir, 'session.v4.jsonl'), [otherLine, dshLine].join('\n') + '\n')
    const threads = await listAcpCodexThreadsFromSession(SID, { sessionsDir })
    assert.deepEqual(threads, [{ agentSessionId: AGENT_ID, provider: 'acp-codex', model: 'gpt-6.3-astra' }])
    const rdir = path.join(home, 'sessions', '2026', '12', '25')
    fs.mkdirSync(rdir, { recursive: true })
    fs.writeFileSync(path.join(rdir, `rollout-2026-12-25T11-00-00-${AGENT_ID}.jsonl`), [
      tokenLine('2026-12-25T03:00:00.000Z', { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 5 }),
      tokenLine('2026-12-25T03:00:05.000Z', { input_tokens: 2500, cached_input_tokens: 1900, cache_write_input_tokens: 0, output_tokens: 120, reasoning_output_tokens: 10 }),
    ].join('\n') + '\n')
    const fixedNow = Date.parse('2026-12-26T00:00:00.000Z')
    const ledger = createUsageLedger({ dataDir: path.join(tmp, 'data'), codexHome: home, now: () => fixedNow })
    assert.equal(ledger.syncAcpCodexSession(SID, threads), 2)
    assert.equal(ledger.syncAcpCodexSession(SID, threads), 0)
    const rows = ledger.listBySession(SID, { provider: 'acp-codex' })
    assert.equal(rows.length, 2)
    assert.equal(summarizeUsageRecords(rows, { range: 'all', provider: 'acp-codex', now: fixedNow }).totalTokens, 2620)
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})

test('readLatestDshSessionRoute：display-scope 热重载后从会话日志回退最后渠道（包括空闲的 acp-codex 会话）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-route-'))
  try {
    const sdir = path.join(tmp, 'sessions', '--proj--', SID)
    fs.mkdirSync(sdir, { recursive: true })
    const lines = [
      JSON.stringify({ seq: 3, type: 'model/selection', data: { provider: 'acp-codex', model: 'gpt-6.3-astra' } }),
      JSON.stringify({ seq: 23, type: 'assistant/message', data: { message: { role: 'assistant', content: [], source: acpSource } } }),
      JSON.stringify({ seq: 40, type: 'tool/result', data: { ok: true } }),
    ]
    fs.writeFileSync(path.join(sdir, 'session.v4.jsonl'), lines.join('\n') + '\n')
    assert.deepEqual(await readLatestDshSessionRoute(SID, { sessionsDir: path.join(tmp, 'sessions') }), { provider: 'acp-codex', model: 'gpt-6.3-astra' })
    // 同一会话后来切到别的模型（model/selection 是最新的路由证据）→ 应取最新
    fs.appendFileSync(path.join(sdir, 'session.v4.jsonl'), JSON.stringify({ seq: 50, type: 'model/selection', data: { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214' } }) + '\n')
    assert.deepEqual(await readLatestDshSessionRoute(SID, { sessionsDir: path.join(tmp, 'sessions') }), { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1214' })
    assert.equal(await readLatestDshSessionRoute('session-does-not-exist-0000', { sessionsDir: path.join(tmp, 'sessions') }), null)
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})
